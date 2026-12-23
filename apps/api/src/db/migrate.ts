import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getDb, type DbPool } from './client.js';
import type { DbClient } from './client.js';
import {
  recalculateVolunteerEligibility,
  snapshotVolunteerSemesterEligibilityIfMissing,
} from '../services/eligibility.service.js';

const MIGRATION_LOCK_NAMESPACE = 824198;
const MIGRATION_LOCK_VERSION = 1;
export const ACCOUNT_DELETION_MIGRATION = '019_preserve_history_on_account_deletion.sql';
const ACCOUNT_DELETION_MIGRATION_SHA256 = '5d6e8db00ff5306206be0182ac44eace86957cbfa62d51c4a96676d5ae45f9ab';

export class TargetedMigrationRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TargetedMigrationRefusedError';
  }
}

async function acquireMigrationLock(tx: DbClient): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [
    MIGRATION_LOCK_NAMESPACE,
    MIGRATION_LOCK_VERSION,
  ]);
}

const accountDeletionPreflightSql = `
  SELECT
    COALESCE((SELECT is_nullable = 'NO' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteers' AND column_name = 'user_id'), FALSE)
      AND COALESCE((SELECT is_nullable = 'NO' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteers' AND column_name = 'mobile_number'), FALSE)
      AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteers' AND column_name = 'identity_redacted_at')
      AS volunteers_match,
    COALESCE((SELECT is_nullable = 'NO' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'attendance_records' AND column_name = 'marked_by'), FALSE)
      AND COALESCE((SELECT is_nullable = 'NO' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'attendance_audit_logs' AND column_name = 'performed_by'), FALSE)
      AS attendance_match,
    COALESCE((SELECT is_nullable = 'NO' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'department_assignments' AND column_name = 'user_id'), FALSE)
      AS department_assignments_match,
    COALESCE((SELECT is_nullable = 'NO' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'event_coordinators' AND column_name = 'user_id'), FALSE)
      AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'event_coordinators' AND column_name = 'id')
      AND EXISTS (
        SELECT 1 FROM pg_constraint c
        WHERE c.conrelid = to_regclass('public.event_coordinators')
          AND c.conname = 'event_coordinators_pkey'
          AND c.contype = 'p'
          AND pg_get_constraintdef(c.oid) = 'PRIMARY KEY (event_id, user_id)'
      ) AS event_coordinators_match,
    NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteer_applications' AND column_name = 'identity_redacted_at')
      AND COALESCE((SELECT is_nullable = 'NO' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteer_applications' AND column_name = 'date_of_birth'), FALSE)
      AND COALESCE((SELECT is_nullable = 'NO' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteer_applications' AND column_name = 'mobile_number'), FALSE)
      AND COALESCE((SELECT is_nullable = 'NO' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteer_applications' AND column_name = 'password_hash'), FALSE)
      AS applications_match,
    EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.volunteers') AND conname = 'volunteers_user_id_fkey' AND contype = 'f' AND confdeltype = 'r' AND convalidated AND position('FOREIGN KEY (user_id) REFERENCES users(id)' in pg_get_constraintdef(oid)) = 1)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.attendance_records') AND conname = 'attendance_records_marked_by_fkey' AND contype = 'f' AND confdeltype = 'r' AND convalidated AND position('FOREIGN KEY (marked_by) REFERENCES users(id)' in pg_get_constraintdef(oid)) = 1)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.attendance_audit_logs') AND conname = 'attendance_audit_logs_performed_by_fkey' AND contype = 'f' AND confdeltype = 'r' AND convalidated AND position('FOREIGN KEY (performed_by) REFERENCES users(id)' in pg_get_constraintdef(oid)) = 1)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.department_assignments') AND conname = 'department_assignments_user_id_fkey' AND contype = 'f' AND confdeltype = 'c' AND convalidated AND position('FOREIGN KEY (user_id) REFERENCES users(id)' in pg_get_constraintdef(oid)) = 1)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.event_coordinators') AND conname = 'event_coordinators_user_id_fkey' AND contype = 'f' AND confdeltype = 'c' AND convalidated AND position('FOREIGN KEY (user_id) REFERENCES users(id)' in pg_get_constraintdef(oid)) = 1)
      AS foreign_keys_match,
    to_regclass('public.event_coordinators_event_user_unique_idx') IS NULL AS new_index_absent,
    NOT EXISTS (
      SELECT 1 FROM pg_constraint c
      WHERE c.contype = 'f' AND c.confrelid = to_regclass('public.event_coordinators')
    ) AS event_coordinators_have_no_inbound_foreign_keys
`;

