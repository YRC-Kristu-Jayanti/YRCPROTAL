import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { DbPool } from '../db/client.js';
import { getMigrationsDir, runMigrations } from '../db/migrate.js';
import { signAccessToken } from '../utils/crypto.js';
import { createTestPglitePool } from './pglite-adapter.js';

const restructureMigration = '022_humanities_department_restructure.sql';
const sourceCodes = ['PSY', 'ENG', 'MEDIA', 'ECON', 'SSL'];

describe('Humanities department restructure', () => {
  let db: DbPool;
  let preMigrationDir: string;
  let app: ReturnType<typeof createApp>;
  const volunteerIds = new Map<string, string>();
  const userIds = new Map<string, string>();
  const sourceDepartmentIds = new Map<string, string>();
  const sourceDepartmentNames = new Map<string, string>();
  let leaderUserId = '';
  let leaderRoleId = '';
  let humanitiesLeaderUserId = '';
  let commerceLeaderUserId = '';
  let batchSemesterId = '';
  let eventId = '';
  let participantVolunteerId = '';
  let attendanceId = '';
  let certificateId = '';
  let fileId = '';
  let announcementId = '';
  let caCstdMembershipCount = 0;

  beforeAll(async () => {
    db = await createTestPglitePool();
    preMigrationDir = await mkdtemp(join(tmpdir(), 'yrc-humanities-pre-migration-'));
    const migrationsDir = getMigrationsDir();
    for (const filename of (await readdir(migrationsDir)).filter((file) => file.endsWith('.sql') && file !== restructureMigration)) {
      await copyFile(join(migrationsDir, filename), join(preMigrationDir, filename));
    }
    await runMigrations(db, preMigrationDir);

    const departments = await db.query<{ id: string; code: string; name: string }>(
      `SELECT id, code, name FROM departments WHERE code = ANY($1::text[])`, [sourceCodes],
    );
    expect(departments.rows).toHaveLength(sourceCodes.length);
    departments.rows.forEach((department) => {
      sourceDepartmentIds.set(department.code, department.id);
      sourceDepartmentNames.set(department.code, department.name);
    });

    const volunteerRole = await db.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'VOLUNTEER'`);
    const adminRole = await db.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'DEPARTMENT_ADMIN'`);
    const leaderRole = await db.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'DEPARTMENT_LEADER'`);
    const batch = await db.query<{ id: string }>(
      `INSERT INTO academic_batches (batch_code, name, start_year, end_year, status)
       VALUES ('HUM-TEST-2026', 'Humanities migration test batch', 2026, 2029, 'ACTIVE') RETURNING id`,
    );
    const semester = await db.query<{ id: string }>(`SELECT id FROM semesters WHERE semester_number = 1`);
    const batchSemester = await db.query<{ id: string }>(
      `INSERT INTO batch_semesters (batch_id, semester_id, academic_year, is_current, status)
       VALUES ($1, $2, '2026-2027', TRUE, 'ACTIVE') RETURNING id`,
      [batch.rows[0].id, semester.rows[0].id],
    );
    batchSemesterId = batchSemester.rows[0].id;
    const category = await db.query<{ id: string }>(`SELECT id FROM event_categories ORDER BY name LIMIT 1`);

    const leader = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ('humanities.leader@example.test', 'test-hash', 'Humanities Leadership Fixture', $1) RETURNING id`,
      [adminRole.rows[0].id],
    );
    leaderUserId = leader.rows[0].id;
    leaderRoleId = leaderRole.rows[0].id;

    const controls = await db.query<{ id: string; code: string }>(
      `SELECT id, code FROM departments WHERE code IN ('CA', 'CSTD', 'COMM') ORDER BY code`,
    );
    controls.rows.forEach((department) => sourceDepartmentIds.set(department.code, department.id));
    const fixtureDepartments = [
      ...departments.rows,
      ...controls.rows,
    ];
    for (const department of fixtureDepartments) {
      const user = await db.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, full_name, role_id)
         VALUES ($1, 'test-hash', $2, $3) RETURNING id`,
        [`humanities.${department.code.toLowerCase()}@example.test`, `Volunteer ${department.code}`, volunteerRole.rows[0].id],
      );
      userIds.set(department.code, user.rows[0].id);
      const volunteer = await db.query<{ id: string }>(
        `INSERT INTO volunteers (
           user_id, full_name, registration_number, department_id, course, batch_id,
           current_semester_id, email, mobile_number, qr_token
         ) VALUES ($1, $2, $3, $4, 'BA', $5, $6, $7, $8, $9) RETURNING id`,
        [
          user.rows[0].id,
          `Volunteer ${department.code}`,
          `HUM-${department.code}-2026`,
          department.id,
          batch.rows[0].id,
          semester.rows[0].id,
          `humanities.${department.code.toLowerCase()}@example.test`,
          `90000000${String(fixtureDepartments.indexOf(department)).padStart(2, '0')}`,
          `hum-qr-${department.code}`,
        ],
      );
      volunteerIds.set(department.code, volunteer.rows[0].id);
      await db.query(
        `INSERT INTO volunteer_applications (
           full_name, date_of_birth, registration_number, department_id, course, batch_id,
           batch_semester_id, email, mobile_number, password_hash, status, volunteer_id
         ) VALUES ($1, '2005-02-03', $2, $3, 'BA', $4, $5, $6, $7, 'test-hash', 'APPROVED', $8)`,
        [
          `Application ${department.code}`,
          `HUM-APP-${department.code}-2026`,
          department.id,
          batch.rows[0].id,
          batchSemesterId,
          `application.${department.code.toLowerCase()}@example.test`,
          `91000000${String(fixtureDepartments.indexOf(department)).padStart(2, '0')}`,
          volunteer.rows[0].id,
        ],
      );
      await db.query(
        `INSERT INTO academic_enrollments (volunteer_id, batch_id, semester_id, batch_semester_id, status)
         VALUES ($1, $2, $3, $4, 'ENROLLED')`,
        [volunteer.rows[0].id, batch.rows[0].id, semester.rows[0].id, batchSemesterId],
      );
    }

    const sourceDeptIds = sourceCodes.map((code) => sourceDepartmentIdsValue(code));
    for (const departmentId of sourceDeptIds) {
      await db.query(
        `INSERT INTO department_assignments (user_id, department_id, role_id, is_active, assigned_by)
         VALUES ($1, $2, $3, TRUE, $1)`,
        [leaderUserId, departmentId, leaderRole.rows[0].id],
      );
    }
    const humanitiesLeader = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ('humanities.department.leader@example.test', 'test-hash', 'Humanities Department Leader', $1)
       RETURNING id`, [leaderRole.rows[0].id],
    );
    humanitiesLeaderUserId = humanitiesLeader.rows[0].id;
    for (const departmentId of sourceDeptIds) {
      await db.query(
        `INSERT INTO department_assignments (user_id, department_id, role_id, is_active, assigned_by)
         VALUES ($1, $2, $3, TRUE, $1)`,
        [humanitiesLeaderUserId, departmentId, leaderRole.rows[0].id],
      );
    }
    const commerceLeader = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ('commerce.department.leader@example.test', 'test-hash', 'Commerce Department Leader', $1)
       RETURNING id`, [leaderRole.rows[0].id],
    );
    commerceLeaderUserId = commerceLeader.rows[0].id;
    await db.query(
      `INSERT INTO department_assignments (user_id, department_id, role_id, is_active, assigned_by)
       VALUES ($1, $2, $3, TRUE, $1)`,
      [commerceLeaderUserId, sourceDepartmentIdsValue('COMM'), leaderRole.rows[0].id],
    );
    await db.query(
      `INSERT INTO department_access_group_members (group_code, department_id, role_id)
       VALUES ('HUM_TEST_SHARED_LEADERSHIP', $1, $2), ('HUM_TEST_SHARED_LEADERSHIP', $3, $2)`,
      [sourceDepartmentIdsValue('PSY'), leaderRole.rows[0].id, sourceDepartmentIdsValue('ENG')],
    );
    const caCstdMemberships = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM department_access_group_members WHERE group_code = 'CA_CSTD_LEADERSHIP'`,
    );
    caCstdMembershipCount = caCstdMemberships.rows[0].count;

    const firstOldVolunteer = volunteerIds.get('PSY')!;
    participantVolunteerId = firstOldVolunteer;
    const event = await db.query<{ id: string }>(
      `INSERT INTO events (title, description, category_id, department_id, event_date, location, status)
       VALUES ('Prior Humanities event', 'Historical fixture', $1, $2, '2026-10-01T09:00:00Z', 'Campus', 'COMPLETED') RETURNING id`,
      [category.rows[0].id, sourceDepartmentIdsValue('PSY')],
    );
    eventId = event.rows[0].id;
    for (const code of ['PSY', 'ENG']) {
      await db.query('INSERT INTO event_departments (event_id, department_id) VALUES ($1, $2)', [eventId, sourceDepartmentIdsValue(code)]);
    }
    await db.query(
      `INSERT INTO event_participants (event_id, volunteer_id, registration_status)
       VALUES ($1, $2, 'REGISTERED')`, [eventId, firstOldVolunteer],
    );
    const attendance = await db.query<{ id: string }>(
      `INSERT INTO attendance_records (event_id, volunteer_id, batch_semester_id, method, marked_by)
       VALUES ($1, $2, $3, 'MANUAL', $4) RETURNING id`,
      [eventId, firstOldVolunteer, batchSemesterId, leaderUserId],
    );
    attendanceId = attendance.rows[0].id;
    await db.query(
      `INSERT INTO attendance_audit_logs (attendance_record_id, event_id, volunteer_id, action, new_status, reason, performed_by)
       VALUES ($1, $2, $3, 'MARKED_MANUAL', 'PRESENT', 'Test history', $4)`,
      [attendanceId, eventId, firstOldVolunteer, leaderUserId],
    );
    await db.query(
      `INSERT INTO volunteer_activities (volunteer_id, event_id, batch_semester_id, attendance_id, status, credits_earned)
       VALUES ($1, $2, $3, $4, 'APPROVED', 1)`,
      [firstOldVolunteer, eventId, batchSemesterId, attendanceId],
    );
    await db.query(
      `INSERT INTO eligibility_records (volunteer_id, batch_semester_id, status, activities_completed)
       VALUES ($1, $2, 'ELIGIBLE', 1)`, [firstOldVolunteer, batchSemesterId],
    );
    const file = await db.query<{ id: string }>(
      `INSERT INTO uploaded_files (original_name, stored_name, mime_type, size_bytes, storage_path, entity_type, entity_id, uploaded_by)
       VALUES ('prior-certificate.pdf', 'humanities-cert-fixture.pdf', 'application/pdf', 20,
               '/tmp/test-certificate.pdf', 'CERTIFICATE', $1, $2) RETURNING id`,
      [firstOldVolunteer, leaderUserId],
    );
    fileId = file.rows[0].id;
    const certificate = await db.query<{ id: string }>(
      `INSERT INTO certificates (volunteer_id, batch_semester_id, title, file_id, file_url, verification_status)
       VALUES ($1, $2, 'Historical certificate', $3, '/files/humanities-cert-fixture.pdf', 'VERIFIED') RETURNING id`,
      [firstOldVolunteer, batchSemesterId, fileId],
    );
    certificateId = certificate.rows[0].id;
    await db.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata_json)
       VALUES ($1, 'HUMANITIES_MIGRATION_TEST', 'volunteer', $2, '{"preserved":true}')`,
      [leaderUserId, firstOldVolunteer],
    );

    const announcement = await db.query<{ id: string }>(
      `INSERT INTO announcements (title, content, scope) VALUES ('Prior department announcement', 'Fixture', 'DEPARTMENT') RETURNING id`,
    );
    announcementId = announcement.rows[0].id;
    for (const code of ['PSY', 'ENG']) {
      await db.query(
        `INSERT INTO announcement_targets (announcement_id, department_id) VALUES ($1, $2)`,
        [announcementId, sourceDepartmentIdsValue(code)],
      );
    }
    for (const code of sourceCodes) {
      await db.query(
        `INSERT INTO department_convenors (department_id, user_id, name, designation, email, phone, sort_order)
         VALUES ($1, NULL, $2, 'Student Support', $3, '555-0144', 1)`,
        [sourceDepartmentIdsValue(code), `${code} Contact`, `${code.toLowerCase()}-contact@example.test`],
      );
    }
    const duplicateLinkedCard = await db.query<{ id: string }>(
      `INSERT INTO department_convenors (department_id, user_id, name, designation, email, phone, sort_order)
       VALUES ($1, $2, 'Linked PSY Leader', 'Department Admin', 'leader@example.test', '555-0188', 2) RETURNING id`,
      [sourceDepartmentIdsValue('PSY'), leaderUserId],
    );
    await db.query(
      `INSERT INTO department_convenors (department_id, user_id, name, designation, email, phone, sort_order)
       VALUES ($1, $2, 'Linked ENG Leader', 'Department Admin', 'leader@example.test', '555-0189', 2)`,
      [sourceDepartmentIdsValue('ENG'), leaderUserId],
    );

    // Store the migration input and initial CA/CSTD shared-access count for assertions.
    const baselines = await db.query<{ table_name: string; row_count: number }>(
      `SELECT 'volunteer_applications' AS table_name, COUNT(*)::int AS row_count FROM volunteer_applications WHERE volunteer_id = $1
       UNION ALL SELECT 'academic_enrollments', COUNT(*)::int FROM academic_enrollments WHERE volunteer_id = $1
       UNION ALL SELECT 'event_participants', COUNT(*)::int FROM event_participants WHERE volunteer_id = $1
       UNION ALL SELECT 'attendance_records', COUNT(*)::int FROM attendance_records WHERE volunteer_id = $1
       UNION ALL SELECT 'attendance_audit_logs', COUNT(*)::int FROM attendance_audit_logs WHERE volunteer_id = $1
       UNION ALL SELECT 'volunteer_activities', COUNT(*)::int FROM volunteer_activities WHERE volunteer_id = $1
       UNION ALL SELECT 'eligibility_records', COUNT(*)::int FROM eligibility_records WHERE volunteer_id = $1
       UNION ALL SELECT 'certificates', COUNT(*)::int FROM certificates WHERE volunteer_id = $1
       UNION ALL SELECT 'audit_logs', COUNT(*)::int FROM audit_logs WHERE entity_id = $1::text`,
      [firstOldVolunteer],
    );
    expect(baselines.rows.every((row) => row.row_count === 1)).toBe(true);
    expect(caCstdMemberships.rows[0].count).toBeGreaterThan(0);
    expect(duplicateLinkedCard.rows[0]).toBeDefined();
  });

  afterAll(async () => {
    if (db) await db.close();
    if (preMigrationDir) await rm(preMigrationDir, { recursive: true, force: true });
  });

  it('moves all five departments, preserves history, gates notices, and persists acknowledgement', async () => {
    await expect(runMigrations(db)).rejects.toThrow(/Duplicate linked department convenor cards/);
    expect((await db.query(`SELECT filename FROM schema_migrations WHERE filename = $1`, [restructureMigration])).rows).toHaveLength(0);
    expect((await db.query(`SELECT id FROM departments WHERE code = 'HUM'`)).rows).toHaveLength(0);
    expect((await db.query(`SELECT to_regclass('volunteer_department_migration_notices') AS name`)).rows[0].name).toBeNull();
    expect((await db.query('SELECT department_id FROM volunteers WHERE id = $1', [volunteerIds.get('PSY')])).rows[0].department_id).toBe(sourceDepartmentIdsValue('PSY'));

    // The disposable duplicate is deliberately reconciled between attempts; no
    // migration data or production record is changed by this test fixture.
    await db.query(
      `DELETE FROM department_convenors WHERE department_id = $1 AND user_id = $2`,
      [sourceDepartmentIdsValue('ENG'), leaderUserId],
    );
    await expect(runMigrations(db)).resolves.toEqual([restructureMigration]);
    await expect(runMigrations(db)).resolves.toEqual([]);

    const humanities = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM departments WHERE code = 'HUM' AND name = 'Humanities'`,
    );
    expect(humanities.rows).toHaveLength(1);
    const humanitiesId = humanities.rows[0].id;
    expect(humanities.rows[0].status).toBe('ACTIVE');

    for (const code of sourceCodes) {
      const volunteer = await db.query<{ id: string; registration_number: string; department_id: string }>(
        `SELECT id, registration_number, department_id FROM volunteers WHERE id = $1`, [volunteerIds.get(code)],
      );
      expect(volunteer.rows).toEqual([{
        id: volunteerIds.get(code), registration_number: `HUM-${code}-2026`, department_id: humanitiesId,
      }]);
      const application = await db.query<{ department_id: string }>(
        `SELECT department_id FROM volunteer_applications WHERE volunteer_id = $1`, [volunteerIds.get(code)],
      );
      expect(application.rows[0].department_id).toBe(humanitiesId);
      const notice = await db.query<{ previous_department_code: string; previous_department_name: string }>(
        `SELECT previous_department_code, previous_department_name
         FROM volunteer_department_migration_notices WHERE volunteer_id = $1`, [volunteerIds.get(code)],
      );
      expect(notice.rows).toEqual([expect.objectContaining({
        previous_department_code: code,
        previous_department_name: sourceDepartmentNames.get(code),
      })]);
    }

    const sourceStatus = await db.query<{ code: string; status: string }>(
      `SELECT code, status FROM departments WHERE code = ANY($1::text[]) ORDER BY code`, [sourceCodes],
    );
    expect(sourceStatus.rows).toHaveLength(5);
    expect(sourceStatus.rows.every((department) => department.status === 'INACTIVE')).toBe(true);

    const leaderAssignments = await db.query<{ count: number; active_count: number }>(
      `SELECT COUNT(*)::int AS count, COUNT(*) FILTER (WHERE is_active)::int AS active_count
       FROM department_assignments WHERE user_id = $1 AND department_id = $2 AND role_id = $3`,
      [leaderUserId, humanitiesId, leaderRoleId],
    );
    expect(leaderAssignments.rows[0]).toEqual({ count: 1, active_count: 1 });
    expect((await db.query(
      `SELECT COUNT(*)::int AS count FROM department_assignments WHERE user_id = $1 AND department_id = ANY($2::uuid[]) AND is_active = FALSE`,
      [leaderUserId, sourceCodes.map((code) => sourceDepartmentIdsValue(code))],
    )).rows[0].count).toBe(5);
    expect((await db.query(
      `SELECT COUNT(*)::int AS count FROM department_access_group_members
       WHERE group_code = 'HUM_TEST_SHARED_LEADERSHIP' AND department_id = $1 AND role_id = $2`,
      [humanitiesId, leaderRoleId],
    )).rows[0].count).toBe(1);
    expect((await db.query(
      `SELECT COUNT(*)::int AS count FROM department_access_group_members
       WHERE group_code = 'HUM_TEST_SHARED_LEADERSHIP' AND department_id = ANY($1::uuid[])`,
      [sourceCodes.map((code) => sourceDepartmentIdsValue(code))],
    )).rows[0].count).toBe(2);

    const eventDepartmentRows = await db.query<{ old_count: number; humanities_count: number }>(
      `SELECT COUNT(*) FILTER (WHERE department_id <> $2)::int AS old_count,
              COUNT(*) FILTER (WHERE department_id = $2)::int AS humanities_count
       FROM event_departments WHERE event_id = $1`, [eventId, humanitiesId],
    );
    expect(eventDepartmentRows.rows[0]).toEqual({ old_count: 2, humanities_count: 1 });
    expect((await db.query('SELECT department_id FROM events WHERE id = $1', [eventId])).rows[0].department_id).toBe(humanitiesId);
    const targetRows = await db.query<{ old_count: number; humanities_count: number }>(
      `SELECT COUNT(*) FILTER (WHERE department_id <> $2)::int AS old_count,
              COUNT(*) FILTER (WHERE department_id = $2)::int AS humanities_count
       FROM announcement_targets WHERE announcement_id = $1`, [announcementId, humanitiesId],
    );
    expect(targetRows.rows[0]).toEqual({ old_count: 2, humanities_count: 1 });

    const linkedCard = await db.query<{ department_id: string; name: string; phone: string | null }>(
      `SELECT department_id, name, phone FROM department_convenors WHERE user_id = $1`, [leaderUserId],
    );
    expect(linkedCard.rows).toEqual([{ department_id: humanitiesId, name: 'Linked PSY Leader', phone: '555-0188' }]);
    const caCstdAccess = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM department_access_group_members WHERE group_code = 'CA_CSTD_LEADERSHIP'`,
    );
    expect(caCstdAccess.rows[0].count).toBe(caCstdMembershipCount);

    expect((await db.query('SELECT id, file_id, file_url FROM certificates WHERE id = $1', [certificateId])).rows).toEqual([
      { id: certificateId, file_id: fileId, file_url: '/files/humanities-cert-fixture.pdf' },
    ]);
    expect((await db.query('SELECT id, storage_path, stored_name FROM uploaded_files WHERE id = $1', [fileId])).rows).toEqual([
      { id: fileId, storage_path: '/tmp/test-certificate.pdf', stored_name: 'humanities-cert-fixture.pdf' },
    ]);
    expect((await db.query('SELECT id FROM attendance_records WHERE id = $1', [attendanceId])).rows).toHaveLength(1);
    expect((await db.query('SELECT id FROM event_participants WHERE event_id = $1 AND volunteer_id = $2', [eventId, participantVolunteerId])).rows).toHaveLength(1);
    expect((await db.query('SELECT COUNT(*)::int AS count FROM volunteer_activities WHERE volunteer_id = $1', [participantVolunteerId])).rows[0].count).toBe(1);
    expect((await db.query('SELECT COUNT(*)::int AS count FROM eligibility_records WHERE volunteer_id = $1', [participantVolunteerId])).rows[0].count).toBe(1);
    expect((await db.query('SELECT COUNT(*)::int AS count FROM attendance_audit_logs WHERE volunteer_id = $1', [participantVolunteerId])).rows[0].count).toBe(1);
    expect((await db.query('SELECT COUNT(*)::int AS count FROM audit_logs WHERE entity_id = $1::text', [participantVolunteerId])).rows[0].count).toBe(1);
    const retainedCards = await db.query<{ name: string; email: string; phone: string; department_id: string }>(
      `SELECT name, email, phone, department_id FROM department_convenors
       WHERE name = ANY($1::text[]) ORDER BY name`,
      [sourceCodes.map((code) => `${code} Contact`)],
    );
    expect(retainedCards.rows).toHaveLength(sourceCodes.length);
    expect(retainedCards.rows.every((card) => card.department_id === humanitiesId && card.phone === '555-0144')).toBe(true);

    const registrationApp = createApp(db, { disableRateLimit: true });
    const registrationOptions = await request(registrationApp).get('/api/v1/auth/registration-options');
    expect(registrationOptions.status).toBe(200);
    const activeCodes = registrationOptions.body.data.departments.map((department: { code: string }) => department.code);
    expect(activeCodes).toContain('HUM');
    for (const code of sourceCodes) expect(activeCodes).not.toContain(code);
    const humanitiesOption = registrationOptions.body.data.departments.find((department: { code: string }) => department.code === 'HUM');
    expect(humanitiesOption).toMatchObject({ id: humanitiesId, code: 'HUM', name: 'Humanities' });
    const testBatch = await db.query<{ batch_id: string }>(
      'SELECT batch_id FROM batch_semesters WHERE id = $1', [batchSemesterId],
    );
    const humanitiesRegistration = await request(registrationApp).post('/api/v1/auth/register').send({
      fullName: 'Disposable Humanities Registration',
      dateOfBirth: '2005-03-03',
      registrationNumber: 'HUM-NEW-REG-2026',
      departmentId: humanitiesOption.id,
      course: 'BA Humanities',
      batchId: testBatch.rows[0].batch_id,
      email: 'humanities.registration@kristujayanti.com',
      mobileNumber: '9000000123',
      password: 'Humanities@2026',
      confirmPassword: 'Humanities@2026',
      termsAccepted: true,
    });
    expect(humanitiesRegistration.status).toBe(201);
    const testSuperAdmin = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ('humanities.registration.admin@example.test', 'test-hash', 'Humanities Registration Test Admin',
               (SELECT id FROM roles WHERE code = 'SUPER_ADMIN')) RETURNING id`,
    );
    const approval = await request(registrationApp).post(`/api/v1/volunteers/registrations/${humanitiesRegistration.body.data.applicationId}/decision`)
      .set('Authorization', `Bearer ${signAccessToken(testSuperAdmin.rows[0].id, 1)}`)
      .send({ action: 'approve', emailOwnershipVerified: true });
    expect(approval.status).toBe(200);
    const createdVolunteer = await db.query<{ department_id: string }>(
      `SELECT v.department_id
       FROM volunteer_applications a JOIN volunteers v ON v.id = a.volunteer_id
       WHERE a.id = $1`,
      [humanitiesRegistration.body.data.applicationId],
    );
    expect(createdVolunteer.rows).toEqual([{ department_id: humanitiesId }]);
    for (const code of ['CA', 'CSTD']) {
      expect((await db.query('SELECT department_id FROM volunteers WHERE id = $1', [volunteerIds.get(code)])).rows[0].department_id)
        .toBe(sourceDepartmentIdsValue(code));
    }

    app = createApp(db, { disableRateLimit: true });
    const humanitiesLeaderToken = signAccessToken(humanitiesLeaderUserId, 1);
    const humanitiesVolunteerList = await request(app).get(`/api/v1/volunteers?departmentId=${humanitiesId}`)
      .set('Authorization', `Bearer ${humanitiesLeaderToken}`);
    expect(humanitiesVolunteerList.status).toBe(200);
    expect(humanitiesVolunteerList.body.data.map((volunteer: { registration_number: string }) => volunteer.registration_number).sort())
      .toEqual([...sourceCodes.map((code) => `HUM-${code}-2026`), 'HUM-NEW-REG-2026'].sort());

    // The leader's real attendance permission is an authorized management action
    // on a migrated volunteer, and the API checks both event and volunteer scope.
    await db.query(
      `INSERT INTO event_participants (event_id, volunteer_id, batch_semester_id, registration_status)
       VALUES ($1, $2, $3, 'REGISTERED')`,
      [eventId, volunteerIds.get('ENG'), batchSemesterId],
    );
    const managedAttendance = await request(app).post('/api/v1/attendance/manual')
      .set('Authorization', `Bearer ${humanitiesLeaderToken}`)
      .send({ eventId, volunteerId: volunteerIds.get('ENG'), status: 'PRESENT', notes: 'Humanities scope regression fixture' });
    expect(managedAttendance.status).toBe(201);

    const commerceLeaderToken = signAccessToken(commerceLeaderUserId, 1);
    const deniedHumanitiesList = await request(app).get(`/api/v1/volunteers?departmentId=${humanitiesId}`)
      .set('Authorization', `Bearer ${commerceLeaderToken}`);
    expect(deniedHumanitiesList.status).toBe(403);
    expect(deniedHumanitiesList.body.error.code).toBe('DEPARTMENT_ISOLATION_VIOLATION');
    const deniedHumanitiesEdit = await request(app).patch(`/api/v1/volunteers/${volunteerIds.get('PSY')}`)
      .set('Authorization', `Bearer ${commerceLeaderToken}`)
      .send({ course: 'BA History' });
    expect(deniedHumanitiesEdit.status).toBe(403);
    expect(deniedHumanitiesEdit.body.error.code).toBe('FORBIDDEN');
    const deniedHumanitiesAttendance = await request(app).post('/api/v1/attendance/manual')
      .set('Authorization', `Bearer ${commerceLeaderToken}`)
      .send({ eventId, volunteerId: volunteerIds.get('MEDIA'), status: 'PRESENT', notes: 'Out-of-scope regression fixture' });
    expect(deniedHumanitiesAttendance.status).toBe(403);
    expect(deniedHumanitiesAttendance.body.error.code).toBe('DEPARTMENT_ISOLATION_VIOLATION');

    for (const code of sourceCodes) {
      const userId = userIds.get(code)!;
      const token = signAccessToken(userId, 1);
      const response = await request(app).get('/api/v1/auth/department-restructure-notice')
        .set('Authorization', `Bearer ${token}`);
      expect(response.status).toBe(200);
      expect(response.body.data.notice).toMatchObject({
        previous_department_code: code,
        new_department_name: 'Humanities',
      });
    }
    const leaderMe = await request(app).get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${humanitiesLeaderToken}`);
    expect(leaderMe.status).toBe(200);
    expect(leaderMe.body.data.user.departmentIds).toContain(humanitiesId);
    expect(leaderMe.body.data.user.departmentIds).not.toContain(sourceDepartmentIdsValue('PSY'));
    for (const code of ['CA', 'CSTD', 'COMM']) {
      const response = await request(app).get('/api/v1/auth/department-restructure-notice')
        .set('Authorization', `Bearer ${signAccessToken(userIds.get(code)!, 1)}`);
      expect(response.status).toBe(200);
      expect(response.body.data.notice).toBeNull();
    }

    const newUser = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ('humanities.new@example.test', 'test-hash', 'New Humanities Student',
               (SELECT id FROM roles WHERE code = 'VOLUNTEER')) RETURNING id`,
    );
    await db.query(
      `INSERT INTO volunteers (user_id, full_name, registration_number, department_id, course, batch_id,
         current_semester_id, email, mobile_number, qr_token)
       VALUES ($1, 'New Humanities Student', 'HUM-NEW-2026', $2, 'BA',
         (SELECT id FROM academic_batches WHERE batch_code = 'HUM-TEST-2026'),
         (SELECT id FROM semesters WHERE semester_number = 1), 'humanities.new@example.test', '9000000099', 'hum-new-qr')`,
      [newUser.rows[0].id, humanitiesId],
    );
    const newNotice = await request(app).get('/api/v1/auth/department-restructure-notice')
      .set('Authorization', `Bearer ${signAccessToken(newUser.rows[0].id, 1)}`);
    expect(newNotice.status).toBe(200);
    expect(newNotice.body.data.notice).toBeNull();

    const psyToken = signAccessToken(userIds.get('PSY')!, 1);
    const ack = await request(app).post('/api/v1/auth/department-restructure-notice/acknowledge')
      .set('Authorization', `Bearer ${psyToken}`).send({});
    expect(ack.status).toBe(200);
    expect(ack.body.data.acknowledged).toBe(true);
    const afterReLogin = await request(app).get('/api/v1/auth/department-restructure-notice')
      .set('Authorization', `Bearer ${signAccessToken(userIds.get('PSY')!, 1)}`);
    expect(afterReLogin.body.data.notice).toBeNull();
    const unacknowledgedAgain = await request(app).get('/api/v1/auth/department-restructure-notice')
      .set('Authorization', `Bearer ${signAccessToken(userIds.get('ENG')!, 1)}`);
    expect(unacknowledgedAgain.body.data.notice).toMatchObject({ previous_department_code: 'ENG' });
  });

  function sourceDepartmentIdsValue(code: string): string {
    const id = sourceDepartmentIds.get(code);
    if (!id) throw new Error(`Missing fixture department ${code}`);
    return id;
  }
});
