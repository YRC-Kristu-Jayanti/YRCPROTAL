import { describe, expect, it } from 'vitest';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DbClient, DbPool } from '../db/client.js';
import { runWorkflowReleaseMigrations, WORKFLOW_RELEASE_MIGRATIONS, TargetedMigrationRefusedError } from '../db/migrate.js';

function result<T extends QueryResultRow>(rows: T[] = []): QueryResult<T> {
  return { rows, command: '', rowCount: rows.length, oid: 0, fields: [] };
}

type SchemaState = 'empty' | 'complete' | 'partial020' | 'partial022' | 'partial023_maint' | 'partial023' | 'partial024' | 'partial025' | 'staging_pending_022_023maint' | 'post022_pending_023maint';
function fakePool(options: {
  applied?: string[]; schema?: SchemaState; missing019?: boolean; missing021?: boolean;
  duplicate020?: boolean; unexpected022?: boolean; bad021Permission?: boolean; bad024ConstraintName?: boolean; bad023Permission?: boolean;
  bad020ConstraintDefinition?: boolean; bad020IndexPredicate?: boolean; bad023CheckDefinition?: boolean;
  bad023ForeignKeyDefinition?: boolean; bad023IndexPredicate?: boolean; bad023PrimaryKey?: boolean;
} = {}) {
  const applied = new Set(options.applied ?? []);
  const statements: string[] = [];
  let committed = false;
  let rolledBack = false;
  let schema = options.schema ?? (options.applied?.length === WORKFLOW_RELEASE_MIGRATIONS.length ? 'complete' : 'empty');
  const tx: DbClient = {
    async query<T extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<T>> {
      statements.push(text);
      if (text.includes('pg_advisory_xact_lock')) return result<T>();
      if (text.includes("to_regclass('public.schema_migrations')")) return result([{ exists: true } as unknown as T]);
      if (text.includes('GROUP BY filename') && text.includes('schema_migrations')) {
        const rows: Array<{ filename: string; count: number }> = [
          ...[...applied].map((filename) => ({ filename, count: 1 })),
        ];
        if (!options.missing019) rows.push({ filename: '019_preserve_history_on_account_deletion.sql', count: 1 });
        if (!options.missing021) rows.push({ filename: '021_scoped_account_deletion_permission.sql', count: 1 });
        if (options.duplicate020) rows.push({ filename: '020_durable_file_storage.sql', count: 2 });
        if (options.unexpected022) rows.push({ filename: '022_humanities_unexpected.sql', count: 1 });
        return result(rows as unknown as T[]);
      }
      if (text.includes('SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE filename=$1)')) {
        return result([{ exists: applied.has(String(params?.[0])) } as unknown as T]);
      }
      if (text.includes("'volunteers_match'") || text.includes('AS volunteers_match')) {
        return result([{
          volunteers_match: true, attendance_match: true, department_assignments_match: true,
          event_coordinators_match: true, applications_match: true, foreign_keys_match: true,
          new_index_absent: true, event_coordinators_have_no_inbound_foreign_keys: true, new_index_match: true,
        } as unknown as T]);
      }
      if (text.includes('AS f020_present')) {
        const isComplete = schema === 'complete';
        const isEmpty = schema === 'empty';
        const isStagingPending = schema === 'staging_pending_022_023maint';
        const isPost022Pending = schema === 'post022_pending_023maint';
        const isPartial020 = schema === 'partial020';
        const isPartial022 = schema === 'partial022';
        const isPartial023Maint = schema === 'partial023_maint';
        const isPartial023 = schema === 'partial023';
        const isPartial024 = schema === 'partial024';
        const isPartial025 = schema === 'partial025';
        const hasWorkflowCore = isComplete || isStagingPending || isPost022Pending;
        return result([{
          f020: hasWorkflowCore ? 4 : 0, f020_present: isPartial020 ? 1 : hasWorkflowCore ? 4 : 0,
          c020: hasWorkflowCore ? (options.bad020ConstraintDefinition ? 3 : 4) : 0, c020_present: isPartial020 ? 1 : hasWorkflowCore ? 4 : 0,
          i020: hasWorkflowCore && !options.bad020IndexPredicate, i020_present: hasWorkflowCore,
          table023: hasWorkflowCore || isPartial023, columns023: hasWorkflowCore ? 9 : isPartial023 ? 3 : 0,
          foreign_keys023: hasWorkflowCore ? (options.bad023ForeignKeyDefinition ? 3 : 4) : 0,
          checks023: hasWorkflowCore ? (options.bad023CheckDefinition ? 1 : 2) : 0,
          primary_key023: hasWorkflowCore && !options.bad023PrimaryKey, constraints023_total: hasWorkflowCore ? 7 : isPartial023 ? 3 : 0,
          unique_index023: hasWorkflowCore && !options.bad023IndexPredicate, target_index023: hasWorkflowCore,
          unique_index023_present: hasWorkflowCore || isPartial023, target_index023_present: hasWorkflowCore || isPartial023,
          permission023: hasWorkflowCore, permission023_assignments: hasWorkflowCore ? (options.bad023Permission ? 2 : 1) : 0, permission023_wrong_roles: Boolean(options.bad023Permission),
          permission021: !options.bad021Permission, permission021_assignments: options.bad021Permission ? 0 : 1,
          broad_permission021: false,
          table024: hasWorkflowCore || isPartial024, manifest024: hasWorkflowCore || isPartial024,
          indexes024: hasWorkflowCore ? 3 : 0, indexes024_present: hasWorkflowCore ? 3 : isPartial024 ? 1 : 0,
          columns024: hasWorkflowCore ? 18 : isPartial024 ? 4 : 0, columns024_present: hasWorkflowCore ? 18 : isPartial024 ? 4 : 0,
          constraints024: hasWorkflowCore ? 9 : isPartial024 ? 1 : 0,
          constraints024_names: hasWorkflowCore ? (options.bad024ConstraintName ? 8 : 9) : isPartial024 ? 1 : 0,
          constraints024_exact: hasWorkflowCore ? (options.bad024ConstraintName ? 8 : 9) : isPartial024 ? 1 : 0,
          constraints024_total: hasWorkflowCore ? 9 : isPartial024 ? 1 : 0,
          manifest_fk024: hasWorkflowCore,
          fk025: true, nullable025: hasWorkflowCore || isPartial025, set_null025: hasWorkflowCore,
          restrict025: isEmpty, table025: true,
          table022: isComplete || isPost022Pending || isPartial022,
          index022: isComplete || isPost022Pending,
          index022_present: isComplete || isPost022Pending || isPartial022,
          hum_active_022: isComplete || isPost022Pending,
          inactive_sources_022: isComplete || isPost022Pending ? 5 : 0,
          table023_maint: isComplete || isPartial023Maint,
          columns023_maint: isComplete ? 13 : isPartial023Maint ? 4 : 0,
          constraints023_maint: isComplete ? 8 : isPartial023Maint ? 2 : 0,
        } as unknown as T]);
      }
      if (text.includes('FROM maintenance_mode_config WHERE id = TRUE')) {
        return result([{ exists: schema === 'complete' } as unknown as T]);
      }
      if (text.includes('INSERT INTO schema_migrations')) {
        applied.add(String(params?.[0]));
        return result<T>();
      }
      if (text.includes('ALTER TABLE certificates') || text.includes('CREATE TABLE IF NOT EXISTS maintenance_mode_config')) {
        schema = 'complete';
        return result<T>();
      }
      if (text.startsWith('-- Add durable') || text.startsWith('-- Consolidate the five Humanities') || text.startsWith('-- Durable, retryable manifest') || text.startsWith('-- Legacy institutional rows') || text.startsWith('CREATE TABLE IF NOT EXISTS department_correction_requests') || text.startsWith('CREATE TABLE account_deletion_jobs')) {
        return result<T>();
      }
      throw new Error(`Unexpected workflow migration SQL: ${text.slice(0, 90)}`);
    },
  };
  const pool: DbPool = {
    async query<T extends QueryResultRow = QueryResultRow>(): Promise<QueryResult<T>> { throw new Error('Expected transaction-only migration access.'); },
    async withTransaction<T>(fn: (client: DbClient) => Promise<T>): Promise<T> {
      try { const value = await fn(tx); committed = true; return value; }
      catch (error) { rolledBack = true; throw error; }
    },
    async close() {},
  };
  return { pool, statements, applied, get committed() { return committed; }, get rolledBack() { return rolledBack; } };
}