const accountDeletionPostflightSql = `
  SELECT
    COALESCE((SELECT is_nullable = 'YES' AND data_type = 'uuid' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteers' AND column_name = 'user_id'), FALSE)
      AND COALESCE((SELECT is_nullable = 'YES' AND data_type = 'character varying' AND character_maximum_length = 20 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteers' AND column_name = 'mobile_number'), FALSE)
      AND COALESCE((SELECT is_nullable = 'YES' AND data_type = 'timestamp with time zone' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteers' AND column_name = 'identity_redacted_at'), FALSE)
      AS volunteers_match,
    COALESCE((SELECT is_nullable = 'YES' AND data_type = 'uuid' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'attendance_records' AND column_name = 'marked_by'), FALSE)
      AND COALESCE((SELECT is_nullable = 'YES' AND data_type = 'uuid' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'attendance_audit_logs' AND column_name = 'performed_by'), FALSE)
      AS attendance_match,
    COALESCE((SELECT is_nullable = 'YES' AND data_type = 'uuid' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'department_assignments' AND column_name = 'user_id'), FALSE)
      AS department_assignments_match,
    COALESCE((SELECT is_nullable = 'YES' AND data_type = 'uuid' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'event_coordinators' AND column_name = 'user_id'), FALSE)
      AND COALESCE((SELECT is_nullable = 'NO' AND data_type = 'uuid' AND position('gen_random_uuid' in COALESCE(column_default,'')) > 0 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'event_coordinators' AND column_name = 'id'), FALSE)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.event_coordinators') AND conname = 'event_coordinators_pkey' AND contype = 'p' AND pg_get_constraintdef(oid) = 'PRIMARY KEY (id)')
      AS event_coordinators_match,
    COALESCE((SELECT is_nullable = 'YES' AND data_type = 'date' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteer_applications' AND column_name = 'date_of_birth'), FALSE)
      AND COALESCE((SELECT is_nullable = 'YES' AND data_type = 'character varying' AND character_maximum_length = 30 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteer_applications' AND column_name = 'mobile_number'), FALSE)
      AND COALESCE((SELECT is_nullable = 'YES' AND data_type = 'text' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteer_applications' AND column_name = 'password_hash'), FALSE)
      AND COALESCE((SELECT is_nullable = 'YES' AND data_type = 'timestamp with time zone' FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'volunteer_applications' AND column_name = 'identity_redacted_at'), FALSE)
      AS applications_match,
    EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.volunteers') AND conname = 'volunteers_user_id_fkey' AND contype = 'f' AND confdeltype = 'n' AND convalidated AND position('FOREIGN KEY (user_id) REFERENCES users(id)' in pg_get_constraintdef(oid)) = 1)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.attendance_records') AND conname = 'attendance_records_marked_by_fkey' AND contype = 'f' AND confdeltype = 'n' AND convalidated AND position('FOREIGN KEY (marked_by) REFERENCES users(id)' in pg_get_constraintdef(oid)) = 1)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.attendance_audit_logs') AND conname = 'attendance_audit_logs_performed_by_fkey' AND contype = 'f' AND confdeltype = 'n' AND convalidated AND position('FOREIGN KEY (performed_by) REFERENCES users(id)' in pg_get_constraintdef(oid)) = 1)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.department_assignments') AND conname = 'department_assignments_user_id_fkey' AND contype = 'f' AND confdeltype = 'n' AND convalidated AND position('FOREIGN KEY (user_id) REFERENCES users(id)' in pg_get_constraintdef(oid)) = 1)
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.event_coordinators') AND conname = 'event_coordinators_user_id_fkey' AND contype = 'f' AND confdeltype = 'n' AND convalidated AND position('FOREIGN KEY (user_id) REFERENCES users(id)' in pg_get_constraintdef(oid)) = 1)
      AS foreign_keys_match,
    EXISTS (
      SELECT 1 FROM pg_index i
      WHERE i.indexrelid = to_regclass('public.event_coordinators_event_user_unique_idx')
        AND i.indrelid = to_regclass('public.event_coordinators') AND i.indisunique AND i.indpred IS NOT NULL
        AND position('(event_id, user_id)' in pg_get_indexdef(i.indexrelid)) > 0
        AND position('user_id IS NOT NULL' in pg_get_expr(i.indpred, i.indrelid)) > 0
    ) AS new_index_match
`;

function assertAllChecks(checks: Record<string, boolean | null | undefined>, phase: string): void {
  const failed = Object.entries(checks).filter(([, passed]) => passed !== true).map(([name]) => name);
  if (failed.length > 0) {
    throw new TargetedMigrationRefusedError(`Migration 019 ${phase} verification failed: ${failed.join(', ')}.`);
  }
}

/** Apply only migration 019. It deliberately refuses absent ledgers and any non-pristine schema. */
export async function runAccountDeletionMigration(db: DbPool, migrationsDir = getMigrationsDir()): Promise<void> {
  const migrationPath = path.join(migrationsDir, ACCOUNT_DELETION_MIGRATION);
  const sql = await fs.readFile(migrationPath, 'utf8');
  const checksum = createHash('sha256').update(sql).digest('hex');
  if (checksum !== ACCOUNT_DELETION_MIGRATION_SHA256) {
    throw new TargetedMigrationRefusedError('Migration 019 does not match the reviewed SQL checksum.');
  }

  await db.withTransaction(async (tx) => {
    await acquireMigrationLock(tx);
    const ledger = await tx.query<{ exists: boolean }>(
      `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists`,
    );
    if (!ledger.rows[0]?.exists) {
      throw new TargetedMigrationRefusedError('schema_migrations is absent; targeted migration refuses to create or repair the ledger.');
    }
    const applied = await tx.query<{ exists: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE filename = $1) AS exists',
      [ACCOUNT_DELETION_MIGRATION],
    );
    if (applied.rows[0]?.exists) {
      throw new TargetedMigrationRefusedError('Migration 019 is already recorded; refusing duplicate execution.');
    }

    const preflight = await tx.query<Record<string, boolean>>(accountDeletionPreflightSql);
    if (!preflight.rows[0]) throw new TargetedMigrationRefusedError('Migration 019 preflight returned no schema result.');
    assertAllChecks(preflight.rows[0], 'preflight');

    await tx.query(sql);

    const postflight = await tx.query<Record<string, boolean>>(accountDeletionPostflightSql);
    if (!postflight.rows[0]) throw new TargetedMigrationRefusedError('Migration 019 postflight returned no schema result.');
    assertAllChecks(postflight.rows[0], 'postflight');
    await tx.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [ACCOUNT_DELETION_MIGRATION]);
  });
}

