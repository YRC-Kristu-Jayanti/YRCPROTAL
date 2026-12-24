import { copyFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DbPool } from '../db/client.js';
import {
  getMigrationsDir,
  runMigrations,
  runWorkflowReleaseMigrations,
  TargetedMigrationRefusedError,
} from '../db/migrate.js';
import { createTestPglitePool } from './pglite-adapter.js';

const pendingStagingMigrations = new Set([
  '022_humanities_department_restructure.sql',
  '023_maintenance_mode.sql',
]);

describe('workflow-release staging regression in disposable PGlite', () => {
  const tempDirs: string[] = [];
  const pools: DbPool[] = [];

  afterEach(async () => {
    while (pools.length > 0) {
      await pools.pop()!.close();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setupStagingLikeDb(): Promise<DbPool> {
    const db = await createTestPglitePool();
    pools.push(db);
    const preMigrationDir = await mkdtemp(join(tmpdir(), 'yrc-staging-sim-'));
    tempDirs.push(preMigrationDir);
    const migrationsDir = getMigrationsDir();
    for (const filename of (await readdir(migrationsDir)).filter(
      (file) => file.endsWith('.sql') && !pendingStagingMigrations.has(file),
    )) {
      await copyFile(join(migrationsDir, filename), join(preMigrationDir, filename));
    }
    await runMigrations(db, preMigrationDir);
    await db.query(
      `INSERT INTO schema_migrations (filename) VALUES ('005_volunteer_registration_approvals.sql')
       ON CONFLICT (filename) DO NOTHING`,
    );
    return db;
  }

  it('applies only 022 and 023_maintenance_mode on a staging-like PGlite database without preflight relation errors', async () => {
    const db = await setupStagingLikeDb();

    const preTable = await db.query<{ exists: boolean }>(
      `SELECT to_regclass('public.maintenance_mode_config') IS NOT NULL AS exists`,
    );
    expect(preTable.rows[0]?.exists).toBe(false);

    const preLedger = await db.query<{ filename: string }>(
      `SELECT filename FROM schema_migrations ORDER BY filename`,
    );
    const preFilenames = preLedger.rows.map((r) => r.filename);
    expect(preFilenames).toContain('005_volunteer_registration_approvals.sql');
    expect(preFilenames).toContain('005_volunteer_registration_workflow.sql');
    expect(preFilenames).toContain('019_preserve_history_on_account_deletion.sql');
    expect(preFilenames).toContain('020_durable_file_storage.sql');
    expect(preFilenames).toContain('021_scoped_account_deletion_permission.sql');
    expect(preFilenames).toContain('023_account_deletion_and_department_corrections.sql');
    expect(preFilenames).toContain('024_persistent_account_deletion_jobs.sql');
    expect(preFilenames).toContain('025_detach_legacy_institutional_references.sql');
    expect(preFilenames).not.toContain('022_humanities_department_restructure.sql');
    expect(preFilenames).not.toContain('023_maintenance_mode.sql');

    const existingLedger = await db.query<{ filename: string; applied_at: string }>(
      `SELECT filename, applied_at::text AS applied_at FROM schema_migrations ORDER BY filename`,
    );
    const applied = await runWorkflowReleaseMigrations(db);
    expect(applied).toEqual([
      '022_humanities_department_restructure.sql',
      '023_maintenance_mode.sql',
    ]);

    const postLedger = await db.query<{ filename: string; count: number }>(
      `SELECT filename, COUNT(*)::int AS count FROM schema_migrations GROUP BY filename ORDER BY filename`,
    );
    const countByFile = new Map(postLedger.rows.map((r) => [r.filename, r.count]));
    for (const file of [
      '005_volunteer_registration_approvals.sql',
      '005_volunteer_registration_workflow.sql',
      '019_preserve_history_on_account_deletion.sql',
      '020_durable_file_storage.sql',
      '021_scoped_account_deletion_permission.sql',
      '022_humanities_department_restructure.sql',
      '023_maintenance_mode.sql',
      '023_account_deletion_and_department_corrections.sql',
      '024_persistent_account_deletion_jobs.sql',
      '025_detach_legacy_institutional_references.sql',
    ]) {
      expect(countByFile.get(file)).toBe(1);
    }

    const postExistingLedger = await db.query<{ filename: string; applied_at: string }>(
      `SELECT filename, applied_at::text AS applied_at
       FROM schema_migrations
       WHERE filename NOT IN ('022_humanities_department_restructure.sql', '023_maintenance_mode.sql')
       ORDER BY filename`,
    );
    expect(postExistingLedger.rows).toEqual(existingLedger.rows);

    const maintRow = await db.query<{ id: boolean; is_enabled: boolean }>(
      `SELECT id, is_enabled FROM maintenance_mode_config`,
    );
    expect(maintRow.rows).toEqual([{ id: true, is_enabled: false }]);

    const humDept = await db.query<{ status: string }>(
      `SELECT status FROM departments WHERE code = 'HUM'`,
    );
    expect(humDept.rows).toEqual([{ status: 'ACTIVE' }]);

    await expect(runWorkflowReleaseMigrations(db)).resolves.toEqual([]);
  }, 60_000);

  it('rolls back migration 022 when 023_maintenance_mode fails postflight', async () => {
    const db = await setupStagingLikeDb();
    const existingLedger = await db.query<{ filename: string; applied_at: string }>(
      `SELECT filename, applied_at::text AS applied_at FROM schema_migrations ORDER BY filename`,
    );
    const departmentState = await db.query<{ code: string; status: string; updated_at: string }>(
      `SELECT code, status, updated_at::text AS updated_at
       FROM departments WHERE code IN ('HUM', 'PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
       ORDER BY code`,
    );

    await db.query(`
      CREATE FUNCTION fail_maintenance_mode_postflight() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.filename = '023_maintenance_mode.sql' THEN
          DELETE FROM maintenance_mode_config WHERE id = TRUE;
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER fail_maintenance_mode_postflight
      AFTER INSERT ON schema_migrations
      FOR EACH ROW EXECUTE FUNCTION fail_maintenance_mode_postflight();
    `);

    await expect(runWorkflowReleaseMigrations(db)).rejects.toThrow(
      'Workflow migration postflight failed; the transaction will roll back.',
    );

    const migrationObjects = await db.query<{ maintenance_table: string | null; notices_table: string | null; notices_index: string | null }>(
      `SELECT to_regclass('public.maintenance_mode_config')::text AS maintenance_table,
              to_regclass('public.volunteer_department_migration_notices')::text AS notices_table,
              to_regclass('public.idx_volunteer_department_migration_notices_pending')::text AS notices_index`,
    );
    expect(migrationObjects.rows[0]).toEqual({
      maintenance_table: null,
      notices_table: null,
      notices_index: null,
    });

    const migrationLedger = await db.query<{ filename: string; count: number }>(
      `SELECT filename, COUNT(*)::int AS count FROM schema_migrations
       WHERE filename IN ('022_humanities_department_restructure.sql', '023_maintenance_mode.sql')
       GROUP BY filename`,
    );
    expect(migrationLedger.rows).toEqual([]);

    const postExistingLedger = await db.query<{ filename: string; applied_at: string }>(
      `SELECT filename, applied_at::text AS applied_at FROM schema_migrations ORDER BY filename`,
    );
    expect(postExistingLedger.rows).toEqual(existingLedger.rows);

    const postDepartmentState = await db.query<{ code: string; status: string; updated_at: string }>(
      `SELECT code, status, updated_at::text AS updated_at
       FROM departments WHERE code IN ('HUM', 'PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
       ORDER BY code`,
    );
    expect(postDepartmentState.rows).toEqual(departmentState.rows);
  }, 60_000);

  it('refuses incomplete or unexpected maintenance-mode schema states in PGlite and rolls back', async () => {
    const db = await setupStagingLikeDb();

    await db.query(`CREATE TABLE maintenance_mode_config (id BOOLEAN PRIMARY KEY)`);

    await expect(runWorkflowReleaseMigrations(db)).rejects.toBeInstanceOf(TargetedMigrationRefusedError);

    const ledgerCheck = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM schema_migrations WHERE filename IN ('022_humanities_department_restructure.sql', '023_maintenance_mode.sql')`,
    );
    expect(ledgerCheck.rows[0]?.count).toBe(0);

    const humCheck = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM departments WHERE code = 'HUM'`,
    );
    expect(humCheck.rows[0]?.count).toBe(0);
  }, 60_000);

  it('refuses an otherwise complete maintenance-mode table with an unexpected constraint', async () => {
    const db = await setupStagingLikeDb();
    const maintenanceSql = await readFile(join(getMigrationsDir(), '023_maintenance_mode.sql'), 'utf8');

    await db.query(maintenanceSql);
    await db.query(
      `ALTER TABLE maintenance_mode_config
       ADD CONSTRAINT unexpected_maintenance_constraint CHECK (id = TRUE)`,
    );

    await expect(runWorkflowReleaseMigrations(db)).rejects.toBeInstanceOf(TargetedMigrationRefusedError);

    const ledgerCheck = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM schema_migrations
       WHERE filename IN ('022_humanities_department_restructure.sql', '023_maintenance_mode.sql')`,
    );
    expect(ledgerCheck.rows[0]?.count).toBe(0);

    const humCheck = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM departments WHERE code = 'HUM'`,
    );
    expect(humCheck.rows[0]?.count).toBe(0);
  }, 60_000);

  it('refuses when maintenance_mode_config exists with valid structure but is missing its singleton row', async () => {
    const db = await setupStagingLikeDb();

    await runWorkflowReleaseMigrations(db);
    await db.query(`DELETE FROM maintenance_mode_config`);

    await expect(runWorkflowReleaseMigrations(db)).rejects.toBeInstanceOf(TargetedMigrationRefusedError);
  }, 60_000);
});
