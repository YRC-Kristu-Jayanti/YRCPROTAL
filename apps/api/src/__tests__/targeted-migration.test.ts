import { describe, expect, it } from 'vitest';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DbClient, DbPool } from '../db/client.js';
import {
  ACCOUNT_DELETION_MIGRATION,
  WORKFLOW_RELEASE_MIGRATIONS,
  runAccountDeletionMigration,
  TargetedMigrationRefusedError,
} from '../db/migrate.js';

function result<T extends QueryResultRow>(rows: T[] = []): QueryResult<T> {
  return { rows, command: '', rowCount: rows.length, oid: 0, fields: [] };
}

function checks(value: boolean): Record<string, boolean> {
  return {
    volunteers_match: value,
    attendance_match: value,
    department_assignments_match: value,
    event_coordinators_match: value,
    applications_match: value,
    foreign_keys_match: value,
    new_index_absent: value,
    event_coordinators_have_no_inbound_foreign_keys: value,
    new_index_match: value,
  };
}

function fakePool(options: { alreadyApplied?: boolean; preflightOk?: boolean; postflightOk?: boolean } = {}) {
  const statements: string[] = [];
  let migrationSql: string | undefined;
  let insertedFilename: string | undefined;
  let committed = false;
  let rolledBack = false;

  const tx: DbClient = {
    async query<T extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<T>> {
      statements.push(text);
      if (text.includes('pg_advisory_xact_lock')) return result<T>();
      if (text.includes("to_regclass('public.schema_migrations')")) return result([{ exists: true } as unknown as T]);
      if (text.includes('SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE filename = $1)')) {
        return result([{ exists: options.alreadyApplied ?? false } as unknown as T]);
      }
      if (text.includes('information_schema.columns')) {
        const ok = text.includes('new_index_absent') ? (options.preflightOk ?? true) : (options.postflightOk ?? true);
        return result([checks(ok) as unknown as T]);
      }
      if (text.includes('ALTER TABLE volunteers')) {
        migrationSql = text;
        return result<T>();
      }
      if (text.includes('INSERT INTO schema_migrations')) {
        insertedFilename = String(params?.[0]);
        return result<T>();
      }
      throw new Error(`Unexpected SQL in targeted migration test: ${text.slice(0, 80)}`);
    },
  };

  const pool: DbPool = {
    async query<T extends QueryResultRow = QueryResultRow>(): Promise<QueryResult<T>> {
      throw new Error('The targeted migration should only query through its transaction.');
    },
    async withTransaction<T>(fn: (client: DbClient) => Promise<T>): Promise<T> {
      try {
        const value = await fn(tx);
        committed = true;
        return value;
      } catch (error) {
        rolledBack = true;
        throw error;
      }
    },
    async close() {},
  };
  return { pool, statements, get migrationSql() { return migrationSql; }, get insertedFilename() { return insertedFilename; }, get committed() { return committed; }, get rolledBack() { return rolledBack; } };
}

describe('targeted account-deletion migration runner', () => {
  it('keeps the workflow release migration list explicit and excludes unrelated legacy 005 plus already-verified 019 and 021', () => {
    expect(WORKFLOW_RELEASE_MIGRATIONS).toEqual([
      '020_durable_file_storage.sql',
      '022_humanities_department_restructure.sql',
      '023_maintenance_mode.sql',
      '023_account_deletion_and_department_corrections.sql',
      '024_persistent_account_deletion_jobs.sql',
      '025_detach_legacy_institutional_references.sql',
    ]);
    expect(WORKFLOW_RELEASE_MIGRATIONS.some((file) => file.startsWith('005_'))).toBe(false);
  });

  it('runs only the pinned 019 SQL and inserts its ledger row inside one transaction', async () => {
    const fake = fakePool();
    await runAccountDeletionMigration(fake.pool);

    expect(fake.statements[0]).toContain('pg_advisory_xact_lock');
    expect(fake.migrationSql).toContain('ALTER TABLE volunteers');
    expect(fake.migrationSql).not.toContain('storage_provider');
    expect(fake.insertedFilename).toBe(ACCOUNT_DELETION_MIGRATION);
    expect(fake.committed).toBe(true);
    expect(fake.rolledBack).toBe(false);
  });

  it('refuses duplicate execution when 019 is already recorded', async () => {
    const fake = fakePool({ alreadyApplied: true });
    await expect(runAccountDeletionMigration(fake.pool)).rejects.toBeInstanceOf(TargetedMigrationRefusedError);

    expect(fake.migrationSql).toBeUndefined();
    expect(fake.insertedFilename).toBeUndefined();
    expect(fake.rolledBack).toBe(true);
  });

  it('refuses a partial or unexpected schema and rolls the transaction back before SQL execution', async () => {
    const fake = fakePool({ preflightOk: false });
    await expect(runAccountDeletionMigration(fake.pool)).rejects.toThrow(/preflight verification failed/);

    expect(fake.migrationSql).toBeUndefined();
    expect(fake.insertedFilename).toBeUndefined();
    expect(fake.rolledBack).toBe(true);
  });

  it('rolls back if the post-migration schema check fails', async () => {
    const fake = fakePool({ postflightOk: false });
    await expect(runAccountDeletionMigration(fake.pool)).rejects.toThrow(/postflight verification failed/);

    expect(fake.migrationSql).toContain('ALTER TABLE volunteers');
    expect(fake.insertedFilename).toBeUndefined();
    expect(fake.rolledBack).toBe(true);
  });
});