export function getMigrationsDir(): string {
  const candidates = [
    path.resolve(process.cwd(), 'db/migrations'),
    path.resolve(process.cwd(), '../../db/migrations'),
    path.resolve(process.cwd(), '../../../../db/migrations'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

export async function runMigrations(db: DbPool, migrationsDir = getMigrationsDir()): Promise<string[]> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const files = (await fs.readdir(migrationsDir))
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  const newlyApplied: string[] = [];

  for (const file of files) {
    const sql = await fs.readFile(path.join(migrationsDir, file), 'utf-8');
    const didApply = await db.withTransaction(async (tx) => {
      await acquireMigrationLock(tx);
      const appliedRes = await tx.query<{ exists: boolean }>(
        'SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE filename = $1) AS exists',
        [file],
      );
      if (appliedRes.rows[0]?.exists) return false;
      await tx.query(sql);
      if (file === '004_remove_default_icrc_setting.sql') {
        const liveRecords = await tx.query<{ volunteer_id: string; batch_semester_id: string }>(
          `SELECT volunteer_id, batch_semester_id
           FROM eligibility_records
           WHERE is_snapshot = FALSE`,
        );
        for (const record of liveRecords.rows) {
          await recalculateVolunteerEligibility(tx, record.volunteer_id, record.batch_semester_id);
        }
      }
      if (file === '010_six_semester_academic_management.sql') {
        const records = await tx.query<{
          volunteer_id: string;
          batch_semester_id: string;
          semester_status: string;
        }>(
          `SELECT v.id AS volunteer_id, bs.id AS batch_semester_id, bs.status AS semester_status
           FROM volunteers v
           JOIN batch_semesters bs ON bs.batch_id = v.batch_id
           JOIN semesters s ON s.id = bs.semester_id
           WHERE s.semester_number BETWEEN 1 AND 6
             AND (bs.status <> 'COMPLETED' OR EXISTS (
               SELECT 1 FROM academic_enrollments ae
               WHERE ae.volunteer_id = v.id AND ae.batch_semester_id = bs.id
                 AND ae.status IN ('ENROLLED', 'COMPLETED')
             ))
           ORDER BY v.id, s.semester_number`,
        );
        for (const record of records.rows) {
          if (record.semester_status === 'COMPLETED') {
            const snapshotted = await snapshotVolunteerSemesterEligibilityIfMissing(
              tx,
              record.volunteer_id,
              record.batch_semester_id,
              'Six-semester academic structure migration',
            );
            if (!snapshotted) {
              await recalculateVolunteerEligibility(tx, record.volunteer_id, record.batch_semester_id);
            }
          } else {
            await recalculateVolunteerEligibility(tx, record.volunteer_id, record.batch_semester_id);
          }
        }
      }
      await tx.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
      return true;
    });
    if (didApply) newlyApplied.push(file);
  }

  return newlyApplied;
}

export const WORKFLOW_RELEASE_MIGRATIONS = [
  '020_durable_file_storage.sql',
  '022_humanities_department_restructure.sql',
  '023_maintenance_mode.sql',
  '023_account_deletion_and_department_corrections.sql',
  '024_persistent_account_deletion_jobs.sql',
  '025_detach_legacy_institutional_references.sql',
] as const;

/**
 * Targeted release runner for the deletion/correction, Humanities restructure,
 * and maintenance-mode workflow. It deliberately never scans migration filenames,
 * so the known production/staging 005 filename discrepancy cannot cause an
 * unrelated migration to execute.
 */
export async function runWorkflowReleaseMigrations(db: DbPool, migrationsDir = getMigrationsDir()): Promise<string[]> {
  const sqlByFile = new Map<string, string>();
  for (const file of WORKFLOW_RELEASE_MIGRATIONS) sqlByFile.set(file, await fs.readFile(path.join(migrationsDir, file), 'utf8'));
  const applied: string[] = [];
  await db.withTransaction(async (tx) => {
    await acquireMigrationLock(tx);
    const ledgerExists = await tx.query<{ exists: boolean }>("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists");
    if (!ledgerExists.rows[0]?.exists) throw new TargetedMigrationRefusedError('schema_migrations is missing; refusing to create or reconstruct migration history.');
    const relevantLedger = await tx.query<{ filename: string; count: number }>(
      `SELECT filename, COUNT(*)::int AS count FROM schema_migrations
      WHERE filename = ANY($1::text[]) OR filename LIKE '022_%'
       GROUP BY filename`,
      [[
        '019_preserve_history_on_account_deletion.sql',
        '020_durable_file_storage.sql',
        '021_scoped_account_deletion_permission.sql',
        '022_humanities_department_restructure.sql',
        '023_maintenance_mode.sql',
        '023_account_deletion_and_department_corrections.sql',
        '024_persistent_account_deletion_jobs.sql',
        '025_detach_legacy_institutional_references.sql',
      ]],
    );
    const relevantCounts = new Map(relevantLedger.rows.map((row) => [row.filename, row.count]));
    for (const required of ['019_preserve_history_on_account_deletion.sql', '021_scoped_account_deletion_permission.sql']) {
      if (relevantCounts.get(required) !== 1) throw new TargetedMigrationRefusedError(`Required migration ${required} must appear exactly once in the ledger.`);
    }
    if ([...relevantCounts.keys()].some((filename) => filename.startsWith('022_') && filename !== '022_humanities_department_restructure.sql')) {
      throw new TargetedMigrationRefusedError('Unexpected migration 022 is present in the ledger; verify the release branch and migration sequence manually.');
    }
    if ([...relevantCounts.values()].some((count) => count !== 1)) {
      throw new TargetedMigrationRefusedError('A targeted workflow migration appears more than once in the ledger.');
    }
    const schemaSql = `
      SELECT
        (SELECT COUNT(*)::int FROM information_schema.columns c WHERE c.table_schema='public' AND c.table_name='uploaded_files' AND (
          (c.column_name='storage_provider' AND c.data_type='character varying' AND c.character_maximum_length=16 AND c.is_nullable='YES' AND c.column_default IS NULL) OR
          (c.column_name='storage_key' AND c.data_type='text' AND c.is_nullable='YES' AND c.column_default IS NULL) OR
          (c.column_name='sha256' AND c.data_type='character' AND c.character_maximum_length=64 AND c.is_nullable='YES' AND c.column_default IS NULL) OR
          (c.column_name='storage_status' AND c.data_type='character varying' AND c.character_maximum_length=16 AND c.is_nullable='YES' AND c.column_default IS NULL))) AS f020,
        (SELECT COUNT(*)::int FROM information_schema.columns WHERE table_schema='public' AND table_name='uploaded_files' AND column_name IN ('storage_provider','storage_key','sha256','storage_status')) AS f020_present,
        (SELECT COUNT(*)::int FROM pg_constraint c WHERE c.conrelid=to_regclass('public.uploaded_files') AND c.contype='c' AND c.convalidated AND NOT c.condeferrable AND NOT c.condeferred AND (
          (c.conname='uploaded_files_storage_provider_check' AND pg_get_constraintdef(c.oid)='CHECK (((storage_provider IS NULL) OR ((storage_provider)::text = ANY ((ARRAY[''local''::character varying, ''neon''::character varying])::text[]))))') OR
          (c.conname='uploaded_files_sha256_check' AND pg_get_constraintdef(c.oid)='CHECK (((sha256 IS NULL) OR (sha256 ~ ''^[0-9a-f]{64}$''::text)))') OR
          (c.conname='uploaded_files_storage_status_check' AND pg_get_constraintdef(c.oid)='CHECK (((storage_status IS NULL) OR ((storage_status)::text = ANY ((ARRAY[''PENDING''::character varying, ''READY''::character varying, ''FAILED''::character varying])::text[]))))') OR
          (c.conname='uploaded_files_storage_metadata_check' AND pg_get_constraintdef(c.oid)='CHECK ((((storage_provider IS NULL) AND (storage_key IS NULL) AND (sha256 IS NULL) AND (storage_status IS NULL)) OR ((storage_provider IS NOT NULL) AND (storage_key IS NOT NULL) AND (sha256 IS NOT NULL) AND (storage_status IS NOT NULL))))'))) AS c020,
        (SELECT COUNT(*)::int FROM pg_constraint c WHERE c.conrelid=to_regclass('public.uploaded_files') AND c.conname IN ('uploaded_files_storage_provider_check','uploaded_files_sha256_check','uploaded_files_storage_status_check','uploaded_files_storage_metadata_check')) AS c020_present,
        EXISTS (SELECT 1 FROM pg_index i WHERE i.indexrelid=to_regclass('public.idx_uploaded_files_storage_status') AND i.indrelid=to_regclass('public.uploaded_files') AND i.indisvalid AND i.indisready AND NOT i.indisunique AND i.indnatts=1 AND pg_get_indexdef(i.indexrelid)='CREATE INDEX idx_uploaded_files_storage_status ON public.uploaded_files USING btree (storage_status) WHERE ((storage_status)::text = ANY ((ARRAY[''PENDING''::character varying, ''FAILED''::character varying])::text[]))') AS i020,
        to_regclass('public.idx_uploaded_files_storage_status') IS NOT NULL AS i020_present,

        to_regclass('public.department_correction_requests') IS NOT NULL AS table023,
        (SELECT COUNT(*)::int FROM information_schema.columns c WHERE c.table_schema='public' AND c.table_name='department_correction_requests' AND (
          (c.column_name='id' AND c.data_type='uuid' AND c.is_nullable='NO' AND position('gen_random_uuid' in COALESCE(c.column_default,''))>0) OR
          (c.column_name IN ('volunteer_id','current_department_id','requested_department_id') AND c.data_type='uuid' AND c.is_nullable='NO') OR
          (c.column_name='status' AND c.data_type='character varying' AND c.character_maximum_length=16 AND c.is_nullable='NO' AND position('PENDING' in COALESCE(c.column_default,''))>0) OR
          (c.column_name='submitted_at' AND c.data_type='timestamp with time zone' AND c.is_nullable='NO' AND position('now()' in COALESCE(c.column_default,''))>0) OR
          (c.column_name='decided_at' AND c.data_type='timestamp with time zone' AND c.is_nullable='YES') OR
          (c.column_name='decided_by' AND c.data_type='uuid' AND c.is_nullable='YES') OR
          (c.column_name='decision_message' AND c.data_type='character varying' AND c.character_maximum_length=500 AND c.is_nullable='YES'))) AS columns023,
        (SELECT COUNT(*)::int FROM pg_constraint c WHERE c.conrelid=to_regclass('public.department_correction_requests') AND c.contype='f' AND c.convalidated AND NOT c.condeferrable AND NOT c.condeferred AND (
          (c.conname='department_correction_requests_volunteer_id_fkey' AND c.confrelid=to_regclass('public.volunteers') AND c.confdeltype='c' AND c.confupdtype='a' AND pg_get_constraintdef(c.oid)='FOREIGN KEY (volunteer_id) REFERENCES volunteers(id) ON DELETE CASCADE') OR
          (c.conname='department_correction_requests_current_department_id_fkey' AND c.confrelid=to_regclass('public.departments') AND c.confdeltype='r' AND c.confupdtype='a' AND pg_get_constraintdef(c.oid)='FOREIGN KEY (current_department_id) REFERENCES departments(id) ON DELETE RESTRICT') OR
          (c.conname='department_correction_requests_requested_department_id_fkey' AND c.confrelid=to_regclass('public.departments') AND c.confdeltype='r' AND c.confupdtype='a' AND pg_get_constraintdef(c.oid)='FOREIGN KEY (requested_department_id) REFERENCES departments(id) ON DELETE RESTRICT') OR
          (c.conname='department_correction_requests_decided_by_fkey' AND c.confrelid=to_regclass('public.users') AND c.confdeltype='n' AND c.confupdtype='a' AND pg_get_constraintdef(c.oid)='FOREIGN KEY (decided_by) REFERENCES users(id) ON DELETE SET NULL'))) AS foreign_keys023,
        (SELECT COUNT(*)::int FROM pg_constraint c WHERE c.conrelid=to_regclass('public.department_correction_requests') AND c.contype='c' AND c.convalidated AND NOT c.condeferrable AND NOT c.condeferred AND ((c.conname='department_correction_requests_status_check' AND pg_get_constraintdef(c.oid)='CHECK (((status)::text = ANY ((ARRAY[''PENDING''::character varying, ''APPROVED''::character varying, ''REJECTED''::character varying])::text[])))') OR (c.conname='department_correction_requests_check' AND pg_get_constraintdef(c.oid)='CHECK (((((status)::text = ''PENDING''::text) AND (decided_at IS NULL)) OR (((status)::text <> ''PENDING''::text) AND (decided_at IS NOT NULL))))'))) AS checks023,
        EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid=to_regclass('public.department_correction_requests') AND c.conname='department_correction_requests_pkey' AND c.contype='p' AND c.convalidated AND NOT c.condeferrable AND pg_get_constraintdef(c.oid)='PRIMARY KEY (id)') AS primary_key023,
        (SELECT COUNT(*)::int FROM pg_constraint c WHERE c.conrelid=to_regclass('public.department_correction_requests') AND c.contype IN ('p','f','c')) AS constraints023_total,
        EXISTS (SELECT 1 FROM pg_index i WHERE i.indexrelid=to_regclass('public.uq_department_correction_one_pending_per_volunteer') AND i.indrelid=to_regclass('public.department_correction_requests') AND i.indisvalid AND i.indisready AND i.indisunique AND i.indnatts=1 AND pg_get_indexdef(i.indexrelid)='CREATE UNIQUE INDEX uq_department_correction_one_pending_per_volunteer ON public.department_correction_requests USING btree (volunteer_id) WHERE ((status)::text = ''PENDING''::text)') AS unique_index023,
        EXISTS (SELECT 1 FROM pg_index i WHERE i.indexrelid=to_regclass('public.idx_department_correction_requests_target_status') AND i.indrelid=to_regclass('public.department_correction_requests') AND i.indisvalid AND i.indisready AND NOT i.indisunique AND i.indnatts=3 AND pg_get_indexdef(i.indexrelid)='CREATE INDEX idx_department_correction_requests_target_status ON public.department_correction_requests USING btree (requested_department_id, status, submitted_at DESC)') AS target_index023,
        EXISTS (SELECT 1 FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id WHERE r.code='DEPARTMENT_LEADER' AND p.code='volunteers:review_department_corrections') AS permission023,
        (SELECT COUNT(*)::int FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE p.code='volunteers:review_department_corrections') AS permission023_assignments,
        EXISTS (SELECT 1 FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id WHERE r.code<>'DEPARTMENT_LEADER' AND p.code='volunteers:review_department_corrections') AS permission023_wrong_roles,
        to_regclass('public.uq_department_correction_one_pending_per_volunteer') IS NOT NULL AS unique_index023_present,
        to_regclass('public.idx_department_correction_requests_target_status') IS NOT NULL AS target_index023_present,

        EXISTS (SELECT 1 FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id WHERE r.code='DEPARTMENT_ADMIN' AND p.code='users:delete_assigned') AS permission021,
        (SELECT COUNT(*)::int FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id WHERE p.code='users:delete_assigned') AS permission021_assignments,
        EXISTS (SELECT 1 FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id WHERE r.code='DEPARTMENT_ADMIN' AND p.code='users:manage') AS broad_permission021,

        to_regclass('public.account_deletion_jobs') IS NOT NULL AS table024,
        to_regclass('public.account_deletion_file_manifest') IS NOT NULL AS manifest024,
        (SELECT COUNT(*)::int FROM information_schema.columns c WHERE c.table_schema='public' AND (
          (c.table_name='account_deletion_jobs' AND ((c.column_name='id' AND c.data_type='uuid' AND c.is_nullable='NO' AND position('gen_random_uuid' in COALESCE(c.column_default,''))>0) OR (c.column_name IN ('target_user_id','requested_by') AND c.data_type='uuid' AND c.is_nullable='NO' AND c.column_default IS NULL) OR (c.column_name='status' AND c.data_type='character varying' AND c.character_maximum_length=24 AND c.is_nullable='NO' AND position('CLEANUP_PENDING' in COALESCE(c.column_default,''))>0) OR (c.column_name='created_at' AND c.data_type='timestamp with time zone' AND c.is_nullable='NO' AND position('now()' in COALESCE(c.column_default,''))>0) OR (c.column_name='completed_at' AND c.data_type='timestamp with time zone' AND c.is_nullable='YES'))) OR
          (c.table_name='account_deletion_file_manifest' AND ((c.column_name IN ('job_id','file_id') AND c.data_type='uuid' AND c.is_nullable='NO') OR (c.column_name='storage_provider' AND c.data_type='character varying' AND c.character_maximum_length=16 AND c.is_nullable='YES') OR (c.column_name='storage_key' AND c.data_type='text' AND c.is_nullable='YES') OR (c.column_name='storage_path' AND c.data_type='text' AND c.is_nullable='NO') OR (c.column_name='disposition' AND c.data_type='character varying' AND c.character_maximum_length=16 AND c.is_nullable='NO') OR (c.column_name='state' AND c.data_type='character varying' AND c.character_maximum_length=16 AND c.is_nullable='NO' AND position('PENDING' in COALESCE(c.column_default,''))>0) OR (c.column_name='preserve_reason' AND c.data_type='character varying' AND c.character_maximum_length=120 AND c.is_nullable='YES') OR (c.column_name='attempt_count' AND c.data_type='integer' AND c.is_nullable='NO' AND c.column_default='0') OR (c.column_name='last_attempt_at' AND c.data_type='timestamp with time zone' AND c.is_nullable='YES') OR (c.column_name='last_error' AND c.data_type='character varying' AND c.character_maximum_length=64 AND c.is_nullable='YES') OR (c.column_name='updated_at' AND c.data_type='timestamp with time zone' AND c.is_nullable='NO' AND position('now()' in COALESCE(c.column_default,''))>0))))) AS columns024,
        (SELECT COUNT(*)::int FROM information_schema.columns c WHERE c.table_schema='public' AND ((c.table_name='account_deletion_jobs' AND c.column_name IN ('id','target_user_id','requested_by','status','created_at','completed_at')) OR (c.table_name='account_deletion_file_manifest' AND c.column_name IN ('job_id','file_id','storage_provider','storage_key','storage_path','disposition','state','preserve_reason','attempt_count','last_attempt_at','last_error','updated_at')))) AS columns024_present,
        ((CASE WHEN EXISTS (SELECT 1 FROM pg_index i WHERE i.indexrelid=to_regclass('public.account_deletion_one_pending_per_user_idx') AND i.indrelid=to_regclass('public.account_deletion_jobs') AND i.indisunique AND i.indnatts=1 AND pg_get_indexdef(i.indexrelid,1,true)='target_user_id' AND i.indpred IS NOT NULL AND position('CLEANUP_PENDING' in pg_get_expr(i.indpred,i.indrelid))>0) THEN 1 ELSE 0 END) +
         (CASE WHEN EXISTS (SELECT 1 FROM pg_index i WHERE i.indexrelid=to_regclass('public.account_deletion_completed_user_idx') AND i.indrelid=to_regclass('public.account_deletion_jobs') AND NOT i.indisunique AND i.indnatts=2 AND pg_get_indexdef(i.indexrelid,1,true)='target_user_id' AND pg_get_indexdef(i.indexrelid,2,true)='completed_at' AND i.indpred IS NOT NULL AND position('COMPLETED' in pg_get_expr(i.indpred,i.indrelid))>0) THEN 1 ELSE 0 END) +
         (CASE WHEN EXISTS (SELECT 1 FROM pg_index i WHERE i.indexrelid=to_regclass('public.account_deletion_manifest_pending_idx') AND i.indrelid=to_regclass('public.account_deletion_file_manifest') AND NOT i.indisunique AND i.indnatts=2 AND pg_get_indexdef(i.indexrelid,1,true)='job_id' AND pg_get_indexdef(i.indexrelid,2,true)='file_id' AND i.indpred IS NOT NULL AND position('PENDING' in pg_get_expr(i.indpred,i.indrelid))>0) THEN 1 ELSE 0 END)) AS indexes024,
        (SELECT COUNT(*)::int FROM pg_indexes WHERE schemaname='public' AND indexname IN ('account_deletion_one_pending_per_user_idx','account_deletion_completed_user_idx','account_deletion_manifest_pending_idx')) AS indexes024_present,
        (SELECT COUNT(*)::int FROM pg_constraint c WHERE (c.conrelid=to_regclass('public.account_deletion_jobs') AND ((c.conname='account_deletion_jobs_pkey' AND c.contype='p' AND pg_get_constraintdef(c.oid)='PRIMARY KEY (id)') OR (c.conname='account_deletion_jobs_status_check' AND c.contype='c' AND c.convalidated AND position('CLEANUP_PENDING' in pg_get_constraintdef(c.oid))>0 AND position('COMPLETED' in pg_get_constraintdef(c.oid))>0) OR (c.conname='account_deletion_jobs_check' AND c.contype='c' AND c.convalidated AND position('completed_at' in pg_get_constraintdef(c.oid))>0))) OR (c.conrelid=to_regclass('public.account_deletion_file_manifest') AND ((c.conname='account_deletion_file_manifest_pkey' AND c.contype='p' AND pg_get_constraintdef(c.oid)='PRIMARY KEY (job_id, file_id)') OR (c.contype='c' AND c.convalidated AND ((position('DELETE' in pg_get_constraintdef(c.oid))>0 AND position('PRESERVE' in pg_get_constraintdef(c.oid))>0) OR (position('PENDING' in pg_get_constraintdef(c.oid))>0 AND position('DELETED' in pg_get_constraintdef(c.oid))>0 AND position('PRESERVED' in pg_get_constraintdef(c.oid))>0) OR (position('attempt_count' in pg_get_constraintdef(c.oid))>0 AND position('0' in pg_get_constraintdef(c.oid))>0) OR (position('preserve_reason' in pg_get_constraintdef(c.oid))>0 AND position('disposition' in pg_get_constraintdef(c.oid))>0) OR (position('state' in pg_get_constraintdef(c.oid))>0 AND position('disposition' in pg_get_constraintdef(c.oid))>0)))))) AS constraints024,
        (SELECT COUNT(*)::int FROM pg_constraint c WHERE c.convalidated AND c.conname = ANY(ARRAY[
          'account_deletion_jobs_pkey','account_deletion_jobs_status_check','account_deletion_jobs_check',
          'account_deletion_file_manifest_pkey','account_deletion_file_manifest_disposition_check',
          'account_deletion_file_manifest_state_check','account_deletion_file_manifest_attempt_count_check',
          'account_deletion_file_manifest_check','account_deletion_file_manifest_check1'
        ]) AND ((c.conrelid=to_regclass('public.account_deletion_jobs') AND c.contype IN ('p','c')) OR
                (c.conrelid=to_regclass('public.account_deletion_file_manifest') AND c.contype IN ('p','c')))) AS constraints024_names,
        (SELECT COUNT(*)::int FROM pg_constraint c WHERE c.convalidated AND (
          (c.conrelid=to_regclass('public.account_deletion_jobs') AND c.conname='account_deletion_jobs_pkey' AND c.contype='p' AND pg_get_constraintdef(c.oid)='PRIMARY KEY (id)') OR
          (c.conrelid=to_regclass('public.account_deletion_jobs') AND c.conname='account_deletion_jobs_status_check' AND c.contype='c' AND pg_get_constraintdef(c.oid)='CHECK (((status)::text = ANY ((ARRAY[''CLEANUP_PENDING''::character varying, ''COMPLETED''::character varying])::text[])))') OR
          (c.conrelid=to_regclass('public.account_deletion_jobs') AND c.conname='account_deletion_jobs_check' AND c.contype='c' AND pg_get_constraintdef(c.oid)='CHECK (((((status)::text = ''CLEANUP_PENDING''::text) AND (completed_at IS NULL)) OR (((status)::text = ''COMPLETED''::text) AND (completed_at IS NOT NULL))))') OR
          (c.conrelid=to_regclass('public.account_deletion_file_manifest') AND c.conname='account_deletion_file_manifest_pkey' AND c.contype='p' AND pg_get_constraintdef(c.oid)='PRIMARY KEY (job_id, file_id)') OR
          (c.conrelid=to_regclass('public.account_deletion_file_manifest') AND c.conname='account_deletion_file_manifest_disposition_check' AND c.contype='c' AND pg_get_constraintdef(c.oid)='CHECK (((disposition)::text = ANY ((ARRAY[''DELETE''::character varying, ''PRESERVE''::character varying])::text[])))') OR
          (c.conrelid=to_regclass('public.account_deletion_file_manifest') AND c.conname='account_deletion_file_manifest_state_check' AND c.contype='c' AND pg_get_constraintdef(c.oid)='CHECK (((state)::text = ANY ((ARRAY[''PENDING''::character varying, ''DELETED''::character varying, ''PRESERVED''::character varying])::text[])))') OR
          (c.conrelid=to_regclass('public.account_deletion_file_manifest') AND c.conname='account_deletion_file_manifest_attempt_count_check' AND c.contype='c' AND pg_get_constraintdef(c.oid)='CHECK ((attempt_count >= 0))') OR
          (c.conrelid=to_regclass('public.account_deletion_file_manifest') AND c.conname='account_deletion_file_manifest_check' AND c.contype='c' AND pg_get_constraintdef(c.oid)='CHECK (((((disposition)::text = ''DELETE''::text) AND (preserve_reason IS NULL)) OR (((disposition)::text = ''PRESERVE''::text) AND (preserve_reason IS NOT NULL))))') OR
          (c.conrelid=to_regclass('public.account_deletion_file_manifest') AND c.conname='account_deletion_file_manifest_check1' AND c.contype='c' AND pg_get_constraintdef(c.oid)='CHECK (((((disposition)::text = ''DELETE''::text) AND ((state)::text = ANY ((ARRAY[''PENDING''::character varying, ''DELETED''::character varying])::text[]))) OR (((disposition)::text = ''PRESERVE''::text) AND ((state)::text = ''PRESERVED''::text))))')
        )) AS constraints024_exact,
        (SELECT COUNT(*)::int FROM pg_constraint c WHERE c.conrelid IN (to_regclass('public.account_deletion_jobs'),to_regclass('public.account_deletion_file_manifest')) AND c.contype IN ('p','c')) AS constraints024_total,
        EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid=to_regclass('public.account_deletion_file_manifest') AND c.conname='account_deletion_file_manifest_job_id_fkey' AND c.contype='f' AND c.confrelid=to_regclass('public.account_deletion_jobs') AND c.confdeltype='c' AND c.convalidated AND pg_get_constraintdef(c.oid)='FOREIGN KEY (job_id) REFERENCES account_deletion_jobs(id) ON DELETE CASCADE') AS manifest_fk024,

        EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid=to_regclass('public.certificates') AND c.conname='certificates_volunteer_id_fkey' AND c.contype='f' AND c.confrelid=to_regclass('public.volunteers') AND pg_get_constraintdef(c.oid) LIKE 'FOREIGN KEY (volunteer_id) REFERENCES volunteers(id)%') AS fk025,
        EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='certificates' AND column_name='volunteer_id' AND data_type='uuid' AND is_nullable='YES') AS nullable025,
        EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid=to_regclass('public.certificates') AND c.conname='certificates_volunteer_id_fkey' AND c.contype='f' AND c.confdeltype='n' AND c.convalidated AND pg_get_constraintdef(c.oid)='FOREIGN KEY (volunteer_id) REFERENCES volunteers(id) ON DELETE SET NULL') AS set_null025,
        EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid=to_regclass('public.certificates') AND c.conname='certificates_volunteer_id_fkey' AND c.contype='f' AND c.confdeltype='r' AND c.convalidated) AS restrict025,
        to_regclass('public.certificates') IS NOT NULL AS table025,

        to_regclass('public.volunteer_department_migration_notices') IS NOT NULL AS table022,
        EXISTS (SELECT 1 FROM pg_index i WHERE i.indexrelid=to_regclass('public.idx_volunteer_department_migration_notices_pending') AND i.indrelid=to_regclass('public.volunteer_department_migration_notices') AND i.indisvalid AND i.indisready) AS index022,
        to_regclass('public.idx_volunteer_department_migration_notices_pending') IS NOT NULL AS index022_present,
        EXISTS (SELECT 1 FROM departments WHERE code='HUM' AND name='Humanities' AND status='ACTIVE') AS hum_active_022,
        (SELECT COUNT(*)::int FROM departments WHERE code IN ('PSY','ENG','MEDIA','ECON','SSL') AND status='INACTIVE') AS inactive_sources_022,

        to_regclass('public.maintenance_mode_config') IS NOT NULL AS table023_maint,
        (SELECT COUNT(*)::int FROM information_schema.columns WHERE table_schema='public' AND table_name='maintenance_mode_config' AND column_name IN ('id','is_enabled','headline','description','footer','maintenance_reason','expected_return_at','enabled_by','enabled_at','disabled_by','disabled_at','updated_by','updated_at')) AS columns023_maint,
        (SELECT COUNT(*)::int FROM pg_constraint c WHERE c.conrelid=to_regclass('public.maintenance_mode_config') AND c.convalidated AND c.contype IN ('p','f','c')) AS constraints023_maint
    `;
    const inspectSchema = async () => {
      const base = await tx.query<{
        f020: number; f020_present: number; c020: number; c020_present: number; i020: boolean; i020_present: boolean;
        table023: boolean; columns023: number; foreign_keys023: number; checks023: number; primary_key023: boolean; constraints023_total: number;
        unique_index023: boolean; target_index023: boolean; unique_index023_present: boolean; target_index023_present: boolean;
        permission023: boolean; permission023_assignments: number; permission023_wrong_roles: boolean; permission021: boolean; permission021_assignments: number; broad_permission021: boolean;
        table024: boolean; manifest024: boolean; indexes024: number; indexes024_present: number; columns024: number; columns024_present: number; constraints024: number; constraints024_names: number; constraints024_exact: number; constraints024_total: number; manifest_fk024: boolean;
        fk025: boolean; nullable025: boolean; set_null025: boolean; restrict025: boolean; table025: boolean;
        table022: boolean; index022: boolean; index022_present: boolean; hum_active_022: boolean; inactive_sources_022: number;
        table023_maint: boolean; columns023_maint: number; constraints023_maint: number;
      }>(schemaSql);
      const row = base.rows[0];
      if (!row) return { rows: [] as Array<typeof row & { row023_maint: boolean }> };
      let row023_maint = false;
      if (row.table023_maint) {
        const maintRow = await tx.query<{ exists: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM maintenance_mode_config WHERE id = TRUE) AS exists',
        );
        row023_maint = Boolean(maintRow.rows[0]?.exists);
      }
      return { rows: [{ ...row, row023_maint }] };
    };
    const schema = await inspectSchema();
    const current = schema.rows[0];
    if (!current) throw new TargetedMigrationRefusedError('Could not inspect workflow migration preconditions.');
    const migration019Schema = await tx.query<Record<string, boolean>>(accountDeletionPostflightSql);
    if (!migration019Schema.rows[0] || Object.values(migration019Schema.rows[0]).some((value) => value !== true)) {
      throw new TargetedMigrationRefusedError('Migration 019 is ledgered but its required schema definitions are incomplete or incorrect.');
    }
    if (!current.permission021 || current.permission021_assignments !== 1 || current.broad_permission021) {
      throw new TargetedMigrationRefusedError('Migration 021 permission scope is inconsistent; expected only users:delete_assigned for Department Admins and no broad users:manage grant.');
    }
    const entries = new Map<string, boolean>();
    for (const file of WORKFLOW_RELEASE_MIGRATIONS) {
      const result = await tx.query<{ exists: boolean }>('SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE filename=$1) AS exists', [file]);
      entries.set(file, Boolean(result.rows[0]?.exists));
    }
    const states = [
      { file: '020_durable_file_storage.sql', complete: current.f020 === 4 && current.c020 === 4 && current.i020, empty: current.f020_present === 0 && current.c020_present === 0 && !current.i020_present },
      { file: '022_humanities_department_restructure.sql', complete: current.table022 && current.index022 && current.hum_active_022 && current.inactive_sources_022 === 5, empty: !current.table022 && !current.index022_present && current.inactive_sources_022 === 0 },
      { file: '023_maintenance_mode.sql', complete: current.table023_maint && current.columns023_maint === 13 && current.constraints023_maint === 8 && current.row023_maint, empty: !current.table023_maint },
      { file: '023_account_deletion_and_department_corrections.sql', complete: current.table023 && current.columns023 === 9 && current.foreign_keys023 === 4 && current.checks023 === 2 && current.primary_key023 && current.constraints023_total === 7 && current.unique_index023 && current.target_index023 && current.permission023 && current.permission023_assignments === 1 && !current.permission023_wrong_roles, empty: !current.table023 && !current.unique_index023_present && !current.target_index023_present && !current.permission023 },
      { file: '024_persistent_account_deletion_jobs.sql', complete: current.table024 && current.manifest024 && current.columns024 === 18 && current.constraints024 === 9 && current.constraints024_names === 9 && current.constraints024_exact === 9 && current.constraints024_total === 9 && current.manifest_fk024 && current.indexes024 === 3, empty: !current.table024 && !current.manifest024 && current.columns024_present === 0 && current.constraints024 === 0 && current.constraints024_names === 0 && current.constraints024_exact === 0 && current.constraints024_total === 0 && !current.manifest_fk024 && current.indexes024_present === 0 },
      { file: '025_detach_legacy_institutional_references.sql', complete: current.table025 && current.fk025 && current.nullable025 && current.set_null025, empty: current.table025 && current.fk025 && !current.nullable025 && current.restrict025 },
    ];
    for (const state of states) {
      const isApplied = entries.get(state.file)!;
      if ((isApplied && !state.complete) || (!isApplied && !state.empty && !state.complete)) {
        throw new TargetedMigrationRefusedError(`${state.file} has a partial or unexpected schema state; manual review is required.`);
      }
      if (!isApplied && state.complete) {
        throw new TargetedMigrationRefusedError(`${state.file} appears applied in schema but is absent from the ledger; refusing to fabricate migration history.`);
      }
    }
    for (const state of states) {
      if (entries.get(state.file)) continue;
      await tx.query(sqlByFile.get(state.file)!);
      await tx.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [state.file]);
      applied.push(state.file);
    }
    const postflight = (await inspectSchema()).rows[0];
    if (!postflight || postflight.f020 !== 4 || postflight.c020 !== 4 || !postflight.i020 || !postflight.permission021 || postflight.permission021_assignments !== 1 || postflight.broad_permission021
      || !postflight.table022 || !postflight.index022 || !postflight.hum_active_022 || postflight.inactive_sources_022 !== 5
      || !postflight.table023_maint || postflight.columns023_maint !== 13 || postflight.constraints023_maint !== 8 || !postflight.row023_maint
      || !postflight.table023 || postflight.columns023 !== 9 || postflight.foreign_keys023 !== 4 || postflight.checks023 !== 2 || !postflight.primary_key023 || postflight.constraints023_total !== 7 || !postflight.unique_index023 || !postflight.target_index023 || !postflight.permission023 || postflight.permission023_assignments !== 1 || postflight.permission023_wrong_roles
      || !postflight.table024 || !postflight.manifest024 || postflight.columns024 !== 18 || postflight.constraints024 !== 9 || postflight.constraints024_names !== 9 || postflight.constraints024_exact !== 9 || postflight.constraints024_total !== 9 || !postflight.manifest_fk024 || postflight.indexes024 !== 3
      || !postflight.table025 || !postflight.fk025 || !postflight.nullable025 || !postflight.set_null025) {
      throw new TargetedMigrationRefusedError('Workflow migration postflight failed; the transaction will roll back.');
    }
  });
  return applied;
}

if (process.argv[1] && path.parse(process.argv[1]).name === 'migrate') {
  const db = getDb();
  runMigrations(db)
    .then((applied) => {
      console.log(
        applied.length > 0
          ? `Applied migrations: ${applied.join(', ')}`
          : 'Database schema is already up to date.',
      );
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exitCode = 1;
    })
    .finally(() => db.close());
}