describe('targeted workflow release migration runner', () => {
  it('runs only the exact ordered workflow files and never scans either legacy 005 filename', async () => {
    const fake = fakePool();
    const applied = await runWorkflowReleaseMigrations(fake.pool);
    expect(applied).toEqual(WORKFLOW_RELEASE_MIGRATIONS);
    expect([...fake.applied].filter((file) => file.startsWith('005_'))).toEqual([]);
    expect(fake.statements.some((sql) => sql.includes('019_preserve_history_on_account_deletion.sql'))).toBe(false);
    expect(fake.committed).toBe(true);
    expect(fake.rolledBack).toBe(false);
  });

  it('does not rerun fully ledgered and verified target migrations', async () => {
    const fake = fakePool({ applied: [...WORKFLOW_RELEASE_MIGRATIONS], schema: 'complete' });
    await expect(runWorkflowReleaseMigrations(fake.pool)).resolves.toEqual([]);
  });

  it.each(['partial020', 'partial022', 'partial023_maint', 'partial023', 'partial024', 'partial025'] as const)(
    'refuses malformed %s schema before executing migration SQL', async (schema) => {
      const fake = fakePool({ schema });
      await expect(runWorkflowReleaseMigrations(fake.pool)).rejects.toBeInstanceOf(TargetedMigrationRefusedError);
      expect(fake.statements.some((sql) => sql.startsWith('-- Add durable') || sql.startsWith('CREATE TABLE'))).toBe(false);
      expect(fake.rolledBack).toBe(true);
    },
  );

  it('applies only 022 and 023_maintenance_mode when 020, 023_account_deletion, 024, and 025 are already applied (staging state)', async () => {
    const fake = fakePool({
      applied: [
        '020_durable_file_storage.sql',
        '023_account_deletion_and_department_corrections.sql',
        '024_persistent_account_deletion_jobs.sql',
        '025_detach_legacy_institutional_references.sql',
      ],
      schema: 'staging_pending_022_023maint',
    });
    const applied = await runWorkflowReleaseMigrations(fake.pool);
    expect(applied).toEqual([
      '022_humanities_department_restructure.sql',
      '023_maintenance_mode.sql',
    ]);
    expect(fake.committed).toBe(true);
  });

  it('supports an already-applied 022_humanities_department_restructure.sql and applies pending 023_maintenance_mode.sql', async () => {
    const fake = fakePool({
      applied: [
        '020_durable_file_storage.sql',
        '022_humanities_department_restructure.sql',
        '023_account_deletion_and_department_corrections.sql',
        '024_persistent_account_deletion_jobs.sql',
        '025_detach_legacy_institutional_references.sql',
      ],
      schema: 'post022_pending_023maint',
    });
    const applied = await runWorkflowReleaseMigrations(fake.pool);
    expect(applied).toEqual(['023_maintenance_mode.sql']);
    expect(fake.committed).toBe(true);
  });

  it('refuses schema-complete but unledgered migrations and ledgered but incomplete schema', async () => {
    const unledgered = fakePool({ schema: 'complete' });
    await expect(runWorkflowReleaseMigrations(unledgered.pool)).rejects.toThrow(/absent from the ledger/);
    expect(unledgered.rolledBack).toBe(true);

    const incomplete = fakePool({ applied: ['020_durable_file_storage.sql'], schema: 'partial020' });
    await expect(runWorkflowReleaseMigrations(incomplete.pool)).rejects.toThrow(/partial or unexpected schema state/);
    expect(incomplete.rolledBack).toBe(true);
  });

  it('refuses missing or duplicate required ledger rows, unexpected 022, and incorrect permission assignments', async () => {
    await expect(runWorkflowReleaseMigrations(fakePool({ missing019: true }).pool)).rejects.toThrow(/019_preserve/);
    await expect(runWorkflowReleaseMigrations(fakePool({ missing021: true }).pool)).rejects.toThrow(/021_scoped/);
    await expect(runWorkflowReleaseMigrations(fakePool({ duplicate020: true }).pool)).rejects.toThrow(/more than once/);
    await expect(runWorkflowReleaseMigrations(fakePool({ unexpected022: true }).pool)).rejects.toThrow(/Unexpected migration 022/);
    await expect(runWorkflowReleaseMigrations(fakePool({ bad021Permission: true }).pool)).rejects.toThrow(/permission scope is inconsistent/);
    await expect(runWorkflowReleaseMigrations(fakePool({ applied: [...WORKFLOW_RELEASE_MIGRATIONS], schema: 'complete', bad023Permission: true }).pool)).rejects.toThrow(/partial or unexpected schema state/);
    await expect(runWorkflowReleaseMigrations(fakePool({ applied: [...WORKFLOW_RELEASE_MIGRATIONS], schema: 'complete', bad024ConstraintName: true }).pool)).rejects.toThrow(/partial or unexpected schema state/);
  });

  it.each([
    ['migration 020 CHECK definition', { bad020ConstraintDefinition: true }],
    ['migration 020 index predicate', { bad020IndexPredicate: true }],
    ['migration 023 CHECK definition', { bad023CheckDefinition: true }],
    ['migration 023 foreign key target/action', { bad023ForeignKeyDefinition: true }],
    ['migration 023 partial index predicate', { bad023IndexPredicate: true }],
    ['migration 023 primary key definition', { bad023PrimaryKey: true }],
  ] as const)('refuses a malformed expected-name %s without repairing or applying anything', async (_label, malformed) => {
    const fake = fakePool({ applied: [...WORKFLOW_RELEASE_MIGRATIONS], schema: 'complete', ...malformed });
    const before = [...fake.applied];
    await expect(runWorkflowReleaseMigrations(fake.pool)).rejects.toBeInstanceOf(TargetedMigrationRefusedError);
    expect(fake.rolledBack).toBe(true);
    expect(fake.applied).toEqual(new Set(before));
    expect(fake.statements.some((sql) => sql.startsWith('-- Add durable') || sql.startsWith('CREATE TABLE'))).toBe(false);
  });
});
