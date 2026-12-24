import { mkdtemp, copyFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { DbPool } from '../db/client.js';
import { getMigrationsDir } from '../db/migrate.js';
import { runTargetedMigrationCommand } from '../db/migrate-account-deletion.js';
import { createTestPglitePool } from './pglite-adapter.js';

const migrationFile = '019_preserve_history_on_account_deletion.sql';
const volunteerUserId = '00000000-0000-4000-8000-000000000001';
const coordinatorUserId = '00000000-0000-4000-8000-000000000002';
const volunteerId = '10000000-0000-4000-8000-000000000001';
const applicationId = '20000000-0000-4000-8000-000000000001';
const enrollmentId = '30000000-0000-4000-8000-000000000001';
const attendanceId = '40000000-0000-4000-8000-000000000001';
const fileId = '50000000-0000-4000-8000-000000000001';
const certificateId = '60000000-0000-4000-8000-000000000001';
const eventId = '70000000-0000-4000-8000-000000000001';

async function createPre019Database(): Promise<DbPool> {
  const db = await createTestPglitePool();
  await db.query(`
    CREATE TABLE schema_migrations (filename VARCHAR(255) PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    INSERT INTO schema_migrations (filename) VALUES
      ('001_initial_schema.sql'), ('005_volunteer_registration_approvals.sql'), ('018_link_contacts_to_coordinator_accounts.sql');
    CREATE TABLE users (id UUID PRIMARY KEY, email TEXT NOT NULL UNIQUE);
    CREATE TABLE volunteers (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL UNIQUE,
      mobile_number VARCHAR(20) NOT NULL,
      CONSTRAINT volunteers_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT
    );
    CREATE TABLE attendance_records (
      id UUID PRIMARY KEY,
      volunteer_id UUID NOT NULL REFERENCES volunteers(id) ON DELETE RESTRICT,
      marked_by UUID NOT NULL,
      CONSTRAINT attendance_records_marked_by_fkey FOREIGN KEY (marked_by) REFERENCES users(id) ON DELETE RESTRICT
    );
    CREATE TABLE attendance_audit_logs (
      id UUID PRIMARY KEY,
      attendance_record_id UUID NOT NULL REFERENCES attendance_records(id) ON DELETE RESTRICT,
      volunteer_id UUID NOT NULL REFERENCES volunteers(id) ON DELETE RESTRICT,
      performed_by UUID NOT NULL,
      CONSTRAINT attendance_audit_logs_performed_by_fkey FOREIGN KEY (performed_by) REFERENCES users(id) ON DELETE RESTRICT
    );
    CREATE TABLE department_assignments (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL,
      CONSTRAINT department_assignments_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE event_coordinators (
      event_id UUID NOT NULL,
      user_id UUID NOT NULL,
      assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT event_coordinators_pkey PRIMARY KEY (event_id, user_id),
      CONSTRAINT event_coordinators_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE volunteer_applications (
      id UUID PRIMARY KEY,
      date_of_birth DATE NOT NULL,
      mobile_number VARCHAR(30) NOT NULL,
      password_hash TEXT NOT NULL,
      volunteer_id UUID REFERENCES volunteers(id) ON DELETE SET NULL,
      reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE TABLE volunteer_application_history (
      id UUID PRIMARY KEY,
      application_id UUID NOT NULL REFERENCES volunteer_applications(id) ON DELETE CASCADE,
      actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      note TEXT NOT NULL
    );
    CREATE TABLE academic_enrollments (
      id UUID PRIMARY KEY,
      volunteer_id UUID NOT NULL REFERENCES volunteers(id) ON DELETE RESTRICT,
      status TEXT NOT NULL
    );
    CREATE TABLE event_participants (
      id UUID PRIMARY KEY,
      volunteer_id UUID NOT NULL REFERENCES volunteers(id) ON DELETE RESTRICT
    );
    CREATE TABLE uploaded_files (
      id UUID PRIMARY KEY,
      storage_path TEXT NOT NULL,
      uploaded_by UUID REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE TABLE certificates (
      id UUID PRIMARY KEY,
      volunteer_id UUID NOT NULL REFERENCES volunteers(id) ON DELETE RESTRICT,
      file_id UUID REFERENCES uploaded_files(id) ON DELETE SET NULL,
      file_url TEXT NOT NULL,
      certificate_number TEXT NOT NULL
    );
    INSERT INTO users (id, email) VALUES
      ('${volunteerUserId}', 'volunteer@example.test'),
      ('${coordinatorUserId}', 'coordinator@example.test');
    INSERT INTO volunteers (id, user_id, mobile_number)
      VALUES ('${volunteerId}', '${volunteerUserId}', '555-0199');
    INSERT INTO academic_enrollments (id, volunteer_id, status)
      VALUES ('${enrollmentId}', '${volunteerId}', 'COMPLETED');
    INSERT INTO event_participants (id, volunteer_id)
      VALUES ('${eventId}', '${volunteerId}');
    INSERT INTO attendance_records (id, volunteer_id, marked_by)
      VALUES ('${attendanceId}', '${volunteerId}', '${coordinatorUserId}');
    INSERT INTO attendance_audit_logs (id, attendance_record_id, volunteer_id, performed_by)
      VALUES ('80000000-0000-4000-8000-000000000001', '${attendanceId}', '${volunteerId}', '${coordinatorUserId}');
    INSERT INTO department_assignments (id, user_id)
      VALUES ('90000000-0000-4000-8000-000000000001', '${coordinatorUserId}');
    INSERT INTO event_coordinators (event_id, user_id)
      VALUES ('${eventId}', '${coordinatorUserId}');
    INSERT INTO volunteer_applications (id, date_of_birth, mobile_number, password_hash, volunteer_id, reviewed_by)
      VALUES ('${applicationId}', '2004-01-02', '555-0199', 'retained-hash', '${volunteerId}', '${coordinatorUserId}');
    INSERT INTO volunteer_application_history (id, application_id, actor_user_id, note)
      VALUES ('a0000000-0000-4000-8000-000000000001', '${applicationId}', '${coordinatorUserId}', 'application reviewed');
    INSERT INTO uploaded_files (id, storage_path, uploaded_by)
      VALUES ('${fileId}', '/tmp/disposable-certificate.pdf', '${coordinatorUserId}');
    INSERT INTO certificates (id, volunteer_id, file_id, file_url, certificate_number)
      VALUES ('${certificateId}', '${volunteerId}', '${fileId}', '/files/disposable-certificate.pdf', 'CERT-DISPOSABLE-1');
  `);
  return db;
}

async function withTargetedDatabase<T>(run: (db: DbPool, migrationsDir: string) => Promise<T>): Promise<T> {
  const db = await createPre019Database();
  const migrationsDir = await mkdtemp(path.join(os.tmpdir(), 'yrc-targeted-019-'));
  try {
    await copyFile(path.join(getMigrationsDir(), migrationFile), path.join(migrationsDir, migrationFile));
    return await run(db, migrationsDir);
  } finally {
    await db.close();
    await rm(migrationsDir, { recursive: true, force: true });
  }
}

describe('targeted migration 019 in disposable PGlite', () => {
  it('executes the exact 019 SQL and preserves representative historical rows and relationships', async () => {
    await withTargetedDatabase(async (db, migrationsDir) => {
      const beforeCounts = await db.query<{ volunteers: number; enrollments: number; participants: number; attendance: number; attendanceAudit: number; assignments: number; coordinators: number; applications: number; applicationHistory: number; files: number; certificates: number }>(`
        SELECT (SELECT count(*)::int FROM volunteers) AS volunteers,
               (SELECT count(*)::int FROM academic_enrollments) AS enrollments,
               (SELECT count(*)::int FROM event_participants) AS participants,
               (SELECT count(*)::int FROM attendance_records) AS attendance,
               (SELECT count(*)::int FROM attendance_audit_logs) AS "attendanceAudit",
               (SELECT count(*)::int FROM department_assignments) AS assignments,
               (SELECT count(*)::int FROM event_coordinators) AS coordinators,
               (SELECT count(*)::int FROM volunteer_applications) AS applications,
               (SELECT count(*)::int FROM volunteer_application_history) AS "applicationHistory",
               (SELECT count(*)::int FROM uploaded_files) AS files,
               (SELECT count(*)::int FROM certificates) AS certificates
      `);

      await runTargetedMigrationCommand(db, ['--confirm-production'], migrationsDir);

      const afterCounts = await db.query<{ volunteers: number; enrollments: number; participants: number; attendance: number; attendanceAudit: number; assignments: number; coordinators: number; applications: number; applicationHistory: number; files: number; certificates: number }>(`
        SELECT (SELECT count(*)::int FROM volunteers) AS volunteers,
               (SELECT count(*)::int FROM academic_enrollments) AS enrollments,
               (SELECT count(*)::int FROM event_participants) AS participants,
               (SELECT count(*)::int FROM attendance_records) AS attendance,
               (SELECT count(*)::int FROM attendance_audit_logs) AS "attendanceAudit",
               (SELECT count(*)::int FROM department_assignments) AS assignments,
               (SELECT count(*)::int FROM event_coordinators) AS coordinators,
               (SELECT count(*)::int FROM volunteer_applications) AS applications,
               (SELECT count(*)::int FROM volunteer_application_history) AS "applicationHistory",
               (SELECT count(*)::int FROM uploaded_files) AS files,
               (SELECT count(*)::int FROM certificates) AS certificates
      `);
      expect(afterCounts.rows[0]).toEqual(beforeCounts.rows[0]);
      const preserved = await db.query<{ user_id: string; mobile_number: string; enrollment_status: string; participant: string; certificate_number: string; file_url: string; file_path: string; application_hash: string; event_coordinator_user_id: string }>(
        `SELECT v.user_id, v.mobile_number,
                ae.status AS enrollment_status,
                ep.id::text AS participant,
                cert.certificate_number, cert.file_url, uf.storage_path AS file_path,
                va.password_hash AS application_hash,
                ec.user_id AS event_coordinator_user_id
         FROM volunteers v
         JOIN academic_enrollments ae ON ae.volunteer_id = v.id
         JOIN event_participants ep ON ep.volunteer_id = v.id
         JOIN certificates cert ON cert.volunteer_id = v.id
         JOIN uploaded_files uf ON uf.id = cert.file_id
         JOIN volunteer_applications va ON va.volunteer_id = v.id
         JOIN event_coordinators ec ON ec.user_id IS NOT NULL
         WHERE v.id = $1`, [volunteerId],
      );
      expect(preserved.rows).toEqual([{
        user_id: volunteerUserId,
        mobile_number: '555-0199',
        enrollment_status: 'COMPLETED',
        participant: eventId,
        certificate_number: 'CERT-DISPOSABLE-1',
        file_url: '/files/disposable-certificate.pdf',
        file_path: '/tmp/disposable-certificate.pdf',
        application_hash: 'retained-hash',
        event_coordinator_user_id: coordinatorUserId,
      }]);
      expect((await db.query<{ id: string }>('SELECT id FROM attendance_records WHERE id = $1', [attendanceId])).rows).toHaveLength(1);
      expect((await db.query<{ id: string }>('SELECT id FROM attendance_audit_logs WHERE attendance_record_id = $1', [attendanceId])).rows).toHaveLength(1);
      expect((await db.query<{ marked_by: string; performed_by: string; assigned_user_id: string; reviewed_by: string; history_actor_id: string }>(
        `SELECT ar.marked_by, aal.performed_by, da.user_id AS assigned_user_id,
                va.reviewed_by, vah.actor_user_id AS history_actor_id
         FROM attendance_records ar
         JOIN attendance_audit_logs aal ON aal.attendance_record_id = ar.id
         JOIN department_assignments da ON da.user_id = $2
         JOIN volunteer_applications va ON va.volunteer_id = ar.volunteer_id
         JOIN volunteer_application_history vah ON vah.application_id = va.id
         WHERE ar.id = $1`, [attendanceId, coordinatorUserId],
      )).rows).toEqual([{
        marked_by: coordinatorUserId,
        performed_by: coordinatorUserId,
        assigned_user_id: coordinatorUserId,
        reviewed_by: coordinatorUserId,
        history_actor_id: coordinatorUserId,
      }]);
      expect((await db.query<{ filename: string }>(
        `SELECT filename FROM schema_migrations WHERE filename IN ($1, $2, $3) ORDER BY filename`,
        ['005_volunteer_registration_approvals.sql', migrationFile, '020_durable_file_storage.sql'],
      )).rows).toEqual([{ filename: '005_volunteer_registration_approvals.sql' }, { filename: migrationFile }]);
      expect((await db.query<{ exists: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'uploaded_files' AND column_name = 'storage_provider') AS exists`,
      )).rows[0].exists).toBe(false);

      const fkActions = await db.query<{ table_name: string; constraint_name: string; action: string }>(
        `SELECT c.conrelid::regclass::text AS table_name, c.conname AS constraint_name,
                CASE c.confdeltype WHEN 'n' THEN 'SET NULL' ELSE c.confdeltype::text END AS action
         FROM pg_constraint c
         WHERE c.conname IN (
           'volunteers_user_id_fkey', 'attendance_records_marked_by_fkey',
           'attendance_audit_logs_performed_by_fkey', 'department_assignments_user_id_fkey',
           'event_coordinators_user_id_fkey'
         ) ORDER BY c.conname`,
      );
      expect(fkActions.rows).toHaveLength(5);
      expect(fkActions.rows.every((row) => row.action === 'SET NULL')).toBe(true);
      expect((await db.query<{ definition: string }>(
        `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
         WHERE conrelid = 'event_coordinators'::regclass AND conname = 'event_coordinators_pkey'`,
      )).rows[0].definition).toBe('PRIMARY KEY (id)');
      expect((await db.query<{ is_unique: boolean; has_predicate: boolean }>(
        `SELECT i.indisunique AS is_unique, i.indpred IS NOT NULL AS has_predicate
         FROM pg_index i WHERE i.indexrelid = 'event_coordinators_event_user_unique_idx'::regclass`,
      )).rows[0]).toEqual({ is_unique: true, has_predicate: true });
      const columnState = await db.query<{ table_name: string; column_name: string; is_nullable: string }>(
        `SELECT table_name, column_name, is_nullable
         FROM information_schema.columns
         WHERE table_schema = 'public' AND (
           (table_name = 'volunteers' AND column_name IN ('identity_redacted_at', 'user_id', 'mobile_number'))
           OR (table_name = 'attendance_records' AND column_name = 'marked_by')
           OR (table_name = 'attendance_audit_logs' AND column_name = 'performed_by')
           OR (table_name = 'department_assignments' AND column_name = 'user_id')
           OR (table_name = 'event_coordinators' AND column_name IN ('id', 'user_id'))
           OR (table_name = 'volunteer_applications' AND column_name IN ('identity_redacted_at', 'date_of_birth', 'mobile_number', 'password_hash'))
         ) ORDER BY table_name, column_name`,
      );
      expect(columnState.rows).toEqual([
        { table_name: 'attendance_audit_logs', column_name: 'performed_by', is_nullable: 'YES' },
        { table_name: 'attendance_records', column_name: 'marked_by', is_nullable: 'YES' },
        { table_name: 'department_assignments', column_name: 'user_id', is_nullable: 'YES' },
        { table_name: 'event_coordinators', column_name: 'id', is_nullable: 'NO' },
        { table_name: 'event_coordinators', column_name: 'user_id', is_nullable: 'YES' },
        { table_name: 'volunteer_applications', column_name: 'date_of_birth', is_nullable: 'YES' },
        { table_name: 'volunteer_applications', column_name: 'identity_redacted_at', is_nullable: 'YES' },
        { table_name: 'volunteer_applications', column_name: 'mobile_number', is_nullable: 'YES' },
        { table_name: 'volunteer_applications', column_name: 'password_hash', is_nullable: 'YES' },
        { table_name: 'volunteers', column_name: 'identity_redacted_at', is_nullable: 'YES' },
        { table_name: 'volunteers', column_name: 'mobile_number', is_nullable: 'YES' },
        { table_name: 'volunteers', column_name: 'user_id', is_nullable: 'YES' },
      ]);
      expect((await db.query<{ filename: string; count: number }>(
        'SELECT filename, count(*)::int AS count FROM schema_migrations WHERE filename = $1 GROUP BY filename',
        [migrationFile],
      )).rows).toEqual([{ filename: migrationFile, count: 1 }]);
    });
  });

  it('refuses a second command run after 019 is recorded', async () => {
    await withTargetedDatabase(async (db, migrationsDir) => {
      await runTargetedMigrationCommand(db, ['--confirm-production'], migrationsDir);
      await expect(runTargetedMigrationCommand(db, ['--confirm-production'], migrationsDir)).rejects.toThrow(/already recorded/);
      expect((await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM schema_migrations WHERE filename = $1', [migrationFile],
      )).rows[0].count).toBe(1);
    });
  });

  it('serializes concurrent targeted runs so exactly one can apply migration 019', async () => {
    await withTargetedDatabase(async (db, migrationsDir) => {
      const outcomes = await Promise.allSettled([
        runTargetedMigrationCommand(db, ['--confirm-production'], migrationsDir),
        runTargetedMigrationCommand(db, ['--confirm-production'], migrationsDir),
      ]);
      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
      expect((await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM schema_migrations WHERE filename = $1', [migrationFile],
      )).rows[0].count).toBe(1);
    });
  });

  it('refuses schema drift and missing confirmation without applying or recording 019', async () => {
    await withTargetedDatabase(async (db, migrationsDir) => {
      await expect(runTargetedMigrationCommand(db, [], migrationsDir)).rejects.toThrow(/without --confirm-production/);
      await db.query('ALTER TABLE volunteers ADD COLUMN identity_redacted_at TIMESTAMPTZ');
      await expect(runTargetedMigrationCommand(db, ['--confirm-production'], migrationsDir)).rejects.toThrow(/preflight verification failed/);
      expect((await db.query<{ exists: boolean }>(
        'SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE filename = $1) AS exists', [migrationFile],
      )).rows[0].exists).toBe(false);
      expect((await db.query<{ is_nullable: string }>(
        `SELECT is_nullable FROM information_schema.columns WHERE table_name = 'volunteers' AND column_name = 'user_id'`,
      )).rows[0].is_nullable).toBe('NO');
    });
  });
});
