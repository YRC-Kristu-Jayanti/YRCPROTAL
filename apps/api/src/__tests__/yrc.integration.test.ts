import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import serverless from 'serverless-http';
import request from 'supertest';
import type { QueryResultRow } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { DbClient, DbPool } from '../db/client.js';
import { getMigrationsDir, runMigrations, runWorkflowReleaseMigrations } from '../db/migrate.js';
import { seedInstitution } from '../db/seed.js';
import { signAccessToken, signRefreshToken } from '../utils/crypto.js';
import { LocalFilesystemStorageService, sha256Hex, type StorageService } from '../services/storage.service.js';
import { createTestPglitePool } from './pglite-adapter.js';

interface TestResponse {
  status: number;
  body: any;
  text: string;
  headers: Record<string, unknown>;
}

function createInProcessClient(app: ReturnType<typeof createApp>) {
  const handler = serverless(app);

  async function send(
    method: string,
    urlPath: string,
    options: { token?: string; body?: unknown; headers?: Record<string, string>; remoteAddress?: string } = {},
  ): Promise<TestResponse> {
    const [rawPath, queryString] = urlPath.split('?');
    const queryStringParameters: Record<string, string> = {};
    if (queryString) {
      for (const [k, v] of new URLSearchParams(queryString).entries()) {
        queryStringParameters[k] = v;
      }
    }

    const headers: Record<string, string> = {
      host: 'localhost',
      ...options.headers,
    };
    if (options.token) {
      headers.authorization = `Bearer ${options.token}`;
    }
    let bodyStr: string | undefined;
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      bodyStr = JSON.stringify(options.body);
    }

    const res = (await handler(
      {
        httpMethod: method,
        path: rawPath,
        queryStringParameters,
        headers,
        body: bodyStr,
        isBase64Encoded: false,
        requestContext: { identity: { sourceIp: options.remoteAddress ?? '192.0.2.10' } },
      },
      {},
    )) as { statusCode: number; headers?: Record<string, unknown>; body?: string };

    const text = res.body ?? '';
    let parsed: any = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }

    return {
      status: res.statusCode,
      body: parsed,
      text,
      headers: res.headers ?? {},
    };
  }

  return {
    get: (path: string, token?: string) => send('GET', path, { token }),
    post: async (path: string, body?: unknown, token?: string, headers?: Record<string, string>) => {
      const response = await send('POST', path, { body, token, headers });
      return response;
    },
    patch: (path: string, body?: unknown, token?: string) => send('PATCH', path, { body, token }),
    delete: (path: string, token?: string, operationId?: string) => send('DELETE', path, {
      token,
      headers: operationId ? { 'Idempotency-Key': operationId } : undefined,
    }),
    deleteWithoutBody: (path: string, token?: string) => send('DELETE', path, { token }),
    deleteWithBody: (path: string, body: unknown, token?: string) => send('DELETE', path, { token, body }),
  };
}

async function publishRequirement(
  client: ReturnType<typeof createInProcessClient>,
  token: string,
  input: { batchSemesterId: string; minApprovedActivities: number },
) {
  const draft = await client.post('/api/v1/eligibility/requirements/drafts', input, token);
  if (draft.status !== 201) return draft;
  return client.post(`/api/v1/eligibility/requirements/versions/${draft.body.data.versionId}/publish`, {}, token);
}

describe('YRC SYS 2.0 — Kristu Jayanti University (KJU) End-to-End Backend Suite', () => {
  let db: DbPool;
  let client: ReturnType<typeof createInProcessClient>;

  let superAdminToken = '';
  let csDeptId = '';
  let commDeptId = '';
  let csAdminToken = '';
  let commAdminToken = '';
  let sharedLeaderToken = '';
  let batch2026Id = '';
  let batch2027Id = '';
  let sem1Id = '';
  let sem3Id = '';
  let vol2026Token = '';
  let vol2027Token = '';
  let vol2026Id = '';
  let vol2026Qr = '';
  let vol2027Id = '';
  let vol2027Qr = '';
  let sharedEventId = '';
  let secondEventId = '';
  let attendanceIdToRevoke = '';
  let deletionStorageDir: string | undefined;
  let deletionStorageService: LocalFilesystemStorageService;

  beforeAll(async () => {
    db = await createTestPglitePool();
    await seedInstitution(db);
    deletionStorageDir = await mkdtemp(path.join(tmpdir(), 'yrc-account-deletion-storage-'));
    deletionStorageService = new LocalFilesystemStorageService(deletionStorageDir);
    const app = createApp(db, { disableRateLimit: true, storageService: deletionStorageService });
    client = createInProcessClient(app);
  });

  afterAll(async () => {
    await db.close();
    if (deletionStorageDir) await rm(deletionStorageDir, { recursive: true, force: true });
  });

  it('1. Health check confirms Kristu Jayanti University (KJU), Bengaluru identity', async () => {
    const res = await client.get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.body.data.institution).toBe('Kristu Jayanti University (KJU), Bengaluru');
    expect(res.body.data.system).toBe('YRC SYS 2.0');
    expect(res.body.data.databaseSchema).toBe('025_detach_legacy_institutional_references.sql');
  });

  it('1a. Workflow migration runner verifies complete 020–025 schema (including 022 and both 023s) and rejects unknown 022 entries', async () => {
    await expect(runWorkflowReleaseMigrations(db)).resolves.toEqual([]);
    await db.query(`INSERT INTO schema_migrations (filename) VALUES ('022_unexpected_restructure.sql')`);
    try {
      await expect(runWorkflowReleaseMigrations(db)).rejects.toThrow(/Unexpected migration 022/);
    } finally {
      await db.query(`DELETE FROM schema_migrations WHERE filename = '022_unexpected_restructure.sql'`);
    }
  });

  it('1b. Health check blocks deployment while durable file metadata or maintenance migration is missing', async () => {
    await db.query(`DELETE FROM schema_migrations WHERE filename = '020_durable_file_storage.sql'`);
    try {
      const response = await client.get('/api/v1/health');
      expect(response.status).toBe(503);
      expect(response.body.error.code).toBe('DATABASE_MIGRATIONS_PENDING');
    } finally {
      await db.query(`INSERT INTO schema_migrations (filename) VALUES ('020_durable_file_storage.sql') ON CONFLICT DO NOTHING`);
    }
  });

  it('1a. Same-origin cookie requests pass CSRF checks even when the origin is not configured explicitly', async () => {
    const body = { registrationNumber: 'NO-SUCH-APPLICATION', email: 'nobody@example.com' };
    const sameOrigin = await client.post('/api/v1/auth/registration-status', body, undefined, {
      origin: 'https://yrc-kju.netlify.app',
      host: 'yrc-kju.netlify.app',
      cookie: 'yrc_refresh_token=test-token',
    });
    expect(sameOrigin.status).toBe(404);
    expect(sameOrigin.body.error.code).toBe('APPLICATION_NOT_FOUND');

    const untrustedOrigin = await client.post('/api/v1/auth/registration-status', body, undefined, {
      origin: 'https://untrusted.example',
      host: 'yrc-kju.netlify.app',
      cookie: 'yrc_refresh_token=test-token',
    });
    expect(untrustedOrigin.status).toBe(403);
    expect(untrustedOrigin.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');
  });

  it('1b. Netlify client IP header keeps authentication rate limiting enabled and keyed per client', async () => {
    const limitedClient = createInProcessClient(createApp(db));
    let last: TestResponse | undefined;
    for (let attempt = 0; attempt < 41; attempt += 1) {
      last = await limitedClient.post('/api/v1/auth/login', {}, undefined, {
        'x-nf-client-connection-ip': '203.0.113.41',
        'x-forwarded-for': `198.51.100.${attempt + 1}`,
      });
    }
    expect(last?.status).toBe(429);
    expect(last?.body.error.code).toBe('RATE_LIMITED');
    const separateClient = await limitedClient.post('/api/v1/auth/login', {}, undefined, {
      'x-nf-client-connection-ip': '203.0.113.42',
      'x-forwarded-for': '198.51.100.200',
    });
    expect(separateClient.status).toBe(400);

    const noNetlifyHeaderClient = createInProcessClient(createApp(db));
    let noHeaderLast: TestResponse | undefined;
    for (let attempt = 0; attempt < 41; attempt += 1) {
      noHeaderLast = await noNetlifyHeaderClient.post('/api/v1/auth/login', {}, undefined, {
        'x-forwarded-for': `198.51.100.${attempt + 1}`,
      });
    }
    expect(noHeaderLast?.status).toBe(429);
    expect(noHeaderLast?.body.error.code).toBe('RATE_LIMITED');

    const invalidNetlifyHeaderClient = createInProcessClient(createApp(db));
    let invalidHeaderLast: TestResponse | undefined;
    for (let attempt = 0; attempt < 41; attempt += 1) {
      invalidHeaderLast = await invalidNetlifyHeaderClient.post('/api/v1/auth/login', {}, undefined, {
        'x-nf-client-connection-ip': 'malformed-ip',
        'x-forwarded-for': `203.0.113.${attempt + 1}`,
      });
    }
    expect(invalidHeaderLast?.status).toBe(429);
    expect(invalidHeaderLast?.body.error.code).toBe('RATE_LIMITED');
  });

  it('2. Super Admin login & permanent institutional lock verification', async () => {
    const loginRes = await client.post('/api/v1/auth/login', {
      email: 'admin.test@example.invalid',
      password: 'test-only-password-123',
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.data.user.role).toBe('SUPER_ADMIN');
    superAdminToken = loginRes.body.data.accessToken;

    const sessionRes = await client.get('/api/v1/auth/me', superAdminToken);
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body.data.user.email).toBe('admin.test@example.invalid');

    const lockRes = await client.patch(
      '/api/v1/settings/institution_name',
      { value: 'Other University' },
      superAdminToken,
    );
    expect(lockRes.status).toBe(403);
    expect(lockRes.body.error.code).toBe('INSTITUTION_LOCKED');
  });

  it('2a. Department migration merges a pre-existing CSTD department into starter CS references', async () => {
    const legacyDb = await createTestPglitePool();
    const legacyMigrationDir = await mkdtemp(path.join(tmpdir(), 'yrc-legacy-department-migration-'));
    try {
      const migrationsDir = getMigrationsDir();
      for (const filename of (await readdir(migrationsDir)).filter((file) => /^00[12]_.*\.sql$/.test(file))) {
        await copyFile(path.join(migrationsDir, filename), path.join(legacyMigrationDir, filename));
      }
      await runMigrations(legacyDb, legacyMigrationDir);
      const starter = await legacyDb.query<{ id: string }>(
        `INSERT INTO departments (code, name) VALUES ('CSTD', 'Starter CS'), ('SSL', 'Starter Humanities') RETURNING id`,
      );
      const starterId = starter.rows[0].id;
      const starterHumId = starter.rows[1].id;
      await legacyDb.query(`UPDATE departments SET code = 'CS' WHERE id = $1`, [starterId]);
      const custom = await legacyDb.query<{ id: string }>(
        `INSERT INTO departments (code, name) VALUES ('CSTD', 'Custom Computational Studies') RETURNING id`,
      );
      await legacyDb.query(`UPDATE departments SET code = 'HUM' WHERE id = $1`, [starterHumId]);
      const customSsl = await legacyDb.query<{ id: string }>(
        `INSERT INTO departments (code, name) VALUES ('SSL', 'Custom Social Sciences') RETURNING id`,
      );
      const user = await legacyDb.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, full_name, role_id)
         VALUES ('legacy.department.admin@example.invalid', 'test-hash', 'Legacy Department Admin',
                 (SELECT id FROM roles WHERE code = 'DEPARTMENT_ADMIN')) RETURNING id`,
      );
      const role = await legacyDb.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'DEPARTMENT_ADMIN'`);
      await legacyDb.query(
        `INSERT INTO department_assignments (user_id, department_id, role_id, is_active)
         VALUES ($1, $2, $3, FALSE), ($1, $4, $3, TRUE)`,
        [user.rows[0].id, custom.rows[0].id, role.rows[0].id, customSsl.rows[0].id],
      );
      const migration = await readFile(path.join(migrationsDir, '003_seed_university_departments.sql'), 'utf8');
      await legacyDb.query(migration);
      const merged = await legacyDb.query<{ department_id: string; is_active: boolean }>(
        `SELECT department_id, is_active FROM department_assignments WHERE user_id = $1 AND role_id = $2`,
        [user.rows[0].id, role.rows[0].id],
      );
      const canonical = await legacyDb.query<{ id: string; name: string }>(
        `SELECT id, name FROM departments WHERE code = 'CSTD'`,
      );
      expect(merged.rows.map((row) => row.department_id)).toContain(starterId);
      expect(canonical.rows[0]).toMatchObject({ id: starterId, name: 'Department of Computational Studies' });
      const canonicalSsl = await legacyDb.query<{ id: string; name: string }>(
        `SELECT id, name FROM departments WHERE code = 'SSL'`,
      );
      expect(merged.rows.map((row) => row.department_id)).toContain(starterHumId);
      expect(canonicalSsl.rows[0]).toMatchObject({ id: starterHumId, name: 'Department of Social Sciences and Languages' });
      expect(merged.rows.find((row) => row.department_id === starterHumId)?.is_active).toBe(true);
    } finally {
      await legacyDb.close();
      await rm(legacyMigrationDir, { recursive: true, force: true });
    }
  });

  it('3. Department setup & Department Admin assignment with RBAC boundaries', async () => {
    const deptRes = await client.get('/api/v1/departments', superAdminToken);
    expect(deptRes.status).toBe(200);
    const cs = deptRes.body.data.find((d: { code: string }) => d.code === 'CSTD');
    const ca = deptRes.body.data.find((d: { code: string }) => d.code === 'CA');
    const comm = deptRes.body.data.find((d: { code: string }) => d.code === 'COMM');
    expect(cs).toBeDefined();
    expect(ca).toBeDefined();
    expect(comm).toBeDefined();
    csDeptId = cs.id;
    commDeptId = comm.id;

    const assignCs = await client.post(
      `/api/v1/departments/${csDeptId}/assignments`,
      {
        email: 'cs.admin@kristujayanti.com',
        fullName: 'Prof. CS Coordinator',
        password: 'Password@123',
        roleCode: 'DEPARTMENT_ADMIN',
      },
      superAdminToken,
    );
    expect(assignCs.status).toBe(201);

    const assignComm = await client.post(
      `/api/v1/departments/${commDeptId}/assignments`,
      {
        email: 'comm.admin@kristujayanti.com',
        fullName: 'Prof. Commerce Coordinator',
        password: 'Password@123',
        roleCode: 'DEPARTMENT_ADMIN',
      },
      superAdminToken,
    );
    expect(assignComm.status).toBe(201);

    const csLogin = await client.post('/api/v1/auth/login', {
      email: 'cs.admin@kristujayanti.com',
      password: 'Password@123',
    });
    csAdminToken = csLogin.body.data.accessToken;

    const commLogin = await client.post('/api/v1/auth/login', {
      email: 'comm.admin@kristujayanti.com',
      password: 'Password@123',
    });
    commAdminToken = commLogin.body.data.accessToken;

    const assignLeader = await client.post(
      `/api/v1/departments/${ca.id}/assignments`,
      {
        email: 'ca.leader@kristujayanti.com',
        fullName: 'Computer Applications Leader',
        password: 'Password@123',
        roleCode: 'DEPARTMENT_LEADER',
      },
      superAdminToken,
    );
    expect(assignLeader.status).toBe(201);
    const leaderLogin = await client.post('/api/v1/auth/login', {
      email: 'ca.leader@kristujayanti.com',
      password: 'Password@123',
    });
    sharedLeaderToken = leaderLogin.body.data.accessToken;

    const assignSecretary = await client.post(
      `/api/v1/departments/${csDeptId}/assignments`,
      {
        email: 'cstd.secretary@kristujayanti.com',
        fullName: 'Computational Studies Joint Secretary',
        password: 'Password@123',
        roleCode: 'JOINT_SECRETARY',
      },
      superAdminToken,
    );
    expect(assignSecretary.status).toBe(201);
    const secretaryLogin = await client.post('/api/v1/auth/login', {
      email: 'cstd.secretary@kristujayanti.com',
      password: 'Password@123',
    });
    const secretaryToken = secretaryLogin.body.data.accessToken;

    for (const token of [sharedLeaderToken, secretaryToken]) {
      const session = await client.get('/api/v1/auth/me', token);
      expect(session.body.data.user.departmentIds).toContain(ca.id);
      expect(session.body.data.user.departmentIds).toContain(csDeptId);
      expect(session.body.data.user.departmentIds).not.toContain(commDeptId);
      expect((await client.get(`/api/v1/volunteers?departmentId=${ca.id}`, token)).status).toBe(200);
      expect((await client.get(`/api/v1/volunteers?departmentId=${csDeptId}`, token)).status).toBe(200);
      expect((await client.get('/api/v1/volunteers', token)).status).toBe(200);
      expect((await client.get(`/api/v1/volunteers?departmentId=${commDeptId}`, token)).status).toBe(403);
      expect((await client.get(`/api/v1/batches?departmentId=${ca.id}`, token)).status).toBe(200);
      expect((await client.get(`/api/v1/batches?departmentId=${csDeptId}`, token)).status).toBe(200);
      expect((await client.get(`/api/v1/batches?departmentId=${commDeptId}`, token)).status).toBe(403);
    }

    expect((await client.get(`/api/v1/volunteers?departmentId=${ca.id}`, csAdminToken)).status).toBe(403);
    expect((await client.get('/api/v1/reports/volunteer-directory', sharedLeaderToken)).status).toBe(200);
    expect((await client.get(`/api/v1/reports/volunteer-directory?departmentId=${ca.id}`, sharedLeaderToken)).status).toBe(200);

    const universityBatches = await client.get('/api/v1/batches', superAdminToken);
    const outOfScopeBatch = universityBatches.body.data.batches.find(
      (batch: { batch_code: string }) => batch.batch_code === '2027',
    );
    const forbiddenSemesterChange = await client.post(
      `/api/v1/batches/${outOfScopeBatch.id}/set-semester`,
      { semesterNumber: 2 },
      csAdminToken,
    );
    expect(forbiddenSemesterChange.status).toBe(403);
  });

  it('4. Volunteer self-registration & cross-department data isolation', async () => {
    const batchRes = await client.get('/api/v1/batches', superAdminToken);
    const batches = batchRes.body.data.batches;
    const semDefs = batchRes.body.data.semesterDefinitions;

    batch2026Id = batches.find((b: { batch_code: string }) => b.batch_code === '2026').id;
    batch2027Id = batches.find((b: { batch_code: string }) => b.batch_code === '2027').id;
    sem1Id = semDefs.find((s: { semester_number: number }) => s.semester_number === 1).id;
    sem3Id = semDefs.find((s: { semester_number: number }) => s.semester_number === 3).id;
    for (const batchId of [batch2026Id, batch2027Id]) {
      const policies = await db.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM credit_requirements cr
         JOIN batch_semesters bs ON bs.id = cr.batch_semester_id
         WHERE bs.batch_id = $1`,
        [batchId],
      );
      expect(Number(policies.rows[0].count)).toBe(6);
    }

    const invalidMobile = await client.post('/api/v1/auth/register', {
      fullName: 'Mobile Validation',
      dateOfBirth: '2005-01-01',
      registrationNumber: '26BCAA999',
      departmentId: csDeptId,
      course: 'BCA',
      batchId: batch2026Id,
      email: 'mobile.validation@kristujayanti.com',
      mobileNumber: '123456',
      password: 'Volunteer@123',
      confirmPassword: 'Volunteer@123',
      termsAccepted: true,
    });
    expect(invalidMobile.status).toBe(400);
    expect(invalidMobile.body.error.code).toBe('INVALID_MOBILE_NUMBER');

    const reg2026 = await client.post('/api/v1/auth/register', {
      fullName: 'Ananya Rao',
      dateOfBirth: '2005-01-01',
      registrationNumber: '26BCAA101',
      departmentId: csDeptId,
      course: 'BCA',
      batchId: batch2026Id,
      email: 'ananya.26bcaa101@kristujayanti.com',
      mobileNumber: '9876543210',
      gender: 'FEMALE',
      password: 'Volunteer@123',
      confirmPassword: 'Volunteer@123',
      termsAccepted: true,
    });
    expect(reg2026.status).toBe(201);
    const application2026Id = reg2026.body.data.applicationId;
    const pendingApplications = await client.get('/api/v1/volunteers/registrations?status=PENDING_APPROVAL', superAdminToken);
    expect(pendingApplications.body.data.find((application: { id: string }) => application.id === application2026Id)?.email)
      .toBe('ananya.26bcaa101@kristujayanti.com');
    const approval2026 = await client.post(
      `/api/v1/volunteers/registrations/${application2026Id}/decision`,
      { action: 'approve', emailOwnershipVerified: true },
      superAdminToken,
    );
    expect(approval2026.status).toBe(200);
    const login2026 = await client.post('/api/v1/auth/login', {
      email: 'ananya.26bcaa101@kristujayanti.com',
      password: 'Volunteer@123',
    });
    vol2026Token = login2026.body.data.accessToken;
    vol2026Id = login2026.body.data.user.volunteerId;

    const refreshedBatches = await client.get('/api/v1/batches', superAdminToken);
    expect(refreshedBatches.status).toBe(200);
    expect(refreshedBatches.body.data.batches.length).toBeGreaterThan(0);
    expect(refreshedBatches.body.data.semesterDefinitions).toHaveLength(6);
    const listedBatch2026 = refreshedBatches.body.data.batches.find(
      (batch: { id: string }) => batch.id === batch2026Id,
    );
    const batch2026Counts = await db.query<{ total_students: number; active_volunteers: number }>(
      `SELECT COUNT(DISTINCT v.id)::int AS total_students,
              COUNT(DISTINCT v.id) FILTER (WHERE v.account_status = 'ACTIVE')::int AS active_volunteers
       FROM volunteers v WHERE v.batch_id = $1`,
      [batch2026Id],
    );
    expect(listedBatch2026).toMatchObject(batch2026Counts.rows[0]);

    expect((await client.patch(`/api/v1/batches/${batch2026Id}`, { startYear: 2025, endYear: 2028 }, superAdminToken)).status).toBe(200);
    const editedYearRegistration = await client.post('/api/v1/auth/register', {
      fullName: 'Edited Admission Year Applicant',
      dateOfBirth: '2005-01-01',
      registrationNumber: '25BCAA102',
      departmentId: csDeptId,
      course: 'BCA',
      email: 'edited.year.25bcaa102@kristujayanti.com',
      mobileNumber: '9876543214',
      password: 'Volunteer@123',
      confirmPassword: 'Volunteer@123',
      termsAccepted: true,
    });
    expect(editedYearRegistration.status).toBe(201);
    const inferredApplication = await db.query<{ batch_id: string }>(
      `SELECT batch_id FROM volunteer_applications WHERE id = $1`,
      [editedYearRegistration.body.data.applicationId],
    );
    expect(inferredApplication.rows[0].batch_id).toBe(batch2026Id);
    expect((await client.patch(`/api/v1/batches/${batch2026Id}`, { startYear: 2026, endYear: 2029 }, superAdminToken)).status).toBe(200);

    const liveEligibility = await db.query<{
      id: string;
      volunteer_id: string;
      batch_semester_id: string;
    }>(
      `SELECT id, volunteer_id, batch_semester_id
       FROM eligibility_records
       WHERE volunteer_id = $1 AND is_snapshot = FALSE`,
      [vol2026Id],
    );
    const live = liveEligibility.rows[0];
    await db.query(
      `INSERT INTO eligibility_records (
         volunteer_id, batch_semester_id, requirement_id, status,
         activities_completed, activities_required, certificate_completed,
         certificate_required, breakdown_json, is_snapshot, snapshot_reason
       )
       SELECT volunteer_id, batch_semester_id, requirement_id, 'ELIGIBLE',
              activities_completed, activities_required, TRUE, FALSE,
              breakdown_json, TRUE, 'Migration test'
       FROM eligibility_records WHERE id = $1`,
      [live.id],
    );
    await db.query(
      `UPDATE eligibility_records
       SET status = 'ELIGIBLE', certificate_completed = TRUE, certificate_required = FALSE
       WHERE id = $1`,
      [live.id],
    );
    await db.query(`DELETE FROM schema_migrations WHERE filename = '004_remove_default_icrc_setting.sql'`);
    await runMigrations(db);
    const refreshedEligibility = await db.query<{
      is_snapshot: boolean;
      status: string;
      certificate_completed: boolean;
      certificate_required: boolean;
    }>(
      `SELECT is_snapshot, status, certificate_completed, certificate_required
       FROM eligibility_records WHERE volunteer_id = $1`,
      [vol2026Id],
    );
    const refreshedLive = refreshedEligibility.rows.find((record) => !record.is_snapshot)!;
    const preservedSnapshot = refreshedEligibility.rows.find((record) => record.is_snapshot)!;
    expect(refreshedLive).toMatchObject({
      status: 'NOT_ELIGIBLE',
      certificate_completed: false,
      certificate_required: false,
    });
    expect(preservedSnapshot).toMatchObject({
      status: 'ELIGIBLE',
      certificate_completed: true,
      certificate_required: false,
    });

    const meRes = await client.get('/api/v1/auth/me', vol2026Token);
    vol2026Qr = meRes.body.data.volunteerProfile.qr_token;
    expect(meRes.body.data.volunteerProfile.semester_number).toBe(3);

    const reg2027 = await client.post('/api/v1/auth/register', {
      fullName: 'Rohan Nair',
      dateOfBirth: '2005-02-02',
      registrationNumber: '27BCOM205',
      departmentId: commDeptId,
      course: 'B.Com',
      batchId: batch2027Id,
      email: 'rohan.27bcom205@kristujayanti.com',
      mobileNumber: '+91 (98765) 00000',
      gender: 'MALE',
      password: 'Volunteer@123',
      confirmPassword: 'Volunteer@123',
      termsAccepted: true,
    });
    expect(reg2027.status).toBe(201);
    const approval2027 = await client.post(
      `/api/v1/volunteers/registrations/${reg2027.body.data.applicationId}/decision`,
      { action: 'approve', emailOwnershipVerified: true },
      superAdminToken,
    );
    expect(approval2027.status).toBe(200);
    const login2027 = await client.post('/api/v1/auth/login', {
      email: 'rohan.27bcom205@kristujayanti.com',
      password: 'Volunteer@123',
    });
    vol2027Token = login2027.body.data.accessToken;
    vol2027Id = login2027.body.data.user.volunteerId;

    const vol2027Detail = await client.get(`/api/v1/volunteers/${vol2027Id}`, commAdminToken);
    expect(vol2027Detail.status).toBe(200);
    vol2027Qr = vol2027Detail.body.data.volunteer.qr_token;
    expect(vol2027Detail.body.data.volunteer.semester_number).toBe(1);

    // CS Dept Admin MUST NOT see or access Commerce volunteer records
    const crossList = await client.get(`/api/v1/volunteers?departmentId=${commDeptId}`, csAdminToken);
    expect(crossList.status).toBe(403);

    const crossProfile = await client.get(`/api/v1/volunteers/${vol2027Id}`, csAdminToken);
    expect(crossProfile.status).toBe(403);

    const csCsv = await client.get('/api/v1/reports/volunteer-directory?format=csv', csAdminToken);
    expect(csCsv.status).toBe(200);
    expect(csCsv.text).toContain('26BCAA101');
    expect(csCsv.text).not.toContain('27BCOM205');
  });

  it('4a. Reconsideration conflicts when another active application reused the details', async () => {
    const applicationDetails = {
      fullName: 'Reconsideration Conflict',
      dateOfBirth: '2005-04-04',
      registrationNumber: '27BTEST999',
      departmentId: csDeptId,
      course: 'BCA',
      batchId: batch2027Id,
      email: 'reconsideration.conflict@kristujayanti.com',
      mobileNumber: '+91 (90000) 11111',
      password: 'Volunteer@123',
      confirmPassword: 'Volunteer@123',
      termsAccepted: true,
    };
    const rejected = await client.post('/api/v1/auth/register', applicationDetails);
    expect(rejected.status).toBe(201);
    const rejection = await client.post(
      `/api/v1/volunteers/registrations/${rejected.body.data.applicationId}/decision`,
      { action: 'reject', reason: 'Incomplete details' },
      superAdminToken,
    );
    expect(rejection.status).toBe(200);

    const replacement = await client.post('/api/v1/auth/register', applicationDetails);
    expect(replacement.status).toBe(201);
    const reconsider = await client.post(
      `/api/v1/volunteers/registrations/${rejected.body.data.applicationId}/decision`,
      { action: 'reconsider' },
      superAdminToken,
    );
    expect(reconsider.status).toBe(409);
    expect(reconsider.body.error.code).toBe('REGISTRATION_DETAILS_IN_USE');
  });

  it('5. Same event maps to 3rd semester for 2026 Batch and 1st semester for 2027 Batch', async () => {
    const catRes = await client.get('/api/v1/events/categories', superAdminToken);
    const bloodCatId = catRes.body.data[0].id;
    const additionalBatches = [2, 4, 5, 6];
    const additionalBatchIds: string[] = [];
    for (const [index, initialSemesterNumber] of additionalBatches.entries()) {
      const year = 2041 + index;
      const created = await client.post('/api/v1/batches', {
        batchCode: String(year), name: `${year} Applicability Test Batch`, startYear: year,
        endYear: year + 2, totalSemesters: 6, initialSemesterNumber,
      }, superAdminToken);
      expect(created.status).toBe(201);
      additionalBatchIds.push(created.body.data.id);
    }

    const oddPreview = await client.get('/api/v1/events/semester-applicability?applicability=ODD', superAdminToken);
    expect(oddPreview.status).toBe(200);
    expect(oddPreview.body.data.map((b: any) => b.semester_number).sort()).toEqual([1, 3, 5]);
    const evenPreview = await client.get('/api/v1/events/semester-applicability?applicability=EVEN', superAdminToken);
    expect(evenPreview.body.data.map((b: any) => b.semester_number).sort()).toEqual([2, 4, 6]);
    const allPreview = await client.get('/api/v1/events/semester-applicability?applicability=ALL', superAdminToken);
    expect(allPreview.body.data).toHaveLength(6);

    const ev1 = await client.post(
      '/api/v1/events',
      {
        title: 'KJU Blood Donation Camp 2026',
        description: 'Annual university-wide voluntary blood donation drive at KJU Main Block.',
        categoryId: bloodCatId,
        departmentId: null,
        eventDate: new Date().toISOString(),
        location: 'KJU Chavara Square',
        status: 'PUBLISHED',
        semesterApplicability: 'ODD',
      },
      superAdminToken,
    );
    expect(ev1.status).toBe(201);
    sharedEventId = ev1.body.data.id;
    const oddMappings = await db.query<{ semester_number: number }>(
      `SELECT s.semester_number FROM event_batch_semesters ebs JOIN semesters s ON s.id = ebs.semester_id WHERE ebs.event_id = $1`,
      [sharedEventId],
    );
    expect(oddMappings.rows.map((r) => r.semester_number).sort()).toEqual([1, 3, 5]);

    const ev2 = await client.post(
      '/api/v1/events',
      {
        title: 'KJU Park Cleaning Outreach',
        description: 'Campus neighborhood sanitation and civic care campaign.',
        categoryId: catRes.body.data[1].id,
        departmentId: null,
        eventDate: new Date().toISOString(),
        location: 'Kothanur Public Park',
        status: 'PUBLISHED',
        semesterApplicability: 'EVEN',
      },
      superAdminToken,
    );
    expect(ev2.status).toBe(201);
    expect((await db.query<{ semester_number: number }>(
      `SELECT s.semester_number FROM event_batch_semesters ebs JOIN semesters s ON s.id = ebs.semester_id WHERE ebs.event_id = $1`,
      [ev2.body.data.id],
    )).rows.map((r) => r.semester_number).sort()).toEqual([2, 4, 6]);
    secondEventId = ev2.body.data.id;

    const allEvent = await client.post('/api/v1/events', {
      title: 'KJU All Semester Event', description: 'An activity applicable across all current academic cohorts.',
      categoryId: bloodCatId, departmentId: null, eventDate: new Date().toISOString(),
      location: 'KJU Campus', status: 'PUBLISHED', semesterApplicability: 'ALL',
    }, superAdminToken);
    expect(allEvent.status).toBe(201);
    expect((await db.query('SELECT id FROM event_batch_semesters WHERE event_id = $1', [allEvent.body.data.id])).rows).toHaveLength(6);
    secondEventId = allEvent.body.data.id;

    const semester3Slot = await db.query<{ id: string }>(
      `SELECT id FROM batch_semesters WHERE batch_id = $1 AND semester_id = $2`,
      [batch2026Id, sem3Id],
    );
    const semester3Requirement = await publishRequirement(client, superAdminToken, {
      batchSemesterId: semester3Slot.rows[0].id,
      minApprovedActivities: 2,
    });
    expect(semester3Requirement.status).toBe(200);

    const departmentalEvent = await client.post(
      '/api/v1/events',
      {
        title: 'Computational Studies Department Activity',
        description: 'A department-only computational studies activity.',
        categoryId: bloodCatId,
        departmentId: csDeptId,
        eventDate: new Date().toISOString(),
        location: 'KJU Computer Lab',
        status: 'PUBLISHED',
        semesterApplicability: 'ODD',
      },
      csAdminToken,
    );
    expect(departmentalEvent.status).toBe(201);
    expect((await client.get(`/api/v1/events/${departmentalEvent.body.data.id}`, sharedLeaderToken)).status).toBe(200);
    expect((await client.get(`/api/v1/events/${departmentalEvent.body.data.id}`, commAdminToken)).status).toBe(403);
    const departmentPreview = await client.get(
      `/api/v1/events/semester-applicability?applicability=ODD&departmentId=${csDeptId}`,
      csAdminToken,
    );
    const defaultDepartmentPreview = await client.get(
      '/api/v1/events/semester-applicability?applicability=ODD',
      csAdminToken,
    );
    expect(defaultDepartmentPreview.body.data.map((row: { batch_semester_id: string }) => row.batch_semester_id))
      .toEqual(departmentPreview.body.data.map((row: { batch_semester_id: string }) => row.batch_semester_id));
    expect((await client.get(
      `/api/v1/events/semester-applicability?applicability=ODD&departmentId=${commDeptId}`,
      csAdminToken,
    )).status).toBe(403);
    const departmentalMappings = await db.query<{ batch_semester_id: string }>(
      `SELECT batch_semester_id FROM event_batch_semesters WHERE event_id = $1 ORDER BY batch_semester_id`,
      [departmentalEvent.body.data.id],
    );
    expect(departmentalMappings.rows.map((row) => row.batch_semester_id).sort())
      .toEqual(departmentPreview.body.data.map((row: { batch_semester_id: string }) => row.batch_semester_id).sort());

    const draftEvent = await client.post('/api/v1/events', {
      title: 'Draft Cohort Applicability Event', description: 'Applicability is refreshed at first publication.',
      categoryId: bloodCatId, departmentId: null, eventDate: new Date().toISOString(),
      location: 'KJU Campus', status: 'DRAFT', semesterApplicability: 'ODD',
    }, superAdminToken);
    expect(draftEvent.status).toBe(201);
    await client.post(`/api/v1/batches/${additionalBatchIds[0]}/set-semester`, { semesterNumber: 1 }, superAdminToken);
    const publishedDraft = await client.patch(`/api/v1/events/${draftEvent.body.data.id}`, { status: 'PUBLISHED' }, superAdminToken);
    expect(publishedDraft.status).toBe(200);
    const publishTimeMappings = await db.query<{ batch_id: string; semester_number: number }>(
      `SELECT ebs.batch_id, s.semester_number FROM event_batch_semesters ebs JOIN semesters s ON s.id = ebs.semester_id WHERE ebs.event_id = $1`,
      [draftEvent.body.data.id],
    );
    expect(publishTimeMappings.rows.some((row) => row.batch_id === additionalBatchIds[0] && row.semester_number === 1)).toBe(true);
    const setToSemester3 = await client.post(
      `/api/v1/batches/${additionalBatchIds[0]}/set-semester`,
      { semesterNumber: 3 },
      superAdminToken,
    );
    expect(setToSemester3.status).toBe(200);
    const currentSemester = await db.query<{ semester_number: number }>(
      `SELECT s.semester_number FROM batch_semesters bs
       JOIN semesters s ON s.id = bs.semester_id
       WHERE bs.batch_id = $1 AND bs.is_current = TRUE`,
      [additionalBatchIds[0]],
    );
    expect(currentSemester.rows[0].semester_number).toBe(3);
    expect((await client.patch(`/api/v1/events/${draftEvent.body.data.id}`, { status: 'DRAFT' }, superAdminToken)).status).toBe(200);
    expect((await client.patch(`/api/v1/events/${draftEvent.body.data.id}`, { status: 'PUBLISHED' }, superAdminToken)).status).toBe(200);
    const republishedMappings = await db.query<{ semester_number: number }>(
      `SELECT s.semester_number FROM event_batch_semesters ebs JOIN semesters s ON s.id = ebs.semester_id
       WHERE ebs.event_id = $1 AND ebs.batch_id = $2`,
      [draftEvent.body.data.id, additionalBatchIds[0]],
    );
    expect(republishedMappings.rows.map((row) => row.semester_number)).toEqual([3]);

    const scan2026 = await client.post(
      '/api/v1/attendance/scan-qr',
      { eventId: sharedEventId, qrTokenOrRegNo: vol2026Qr },
      csAdminToken,
    );
    expect(scan2026.status).toBe(201);
    expect(scan2026.body.data.volunteer.id).toBe(vol2026Id);

    const scan2027 = await client.post(
      '/api/v1/attendance/scan-qr',
      { eventId: sharedEventId, qrTokenOrRegNo: vol2027Qr },
      commAdminToken,
    );
    expect(scan2027.status).toBe(201);
    expect(scan2027.body.data.volunteer.id).toBe(vol2027Id);

    const att2026 = await client.get('/api/v1/attendance', vol2026Token);
    expect(att2026.body.data[0].semester_label).toBe('3rd Semester');

    const att2027 = await client.get(`/api/v1/attendance?volunteerId=${vol2027Id}`, commAdminToken);
    expect(att2027.body.data[0].semester_label).toBe('1st Semester');

    const sharedEventDetails = await client.get(`/api/v1/events/${sharedEventId}`, sharedLeaderToken);
    expect(sharedEventDetails.status).toBe(200);
    expect(sharedEventDetails.body.data.stats.present_count).toBe(1);
    expect(sharedEventDetails.body.data.participants.every(
      (participant: { department_id: string }) => participant.department_id === csDeptId,
    )).toBe(true);
    const volunteerEvents = await client.get('/api/v1/events', vol2026Token);
    expect(volunteerEvents.status).toBe(200);
    expect(volunteerEvents.body.data.some((event: { id: string }) => event.id === sharedEventId)).toBe(true);
    const sharedEventList = await client.get('/api/v1/events', sharedLeaderToken);
    const listedSharedEvent = sharedEventList.body.data.find((event: { id: string }) => event.id === sharedEventId);
    expect(listedSharedEvent.attendance_count).toBe(1);
  });

  it('6. QR duplicate prevention & audited manual attendance correction', async () => {
    const dupScan = await client.post(
      '/api/v1/attendance/scan-qr',
      { eventId: sharedEventId, qrTokenOrRegNo: vol2026Qr },
      csAdminToken,
    );
    expect(dupScan.status).toBe(409);
    expect(dupScan.body.error.code).toBe('DUPLICATE_ATTENDANCE');

    const scan2 = await client.post(
      '/api/v1/attendance/scan-qr',
      { eventId: secondEventId, qrTokenOrRegNo: '26BCAA101' },
      csAdminToken,
    );
    expect(scan2.status).toBe(201);
    expect(scan2.body.data.volunteer.id).toBe(vol2026Id);
    attendanceIdToRevoke = scan2.body.data.attendanceId;

    const volAttempt = await client.patch(
      `/api/v1/attendance/${attendanceIdToRevoke}`,
      { status: 'REVOKED', reason: 'Self modification attempt' },
      vol2026Token,
    );
    expect(volAttempt.status).toBe(403);
  });

  it('7. Eligibility preserves activity minimum, category rules, and compulsory-event checks without certificate enforcement', async () => {
    expect((await client.get('/api/v1/certificates', vol2026Token)).status).toBe(404);
    const statusBefore = await client.get('/api/v1/eligibility/my-status', vol2026Token);
    expect(statusBefore.status).toBe(200);
    expect(statusBefore.body.data.currentSemester.breakdown).toBeUndefined();
    expect(statusBefore.body.data).not.toHaveProperty('certificates');
    expect(statusBefore.body.data.currentSemester.status).toBe('ELIGIBLE');

    const revokeRes = await client.patch(
      `/api/v1/attendance/${attendanceIdToRevoke}`,
      { status: 'REVOKED', reason: 'Duplicate check-in error corrected by coordinator' },
      csAdminToken,
    );
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body.data.eligibilityStatus).toBe('NOT_ELIGIBLE');

    const restoreRes = await client.patch(
      `/api/v1/attendance/${attendanceIdToRevoke}`,
      { status: 'PRESENT', reason: 'Verified sign-in sheet confirmed presence' },
      csAdminToken,
    );
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.data.eligibilityStatus).toBe('ELIGIBLE');
  });

  it('7a. Semester eligibility reports are isolated by semester, batch, department, and export scope', async () => {
    const sem3 = await client.get(`/api/v1/eligibility/semester-report?semesterId=${sem3Id}`, superAdminToken);
    expect(sem3.status).toBe(200);
    expect(sem3.body.data.summary).toMatchObject({ total: 1, eligible: 1, notEligible: 0, percentage: 100 });
    expect(sem3.body.data.rows.some((row: { volunteer_name: string }) => row.volunteer_name === 'Rohan Nair')).toBe(false);
    expect(sem3.body.data.rows[0]).toMatchObject({
      volunteer_name: 'Ananya Rao',
      registration_number: '26BCAA101',
      academic_batch: '2026',
      semester: '3rd Semester',
      eligibility: 'ELIGIBLE',
    });

    const sem1 = await client.get(`/api/v1/eligibility/semester-report?semesterId=${sem1Id}`, superAdminToken);
    expect(sem1.status).toBe(200);
    expect(sem1.body.data.rows.every((row: { semester_id: string }) => row.semester_id === sem1Id)).toBe(true);
    expect(sem1.body.data.rows.some((row: { volunteer_name: string }) => row.volunteer_name === 'Rohan Nair')).toBe(true);

    const scoped = await client.get(`/api/v1/eligibility/semester-report?semesterId=${sem1Id}`, csAdminToken);
    expect(scoped.status).toBe(200);
    expect(scoped.body.data.rows.every((row: { department_id: string }) => row.department_id === csDeptId)).toBe(true);
    expect((await client.get(`/api/v1/eligibility/semester-report?semesterId=${sem1Id}&departmentId=${commDeptId}`, csAdminToken)).status).toBe(403);

    const csv = await client.get(`/api/v1/eligibility/semester-report?semesterId=${sem3Id}&batchId=${batch2026Id}&format=csv`, superAdminToken);
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('Registration Number');
    expect(csv.text).toContain('26BCAA101');
    expect(csv.text).not.toContain('27BCOM205');
  });

  it('7b. Six-semester requirement versions publish independently without altering other semesters', async () => {
    const stamp = Date.now();
    const batchCode = `CR${stamp}`;
    const batch = await client.post('/api/v1/batches', {
      batchCode, name: `Credit Config Test ${stamp}`, startYear: 2032, endYear: 2034,
      totalSemesters: 6, initialSemesterNumber: 1,
    }, superAdminToken);
    expect(batch.status, JSON.stringify(batch.body)).toBe(201);
    const batchId = batch.body.data.id;
    const departmentId = csDeptId;
    const email = `credit.requirement.${stamp}@kristujayanti.com`;
    const application = await client.post('/api/v1/auth/register', {
      fullName: 'Credit Requirement Test Volunteer', dateOfBirth: '2005-04-04',
      registrationNumber: `CRT${stamp}`, departmentId, batchId, course: 'BCA', email,
      mobileNumber: '9000012345', password: 'Volunteer@123', confirmPassword: 'Volunteer@123', termsAccepted: true,
    });
    expect(application.status).toBe(201);
    expect((await client.post(`/api/v1/volunteers/registrations/${application.body.data.applicationId}/decision`, { action: 'approve', emailOwnershipVerified: true }, superAdminToken)).status).toBe(200);
    const volunteer = await db.query<{ id: string }>('SELECT id FROM volunteers WHERE email = $1', [email]);
    const volunteerId = volunteer.rows[0].id;
    const admin = await db.query<{ id: string }>(`SELECT id FROM users WHERE email = 'admin.test@example.invalid'`);
    const slots = await db.query<{ id: string; semester_id: string; semester_number: number }>(
      `SELECT bs.id, bs.semester_id, s.semester_number FROM batch_semesters bs
       JOIN semesters s ON s.id = bs.semester_id WHERE bs.batch_id = $1 ORDER BY s.semester_number`,
      [batchId],
    );
    expect(slots.rows.map((slot) => slot.semester_number)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const slot of slots.rows) {
      await db.query(
        `INSERT INTO academic_enrollments (volunteer_id, batch_id, semester_id, batch_semester_id, status)
         VALUES ($1, $2, $3, $4, 'ENROLLED') ON CONFLICT (volunteer_id, batch_semester_id)
         DO UPDATE SET status = 'ENROLLED', completed_at = NULL`,
        [volunteerId, batchId, slot.semester_id, slot.id],
      );
    }

    const category = await db.query<{ id: string }>('SELECT id FROM event_categories ORDER BY name LIMIT 1');
    const eventIdsBySemester = new Map<number, string[]>();
    for (const slot of slots.rows) {
      const eventIds: string[] = [];
      for (let index = 0; index < slot.semester_number; index++) {
        const event = await db.query<{ id: string }>(
          `INSERT INTO events (title, description, category_id, event_date, location, status, credits_weight)
           VALUES ($1, $2, $3, $4, 'KJU Campus', 'COMPLETED', 1) RETURNING id`,
          [`Credit Test S${slot.semester_number} Activity ${index + 1} ${stamp}`, 'Semester requirement test activity.', category.rows[0].id, new Date(Date.now() + index * 60_000).toISOString()],
        );
        await db.query(
          `INSERT INTO event_batch_semesters (event_id, batch_id, semester_id, batch_semester_id) VALUES ($1, $2, $3, $4)`,
          [event.rows[0].id, batchId, slot.semester_id, slot.id],
        );
        eventIds.push(event.rows[0].id);
      }
      eventIdsBySemester.set(slot.semester_number, eventIds);
      const published = await publishRequirement(client, superAdminToken, {
        batchSemesterId: slot.id,
        minApprovedActivities: slot.semester_number,
      });
      expect(published.status).toBe(200);
    }

    const activeBefore = await db.query<{ semester_number: number; configuration: any }>(
      `SELECT s.semester_number, v.configuration FROM credit_requirement_versions v
       JOIN credit_requirements cr ON cr.id = v.requirement_id
       JOIN batch_semesters bs ON bs.id = cr.batch_semester_id
       JOIN semesters s ON s.id = bs.semester_id
       WHERE bs.batch_id = $1 AND v.state = 'PUBLISHED' ORDER BY s.semester_number`,
      [batchId],
    );
    expect(activeBefore.rows.map((row) => row.configuration.minApprovedActivities)).toEqual([1, 2, 3, 4, 5, 6]);

    const attendance = await db.query<{ id: string }>(
      `INSERT INTO attendance_records (event_id, volunteer_id, batch_semester_id, method, status, marked_by)
       VALUES ($1, $2, $3, 'MANUAL', 'PRESENT', $4) RETURNING id`,
      [eventIdsBySemester.get(1)![0], volunteerId, slots.rows[0].id, admin.rows[0].id],
    );
    await db.query(
      `INSERT INTO volunteer_activities (volunteer_id, event_id, batch_semester_id, attendance_id, status, credits_earned)
       VALUES ($1, $2, $3, $4, 'APPROVED', 1)`,
      [volunteerId, eventIdsBySemester.get(1)![0], slots.rows[0].id, attendance.rows[0].id],
    );
    const login = await client.post('/api/v1/auth/login', { email, password: 'Volunteer@123' });
    const myStatus = await client.get('/api/v1/eligibility/my-status', login.body.data.accessToken);
    expect(myStatus.body.data.currentSemester.status).toBe('ELIGIBLE');

    const oldSemester2 = activeBefore.rows.find((row) => row.semester_number === 2)?.configuration;
    const edit = await client.post('/api/v1/eligibility/requirements/drafts', {
      batchSemesterId: slots.rows[0].id,
      minApprovedActivities: 0,
    }, superAdminToken);
    expect(edit.status).toBe(201);
    expect((await client.post(`/api/v1/eligibility/requirements/versions/${edit.body.data.versionId}/publish`, {}, superAdminToken)).status).toBe(200);
    const semester2After = await db.query<{ configuration: any }>(
      `SELECT v.configuration FROM credit_requirement_versions v
       JOIN credit_requirements cr ON cr.id = v.requirement_id
       JOIN batch_semesters bs ON bs.id = cr.batch_semester_id
       JOIN semesters s ON s.id = bs.semester_id
       WHERE bs.batch_id = $1 AND s.semester_number = 2 AND v.state = 'PUBLISHED'
       ORDER BY v.version_number DESC LIMIT 1`,
      [batchId],
    );
    expect(semester2After.rows[0].configuration).toEqual(oldSemester2);
    const semester2Live = await db.query<{ status: string; activities_required: number }>(
      `SELECT er.status, er.activities_required FROM eligibility_records er WHERE er.volunteer_id = $1 AND er.batch_semester_id = $2 AND er.is_snapshot = FALSE`,
      [volunteerId, slots.rows[1].id],
    );
    expect(semester2Live.rows[0]).toMatchObject({ status: 'NOT_ELIGIBLE', activities_required: 2 });
  });

  it('8. Batch progression preserves snapshots & volunteer deactivation retains historical records', async () => {
    const batchRes = await client.get('/api/v1/batches', superAdminToken);
    const sem4Id = batchRes.body.data.semesterDefinitions.find(
      (s: { semester_number: number }) => s.semester_number === 4,
    ).id;

    const progRes = await client.post(
      `/api/v1/batches/${batch2026Id}/advance-semester`,
      { targetSemesterId: sem4Id },
      superAdminToken,
    );
    expect(progRes.status).toBe(200);
    expect(progRes.body.data.snapshotted).toBeGreaterThanOrEqual(1);
    const historicReport = await client.get(`/api/v1/eligibility/semester-report?semesterId=${sem3Id}&batchId=${batch2026Id}`, superAdminToken);
    expect(historicReport.status).toBe(200);
    const snapshotOnlySuffix = String(Date.now());
    const volunteerRole = await db.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'VOLUNTEER'`);
    const snapshotOnlyUser = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ($1, 'test-hash', 'Snapshot-Only Volunteer', $2) RETURNING id`,
      [`snapshot-only-${snapshotOnlySuffix}@example.test`, volunteerRole.rows[0].id],
    );
    const snapshotOnlyVolunteer = await db.query<{ id: string }>(
      `INSERT INTO volunteers (
         user_id, full_name, registration_number, department_id, course, batch_id,
         current_semester_id, email, mobile_number, qr_token
       ) VALUES ($1, 'Snapshot-Only Volunteer', $2, $3, 'BCA', $4, $5, $6, $7, $8)
       RETURNING id`,
      [
        snapshotOnlyUser.rows[0].id, `99SNAP${snapshotOnlySuffix.slice(-5)}`, csDeptId,
        batch2026Id, sem3Id, `snapshot-only-${snapshotOnlySuffix}@example.test`,
        `90000${snapshotOnlySuffix.slice(-5)}`, `snapshot-only-qr-${snapshotOnlySuffix}`,
      ],
    );
    const snapshotOnlySlot = await db.query<{ id: string }>(
      `SELECT id FROM batch_semesters WHERE batch_id = $1 AND semester_id = $2`,
      [batch2026Id, sem3Id],
    );
    await db.query(
      `INSERT INTO eligibility_records (volunteer_id, batch_semester_id, status, is_snapshot, snapshot_reason)
       VALUES ($1, $2, 'NOT_ELIGIBLE', TRUE, 'Snapshot-only report fixture')`,
      [snapshotOnlyVolunteer.rows[0].id, snapshotOnlySlot.rows[0].id],
    );
    const snapshotOnlyEnrollment = await db.query(
      `SELECT 1 FROM academic_enrollments WHERE volunteer_id = $1 AND batch_semester_id = $2`,
      [snapshotOnlyVolunteer.rows[0].id, snapshotOnlySlot.rows[0].id],
    );
    expect(snapshotOnlyEnrollment.rows).toHaveLength(0);
    const snapshotOnlyReport = await client.get(
      `/api/v1/eligibility/semester-report?semesterId=${sem3Id}&batchId=${batch2026Id}`,
      superAdminToken,
    );
    expect(snapshotOnlyReport.status).toBe(200);
    expect(snapshotOnlyReport.body.data.rows).toContainEqual(
      expect.objectContaining({
        volunteer_name: 'Snapshot-Only Volunteer',
        eligibility: 'NOT_ELIGIBLE',
        is_snapshot: true,
      }),
    );
    expect(historicReport.body.data.rows).toHaveLength(1);
    expect(historicReport.body.data.rows[0]).toMatchObject({
      volunteer_name: 'Ananya Rao',
      eligibility: 'ELIGIBLE',
      is_snapshot: true,
    });
    const historicalAttendance = await db.query<{ batch_semester_id: string }>(
      `SELECT batch_semester_id FROM attendance_records WHERE event_id = $1 AND volunteer_id = $2`,
      [sharedEventId, vol2026Id],
    );
    const semester3Slot = await db.query<{ id: string }>(
      `SELECT id FROM batch_semesters WHERE batch_id = $1 AND semester_id = $2`, [batch2026Id, sem3Id],
    );
    expect(historicalAttendance.rows[0].batch_semester_id).toBe(semester3Slot.rows[0].id);
    const historicalParticipation = await db.query<{ batch_semester_id: string }>(
      `SELECT batch_semester_id FROM event_participants WHERE event_id = $1 AND volunteer_id = $2`,
      [sharedEventId, vol2026Id],
    );
    expect(historicalParticipation.rows[0].batch_semester_id).toBe(semester3Slot.rows[0].id);

    const deactRes = await client.patch(
      `/api/v1/volunteers/${vol2026Id}`,
      { accountStatus: 'INACTIVE' },
      csAdminToken,
    );
    expect(deactRes.status).toBe(200);

    const blockedMe = await client.get('/api/v1/auth/me', vol2026Token);
    expect(blockedMe.status).toBe(403);

    const histRes = await client.get(`/api/v1/volunteers/${vol2026Id}`, csAdminToken);
    expect(histRes.status).toBe(200);
    expect(histRes.body.data.participation.length).toBe(2);
    expect(histRes.body.data).not.toHaveProperty('certificates');
    expect(histRes.body.data.enrollments.length).toBe(2);
  });

  it('8a. Approval enrolls a pending application in the batch current semester', async () => {
    const batches = (await client.get('/api/v1/batches', superAdminToken)).body.data.batches;
    const semesterDefinitions = (await client.get('/api/v1/batches', superAdminToken)).body.data.semesterDefinitions;
    const batch2027 = batches.find((batch: { id: string }) => batch.id === batch2027Id);
    const semester1Slot = batch2027.semesters.find((slot: { semester_number: number }) => slot.semester_number === 1);
    const semester2Id = semesterDefinitions.find((semester: { semester_number: number }) => semester.semester_number === 2).id;
    const semester1Policy = await publishRequirement(client, superAdminToken, {
      batchSemesterId: semester1Slot.id,
      minApprovedActivities: 0,
    });
    expect(semester1Policy.status).toBe(200);
    const semester1Status = await client.get('/api/v1/eligibility/my-status', vol2027Token);
    expect(semester1Status.body.data.currentSemester.status).toBe('ELIGIBLE');
    const application = await client.post('/api/v1/auth/register', {
      fullName: 'Advanced Semester Approval',
      dateOfBirth: '2005-05-05',
      registrationNumber: '27BTEST998',
      departmentId: csDeptId,
      course: 'BCA',
      email: 'advanced.semester@kristujayanti.com',
      mobileNumber: '9000011112',
      password: 'Volunteer@123',
      confirmPassword: 'Volunteer@123',
      termsAccepted: true,
    });
    expect(application.status).toBe(201);
    const originalApplication = await db.query<{ batch_semester_id: string }>(
      `SELECT batch_semester_id FROM volunteer_applications WHERE id = $1`,
      [application.body.data.applicationId],
    );

    const advanced = await client.post(
      `/api/v1/batches/${batch2027Id}/advance-semester`,
      { targetSemesterId: semester2Id },
      superAdminToken,
    );
    expect(advanced.status).toBe(200);
    const currentSemester = await db.query<{ id: string; semester_id: string }>(
      `SELECT id, semester_id FROM batch_semesters WHERE batch_id = $1 AND is_current = TRUE`,
      [batch2027Id],
    );
    expect(currentSemester.rows[0].id).not.toBe(originalApplication.rows[0].batch_semester_id);
    const semester2Eligibility = await db.query<{ status: string }>(
      `SELECT status FROM eligibility_records
       WHERE volunteer_id = $1 AND batch_semester_id = $2 AND is_snapshot = FALSE
       ORDER BY calculated_at DESC LIMIT 1`,
      [vol2027Id, currentSemester.rows[0].id],
    );
    expect(semester2Eligibility.rows[0].status).toBe('NOT_ELIGIBLE');

    const approval = await client.post(
      `/api/v1/volunteers/registrations/${application.body.data.applicationId}/decision`,
      { action: 'approve' },
      superAdminToken,
    );
    expect(approval.status).toBe(200);
    const approvedEnrollment = await db.query<{
      current_semester_id: string;
      batch_semester_id: string;
      eligibility_batch_semester_id: string;
    }>(
      `SELECT v.current_semester_id, ae.batch_semester_id,
              er.batch_semester_id AS eligibility_batch_semester_id
       FROM volunteers v
       JOIN academic_enrollments ae ON ae.volunteer_id = v.id AND ae.status = 'ENROLLED'
       JOIN eligibility_records er ON er.volunteer_id = v.id AND er.is_snapshot = FALSE
       WHERE v.registration_number = '27BTEST998' AND er.batch_semester_id = $1`,
      [currentSemester.rows[0].id],
    );
    expect(approvedEnrollment.rows[0]).toMatchObject({
      current_semester_id: currentSemester.rows[0].semester_id,
      batch_semester_id: currentSemester.rows[0].id,
      eligibility_batch_semester_id: currentSemester.rows[0].id,
    });
    const semesterEligibility = await db.query<{ semester_number: number; is_snapshot: boolean }>(
      `SELECT s.semester_number, er.is_snapshot FROM eligibility_records er
       JOIN batch_semesters bs ON bs.id = er.batch_semester_id
       JOIN semesters s ON s.id = bs.semester_id
       JOIN volunteers v ON v.id = er.volunteer_id
       WHERE v.registration_number = '27BTEST998' AND er.is_snapshot = FALSE
       ORDER BY s.semester_number`,
    );
    expect(semesterEligibility.rows.map((row) => row.semester_number)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('8d. Six-semester progression is permissioned, exact-step, and independently settable', async () => {
    const semester6Id = (await client.get('/api/v1/batches', superAdminToken)).body.data.semesterDefinitions.find((s: { semester_number: number }) => s.semester_number === 6).id;
    const unauthorized = await client.post(`/api/v1/batches/${batch2027Id}/advance-semester`, {});
    expect(unauthorized.status).toBe(401);
    const forbidden = await client.post(`/api/v1/batches/${batch2027Id}/set-semester`, { semesterNumber: 4 }, csAdminToken);
    expect(forbidden.status).toBe(403);
    const invalidAdvance = await client.post(`/api/v1/batches/${batch2027Id}/advance-semester`, { targetSemesterId: semester6Id }, superAdminToken);
    expect(invalidAdvance.status).toBe(409);
    const advanced = await client.post(`/api/v1/batches/${batch2027Id}/advance-semester`, {}, superAdminToken);
    expect(advanced.status, JSON.stringify(advanced.body)).toBe(200);
    expect(advanced.body.data.currentSemester).toBe(3);
    const setDirectly = await client.post(`/api/v1/batches/${batch2027Id}/set-semester`, { semesterNumber: 5 }, superAdminToken);
    expect(setDirectly.status).toBe(200);
    const terms = await db.query<{ semester_number: number; status: string; is_current: boolean }>(
      `SELECT s.semester_number, bs.status, bs.is_current FROM batch_semesters bs JOIN semesters s ON s.id = bs.semester_id WHERE bs.batch_id = $1 ORDER BY s.semester_number`,
      [batch2027Id],
    );
    expect(terms.rows).toHaveLength(6);
    expect(terms.rows.filter((s) => s.is_current).map((s) => s.semester_number)).toEqual([5]);
    expect(terms.rows.filter((s) => s.status === 'COMPLETED').map((s) => s.semester_number)).toEqual([1, 2, 3, 4]);
    expect((await client.post(`/api/v1/batches/${batch2027Id}/set-semester`, { semesterNumber: 7 }, superAdminToken)).status).toBe(400);
    expect((await client.post(`/api/v1/batches/${batch2027Id}/set-semester`, { semesterNumber: 6 }, superAdminToken)).status).toBe(200);
    expect((await client.post(`/api/v1/batches/${batch2027Id}/advance-semester`, {}, superAdminToken)).status).toBe(409);
    expect((await client.get('/api/v1/batches', superAdminToken)).body.data.batches.find((b: any) => b.id === batch2026Id).currentSemester.semester_number).toBe(4);
  });

  it('8b. Empty semester slots and history-free volunteer profiles can be deleted without weakening safeguards', async () => {
    const newBatch = await client.post('/api/v1/batches', {
      batchCode: `2099-${Date.now()}`,
      name: 'Temporary Slot Deletion Batch',
      startYear: 2099,
      endYear: 2100,
      totalSemesters: 6,
      initialSemesterNumber: 1,
    }, superAdminToken);
    expect(newBatch.status).toBe(201);
    expect((await db.query('SELECT id FROM batch_semesters WHERE batch_id = $1', [newBatch.body.data.id])).rows).toHaveLength(6);
    const semesterDefinitions = (await client.get('/api/v1/batches', superAdminToken)).body.data.semesterDefinitions;
    const semester2Id = semesterDefinitions.find((semester: { semester_number: number }) => semester.semester_number === 2).id;
    const firstSlot = await db.query<{ id: string }>(
      'SELECT id FROM batch_semesters WHERE batch_id = $1 AND semester_id = $2',
      [newBatch.body.data.id, sem1Id],
    );
    const initialSchedule = await client.patch(
      `/api/v1/batches/${newBatch.body.data.id}/semesters/${firstSlot.rows[0].id}`,
      { startDate: '2099-01-01', endDate: '2099-02-01' },
      superAdminToken,
    );
    expect(initialSchedule.status).toBe(200);
    const clearStartDate = await client.patch(
      `/api/v1/batches/${newBatch.body.data.id}/semesters/${firstSlot.rows[0].id}`,
      { startDate: null },
      superAdminToken,
    );
    expect(clearStartDate.status).toBe(200);
    expect(clearStartDate.body.data.start_date).toBeNull();
    expect(clearStartDate.body.data.end_date).toBe('2099-02-01');
    const sameDaySchedule = await client.patch(
      `/api/v1/batches/${newBatch.body.data.id}/semesters/${firstSlot.rows[0].id}`,
      { startDate: '2099-02-01', endDate: '2099-02-01' },
      superAdminToken,
    );
    expect(sameDaySchedule.status).toBe(200);
    expect(sameDaySchedule.body.data.start_date).toBe('2099-02-01');
    const sameDayStored = await db.query<{ start_date: string; end_date: string }>(
      `SELECT start_date::text AS start_date, end_date::text AS end_date
       FROM batch_semesters WHERE id = $1`,
      [firstSlot.rows[0].id],
    );
    expect(sameDayStored.rows[0]).toEqual({ start_date: '2099-02-01', end_date: '2099-02-01' });
    const refreshedBatches = await client.get('/api/v1/batches', superAdminToken);
    const listedSlot = refreshedBatches.body.data.batches
      .find((batch: { id: string }) => batch.id === newBatch.body.data.id)
      .semesters.find((semester: { id: string }) => semester.id === firstSlot.rows[0].id);
    expect(listedSlot).toMatchObject({ start_date: '2099-02-01', end_date: '2099-02-01' });
    const invalidSchedule = await client.patch(
      `/api/v1/batches/${newBatch.body.data.id}/semesters/${firstSlot.rows[0].id}`,
      { endDate: '2099-01-31' },
      superAdminToken,
    );
    expect(invalidSchedule.status).toBe(400);
    const unchangedSchedule = await db.query<{ start_date: string; end_date: string }>(
      `SELECT start_date::text AS start_date, end_date::text AS end_date
       FROM batch_semesters WHERE id = $1`,
      [firstSlot.rows[0].id],
    );
    expect(unchangedSchedule.rows[0]).toEqual({ start_date: '2099-02-01', end_date: '2099-02-01' });

    const addedSlot = await client.post(
      `/api/v1/batches/${newBatch.body.data.id}/semesters`,
      { semesterId: semester2Id, academicYear: '2099-2100' },
      superAdminToken,
    );
    expect(addedSlot.status).toBe(409);

    const deletedSlot = await client.delete(
      `/api/v1/batches/${newBatch.body.data.id}/semesters/${firstSlot.rows[0].id}`,
      superAdminToken,
    );
    expect(deletedSlot.status).toBe(409);

    const retainedHistory = await db.query<{ academic_enrollments: string; attendance_records: string }>(
      `SELECT (SELECT COUNT(*) FROM academic_enrollments WHERE volunteer_id = $1)::text AS academic_enrollments,
              (SELECT COUNT(*) FROM attendance_records WHERE volunteer_id = $1)::text AS attendance_records`,
      [vol2026Id],
    );
    expect(Number(retainedHistory.rows[0].academic_enrollments)).toBeGreaterThan(0);
    expect(Number(retainedHistory.rows[0].attendance_records)).toBeGreaterThan(0);

    const staffEmail = `retained-marker.${Date.now()}@example.test`;
    const staffAccount = await client.post('/api/v1/users', {
      email: staffEmail,
      fullName: 'Staff With Retained Attendance Reference',
      password: 'Password@123',
      roleCode: 'DEPARTMENT_LEADER',
      departmentId: csDeptId,
    }, superAdminToken);
    expect(staffAccount.status).toBe(201);
    const staffLogin = await client.post('/api/v1/auth/login', {
      email: staffEmail,
      password: 'Password@123',
    });
    expect(staffLogin.status).toBe(200);
    const unauthorizedStaffDelete = await client.delete(`/api/v1/users/${staffAccount.body.data.id}`, vol2027Token);
    expect(unauthorizedStaffDelete.status).toBe(403);
    expect(unauthorizedStaffDelete.body.error.code).toBe('FORBIDDEN');
    const staffVersion = await db.query<{ token_version: number }>(
      'SELECT token_version FROM users WHERE id = $1',
      [staffAccount.body.data.id],
    );
    const staffRefreshCookie = `yrc_refresh_token=${signRefreshToken(staffAccount.body.data.id, staffVersion.rows[0].token_version)}`;
    const markerAttendanceSlot = await db.query<{ event_id: string; batch_semester_id: string }>(
      `SELECT attendance.event_id, attendance.batch_semester_id
       FROM attendance_records attendance
       WHERE attendance.volunteer_id = $1
         AND NOT EXISTS (
           SELECT 1 FROM attendance_records existing
           WHERE existing.event_id = attendance.event_id AND existing.volunteer_id = $2
         )
       LIMIT 1`,
      [vol2026Id, vol2027Id],
    );
    expect(markerAttendanceSlot.rows[0]).toBeDefined();
    await db.query(
      `INSERT INTO attendance_records (event_id, volunteer_id, batch_semester_id, method, status, marked_by)
       VALUES ($1, $2, $3, 'MANUAL', 'PRESENT', $4)`,
      [markerAttendanceSlot.rows[0].event_id, vol2027Id, markerAttendanceSlot.rows[0].batch_semester_id, staffAccount.body.data.id],
    );
    const staffProfileCount = await db.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM volunteers WHERE user_id = $1',
      [staffAccount.body.data.id],
    );
    expect(staffProfileCount.rows[0].count).toBe('0');
    const deletedStaff = await client.delete(`/api/v1/users/${staffAccount.body.data.id}`, superAdminToken);
    expect(deletedStaff.status).toBe(200);
    expect((await db.query('SELECT id FROM users WHERE id = $1', [staffAccount.body.data.id])).rows).toHaveLength(0);
    const preservedMarkedAttendance = await db.query<{ marked_by: string | null }>(
      'SELECT marked_by FROM attendance_records WHERE event_id = $1 AND volunteer_id = $2',
      [markerAttendanceSlot.rows[0].event_id, vol2027Id],
    );
    expect(preservedMarkedAttendance.rows[0].marked_by).toBeNull();
    const suspendedStaffAccess = await client.get('/api/v1/auth/me', staffLogin.body.data.accessToken);
    expect(suspendedStaffAccess.status).toBe(401);
    expect(suspendedStaffAccess.body.error.code).toBe('UNAUTHORIZED');
    const staffRefresh = await client.post('/api/v1/auth/refresh', {}, undefined, { cookie: staffRefreshCookie });
    expect(staffRefresh.status).toBe(401);
    expect(staffRefresh.body.error.code).toBe('SESSION_REVOKED');

    const volunteerRole = await db.query<{ id: string }>(
      `SELECT id FROM roles WHERE code = 'VOLUNTEER'`,
    );
    const testUser = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ($1, 'test-hash', 'History-free Volunteer', $2) RETURNING id`,
      [`role-transition-${Date.now()}@example.test`, volunteerRole.rows[0].id],
    );
    await db.query(
      `INSERT INTO volunteers (
         user_id, full_name, registration_number, department_id, course, batch_id,
         current_semester_id, email, mobile_number, qr_token
       ) VALUES ($1, 'History-free Volunteer', $2, $3, 'BCA', $4, $5, $6, '9000099999', $7)`,
      [
        testUser.rows[0].id,
        `RT${Date.now()}`,
        csDeptId,
        batch2026Id,
        sem1Id,
        `volunteer-${Date.now()}@example.test`,
        `qr-${Date.now()}`,
      ],
    );
    const roleChange = await client.patch(
      `/api/v1/users/${testUser.rows[0].id}`,
      { roleCode: 'DEPARTMENT_LEADER' },
      superAdminToken,
    );
    expect(roleChange.status).toBe(200);
    const remainingProfile = await db.query(
      'SELECT id FROM volunteers WHERE user_id = $1',
      [testUser.rows[0].id],
    );
    expect(remainingProfile.rows).toHaveLength(0);
    const deletedVolunteerAccount = await client.delete(`/api/v1/users/${testUser.rows[0].id}`, superAdminToken);
    expect(deletedVolunteerAccount.status).toBe(200);
    expect(deletedVolunteerAccount.body.message).toContain('permanently deleted');
  });

  it('8b0. Storage failure leaves a durable deletion job, suspends access, and retries only pending objects', async () => {
    const created = await client.post('/api/v1/users', {
      email: `storage-retry-${Date.now()}@example.test`, fullName: 'Storage Retry Fixture', password: 'Password@123',
      roleCode: 'DEPARTMENT_LEADER', departmentId: commDeptId,
    }, superAdminToken);
    const storageKey = `events/${randomUUID()}`;
    const storageBytes = Buffer.from('disposable retry fixture bytes');
    await deletionStorageService.put(storageKey, storageBytes, 'application/pdf', sha256Hex(storageBytes));
    const file = await db.query<{ id: string }>(
      `INSERT INTO uploaded_files (original_name,stored_name,mime_type,size_bytes,storage_path,entity_type,uploaded_by,storage_provider,storage_key,sha256,storage_status)
       VALUES ('retry.pdf',$1,'application/pdf',$2,$3,'staff_document',$4,'local',$5,$6,'READY') RETURNING id`,
      [`retry-${Date.now()}.pdf`, storageBytes.length, `object://local/${storageKey}`, created.body.data.id, storageKey, sha256Hex(storageBytes)],
    );
    const originalDelete = deletionStorageService.delete.bind(deletionStorageService);
    deletionStorageService.delete = async () => { throw new Error('simulated local object-store outage'); };
    try {
      const failed = await client.delete(`/api/v1/users/${created.body.data.id}`, superAdminToken);
      expect(failed.status).toBe(503);
      expect(failed.body.error.code).toBe('USER_DELETION_PENDING');
      expect((await db.query<{ status: string }>('SELECT status FROM users WHERE id=$1', [created.body.data.id])).rows[0].status).toBe('SUSPENDED');
      const job = await db.query<{ id: string; status: string }>("SELECT id, status FROM account_deletion_jobs WHERE target_user_id=$1", [created.body.data.id]);
      expect(job.rows).toHaveLength(1);
      expect(job.rows[0].status).toBe('CLEANUP_PENDING');
      expect((await db.query<{ state: string; attempt_count: number; last_error: string }>(
        'SELECT state, attempt_count, last_error FROM account_deletion_file_manifest WHERE job_id=$1 AND file_id=$2', [job.rows[0].id, file.rows[0].id],
      )).rows[0]).toMatchObject({ state: 'PENDING', attempt_count: 1, last_error: 'STORAGE_DELETE_FAILED' });
      expect((await client.post('/api/v1/auth/refresh', {}, undefined, { cookie: `yrc_refresh_token=${signRefreshToken(created.body.data.id, 1)}` })).status).toBe(401);
      expect((await db.query('SELECT id FROM uploaded_files WHERE id=$1', [file.rows[0].id])).rows).toHaveLength(1);
    } finally {
      deletionStorageService.delete = originalDelete;
    }
    // Recreate the application instance to prove that the database job is
    // sufficient for recovery, then race two retries against the same job.
    const restartedClient = createInProcessClient(createApp(db, { disableRateLimit: true, storageService: deletionStorageService }));
    const concurrentRetries = await Promise.all([
      restartedClient.delete(`/api/v1/users/${created.body.data.id}`, superAdminToken),
      restartedClient.delete(`/api/v1/users/${created.body.data.id}`, superAdminToken),
    ]);
    expect(concurrentRetries.every((result) => result.status === 200
      || (result.status === 503 && result.body.error.code === 'DELETION_CLEANUP_IN_PROGRESS'))).toBe(true);
    expect(concurrentRetries.some((result) => result.status === 200)).toBe(true);
    if (concurrentRetries.some((result) => result.status === 503)) {
      expect((await restartedClient.delete(`/api/v1/users/${created.body.data.id}`, superAdminToken)).status).toBe(200);
    }
    expect((await db.query('SELECT id FROM users WHERE id=$1', [created.body.data.id])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM uploaded_files WHERE id=$1', [file.rows[0].id])).rows).toHaveLength(0);
    expect((await db.query<{ status: string }>("SELECT status FROM account_deletion_jobs WHERE target_user_id=$1", [created.body.data.id])).rows[0].status).toBe('COMPLETED');
    expect((await db.query<{ state: string; attempt_count: number; last_error: string | null }>(
      'SELECT state, attempt_count, last_error FROM account_deletion_file_manifest WHERE file_id=$1', [file.rows[0].id],
    )).rows[0]).toEqual({ state: 'DELETED', attempt_count: 2, last_error: null });
  });

  it('8b0b. Missing legacy file bytes block first cleanup and a retry can finish after recovery', async () => {
    const created = await client.post('/api/v1/users', {
      email: `legacy-retry-${Date.now()}@example.test`, fullName: 'Legacy Retry Fixture', password: 'Password@123',
      roleCode: 'DEPARTMENT_LEADER', departmentId: commDeptId,
    }, superAdminToken);
    expect(created.status).toBe(201);
    const legacyPath = path.join(deletionStorageDir!, 'legacy', `recover-${randomUUID()}.pdf`);
    const file = await db.query<{ id: string }>(
      `INSERT INTO uploaded_files (original_name,stored_name,mime_type,size_bytes,storage_path,entity_type,uploaded_by)
       VALUES ('legacy.pdf',$1,'application/pdf',1,$2,'staff_document',$3) RETURNING id`,
      [`legacy-${randomUUID()}.pdf`, legacyPath, created.body.data.id],
    );

    const blocked = await client.delete(`/api/v1/users/${created.body.data.id}`, superAdminToken);
    expect(blocked.status).toBe(503);
    expect(blocked.body.error.code).toBe('USER_DELETION_PENDING');
    expect((await db.query<{ status: string }>('SELECT status FROM users WHERE id=$1', [created.body.data.id])).rows[0].status).toBe('SUSPENDED');
    expect((await db.query<{ state: string; attempt_count: number; last_error: string }>(
      'SELECT state, attempt_count, last_error FROM account_deletion_file_manifest WHERE file_id=$1', [file.rows[0].id],
    )).rows[0]).toMatchObject({ state: 'PENDING', attempt_count: 0, last_error: 'LEGACY_FILE_NOT_FOUND' });

    const stillMissing = await client.delete(`/api/v1/users/${created.body.data.id}`, superAdminToken);
    expect(stillMissing.status).toBe(503);
    expect(stillMissing.body.error.code).toBe('USER_DELETION_PENDING');
    expect((await db.query('SELECT id FROM uploaded_files WHERE id=$1', [file.rows[0].id])).rows).toHaveLength(1);

    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(legacyPath, Buffer.from('recovered disposable legacy bytes'));
    const retried = await client.delete(`/api/v1/users/${created.body.data.id}`, superAdminToken);
    expect(retried.status).toBe(200);
    expect((await db.query('SELECT id FROM users WHERE id=$1', [created.body.data.id])).rows).toHaveLength(0);
    expect((await db.query<{ state: string; attempt_count: number }>(
      'SELECT state, attempt_count FROM account_deletion_file_manifest WHERE file_id=$1', [file.rows[0].id],
    )).rows[0]).toEqual({ state: 'DELETED', attempt_count: 1 });
  });

  it('8b0c. A restarted deletion resumes when a legacy object was removed before manifest finalization', async () => {
    const created = await client.post('/api/v1/users', {
      email: `legacy-crash-${Date.now()}@example.test`, fullName: 'Legacy Crash Recovery Fixture', password: 'Password@123',
      roleCode: 'DEPARTMENT_LEADER', departmentId: commDeptId,
    }, superAdminToken);
    expect(created.status).toBe(201);
    const legacyPath = path.join(deletionStorageDir!, 'legacy', `crash-${randomUUID()}.pdf`);
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(legacyPath, Buffer.from('legacy disposable bytes'));
    const file = await db.query<{ id: string }>(
      `INSERT INTO uploaded_files (original_name,stored_name,mime_type,size_bytes,storage_path,entity_type,uploaded_by)
       VALUES ('legacy-crash.pdf',$1,'application/pdf',1,$2,'staff_document',$3) RETURNING id`,
      [`legacy-crash-${randomUUID()}.pdf`, legacyPath, created.body.data.id],
    );
    const originalDeleteLegacy = deletionStorageService.deleteLegacy.bind(deletionStorageService);
    deletionStorageService.deleteLegacy = async (storagePath, allowMissing) => {
      await originalDeleteLegacy(storagePath, allowMissing);
      throw new Error('simulated process loss after object removal');
    };
    try {
      const interrupted = await client.delete(`/api/v1/users/${created.body.data.id}`, superAdminToken);
      expect(interrupted.status).toBe(503);
      await expect(readFile(legacyPath)).rejects.toThrow();
      expect((await db.query<{ attempt_count: number; last_error: string | null }>(
        'SELECT attempt_count,last_error FROM account_deletion_file_manifest WHERE file_id=$1', [file.rows[0].id],
      )).rows[0]).toEqual({ attempt_count: 1, last_error: 'STORAGE_DELETE_FAILED' });
    } finally {
      deletionStorageService.deleteLegacy = originalDeleteLegacy;
    }
    const restarted = createInProcessClient(createApp(db, { disableRateLimit: true, storageService: deletionStorageService }));
    const resumed = await restarted.delete(`/api/v1/users/${created.body.data.id}`, superAdminToken);
    expect(resumed.status).toBe(200);
    expect((await db.query('SELECT id FROM users WHERE id=$1', [created.body.data.id])).rows).toHaveLength(0);
    expect((await db.query<{ state: string }>('SELECT state FROM account_deletion_file_manifest WHERE file_id=$1', [file.rows[0].id])).rows[0].state).toBe('DELETED');
  });

  it('8b0a. Refuses file cleanup when the recorded provider differs from the configured provider', async () => {
    const created = await client.post('/api/v1/users', {
      email: `provider-mismatch-${Date.now()}@example.test`, fullName: 'Provider Mismatch Fixture', password: 'Password@123',
      roleCode: 'DEPARTMENT_LEADER', departmentId: commDeptId,
    }, superAdminToken);
    expect(created.status).toBe(201);
    const key = `events/${randomUUID()}`;
    const bytes = Buffer.from('provider mismatch fixture');
    await deletionStorageService.put(key, bytes, 'application/octet-stream', sha256Hex(bytes));
    const file = await db.query<{ id: string }>(
      `INSERT INTO uploaded_files (original_name,stored_name,mime_type,size_bytes,storage_path,entity_type,uploaded_by,storage_provider,storage_key,sha256,storage_status)
       VALUES ('mismatch.bin',$1,'application/octet-stream',$2,$3,'private_upload',$4,'neon',$5,$6,'READY') RETURNING id`,
      [`mismatch-${randomUUID()}.bin`, bytes.length, `object://neon/${key}`, created.body.data.id, key, sha256Hex(bytes)],
    );
    const refused = await client.delete(`/api/v1/users/${created.body.data.id}`, superAdminToken);
    expect(refused.status).toBe(503);
    expect(refused.body.error.code).toBe('USER_DELETION_PENDING');
    expect((await db.query<{ status: string }>('SELECT status FROM users WHERE id=$1', [created.body.data.id])).rows[0].status).toBe('SUSPENDED');
    expect(await deletionStorageService.get(key)).toEqual(bytes);
    expect((await db.query('SELECT id FROM uploaded_files WHERE id=$1', [file.rows[0].id])).rows).toHaveLength(1);
    await deletionStorageService.delete(key);
    await db.query('DELETE FROM account_deletion_jobs WHERE target_user_id=$1', [created.body.data.id]);
    await db.query('DELETE FROM uploaded_files WHERE id=$1', [file.rows[0].id]);
    await db.query('DELETE FROM users WHERE id=$1', [created.body.data.id]);
  });

  it('8b1. Department correction requests are decided only by the receiving department leader', async () => {
    const stamp = Date.now();
    const createLeader = async (departmentId: string, prefix: string, roleCode = 'DEPARTMENT_LEADER') => {
      const user = await client.post('/api/v1/users', {
        email: `${prefix}-${stamp}@example.test`, fullName: `${prefix} Leader`, password: 'Password@123',
        roleCode, departmentId,
      }, superAdminToken);
      const login = await client.post('/api/v1/auth/login', { email: `${prefix}-${stamp}@example.test`, password: 'Password@123' });
      return { id: user.body.data.id as string, token: login.body.data.accessToken as string };
    };
    const receivingLeader = await createLeader(csDeptId, 'correction-cs-leader');
    const unrelatedLeader = await createLeader(commDeptId, 'correction-comm-leader');
    const volunteerRole = await db.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'VOLUNTEER'`);
    const user = await db.query<{ id: string; token_version: number }>(
      `INSERT INTO users (email,password_hash,full_name,role_id) VALUES ($1,'test-hash','Correction Fixture',$2) RETURNING id, token_version`,
      [`correction-volunteer-${stamp}@example.test`, volunteerRole.rows[0].id],
    );
    const volunteer = await db.query<{ id: string }>(
      `INSERT INTO volunteers (user_id,full_name,registration_number,department_id,course,batch_id,current_semester_id,email,mobile_number,qr_token)
       VALUES ($1,'Correction Fixture',$2,$3,'BCA',$4,$5,$6,'9000012121',$7) RETURNING id`,
      [user.rows[0].id, `CORR${stamp}`, commDeptId, batch2026Id, sem1Id, `correction-volunteer-${stamp}@example.test`, `correction-qr-${stamp}`],
    );
    const access = signAccessToken(user.rows[0].id, user.rows[0].token_version);
    const requested = await client.post('/api/v1/volunteers/department-corrections', { requestedDepartmentId: csDeptId }, access);
    expect(requested.status, JSON.stringify(requested.body)).toBe(201);
    // General department membership through a Joint Secretary assignment must
    // not make this account an authorised receiving Department Leader.
    const secretaryRole = await db.query<{ id: string }>("SELECT id FROM roles WHERE code='JOINT_SECRETARY'");
    await db.query(
      `INSERT INTO department_assignments (user_id, department_id, role_id, is_active)
       VALUES ($1, $2, $3, TRUE) ON CONFLICT (user_id, department_id, role_id) DO UPDATE SET is_active=TRUE`,
      [unrelatedLeader.id, csDeptId, secretaryRole.rows[0].id],
    );
    expect((await db.query<{ department_id: string }>('SELECT department_id FROM volunteers WHERE id=$1', [volunteer.rows[0].id])).rows[0].department_id).toBe(commDeptId);
    expect((await client.get(`/api/v1/volunteers?departmentId=${commDeptId}`, unrelatedLeader.token)).body.data)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: volunteer.rows[0].id })]));
    const duplicate = await client.post('/api/v1/volunteers/department-corrections', { requestedDepartmentId: csDeptId }, access);
    expect(duplicate.status).toBe(409);
    expect((await client.get('/api/v1/volunteers/department-corrections/inbox', superAdminToken)).body.data)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: requested.body.data.id })]));
    expect((await client.get('/api/v1/volunteers/department-corrections/inbox', unrelatedLeader.token)).body.data)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ id: requested.body.data.id })]));
    const forbiddenDecision = await client.post(`/api/v1/volunteers/department-corrections/${requested.body.data.id}/decision`, { decision: 'APPROVED' }, unrelatedLeader.token);
    expect(forbiddenDecision.status).toBe(403);
    expect((await client.get('/api/v1/volunteers/department-corrections/inbox', receivingLeader.token)).body.data)
      .toEqual(expect.arrayContaining([expect.objectContaining({ volunteer_id: volunteer.rows[0].id, requested_department_id: csDeptId })]));
    const approved = await client.post(`/api/v1/volunteers/department-corrections/${requested.body.data.id}/decision`, { decision: 'APPROVED' }, receivingLeader.token);
    expect(approved.status).toBe(200);
    expect((await db.query<{ department_id: string }>('SELECT department_id FROM volunteers WHERE id=$1', [volunteer.rows[0].id])).rows[0].department_id).toBe(csDeptId);
    expect((await client.get(`/api/v1/volunteers?departmentId=${csDeptId}`, receivingLeader.token)).body.data)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: volunteer.rows[0].id })]));
    const receivingSecretary = await createLeader(csDeptId, 'correction-cs-secretary', 'JOINT_SECRETARY');
    expect((await client.get(`/api/v1/volunteers?departmentId=${csDeptId}`, receivingSecretary.token)).body.data)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: volunteer.rows[0].id })]));
    const previousScope = await client.get(`/api/v1/volunteers?departmentId=${commDeptId}`, unrelatedLeader.token);
    expect(previousScope.body.data.some((row: { id: string }) => row.id === volunteer.rows[0].id)).toBe(false);
    const previousSecretary = await createLeader(commDeptId, 'correction-comm-secretary', 'JOINT_SECRETARY');
    const secretaryPreviousScope = await client.get(`/api/v1/volunteers?departmentId=${commDeptId}`, previousSecretary.token);
    expect(secretaryPreviousScope.body.data.some((row: { id: string }) => row.id === volunteer.rows[0].id)).toBe(false);
    expect((await db.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM notifications WHERE user_id=$1', [user.rows[0].id])).rows[0].count).toBe('1');

    const caDept = await db.query<{ id: string }>("SELECT id FROM departments WHERE code='CA'");
    const cstdReceivingLeader = await createLeader(csDeptId, 'correction-shared-cstd');
    const caReceivingLeader = await createLeader(caDept.rows[0].id, 'correction-shared-ca');
    const sharedVolunteer = await db.query<{ id: string; token_version: number }>(
      `INSERT INTO users (email,password_hash,full_name,role_id) VALUES ($1,'test-hash','Shared Request Fixture',$2) RETURNING id,token_version`,
      [`correction-shared-volunteer-${stamp}@example.test`, volunteerRole.rows[0].id],
    );
    const sharedVolunteerProfile = await db.query<{ id: string }>(
      `INSERT INTO volunteers (user_id,full_name,registration_number,department_id,course,batch_id,current_semester_id,email,mobile_number,qr_token)
       VALUES ($1,'Shared Request Fixture',$2,$3,'BCA',$4,$5,$6,'9000012199',$7) RETURNING id`,
      [sharedVolunteer.rows[0].id, `CORRSH${stamp}`, commDeptId, batch2026Id, sem1Id, `correction-shared-volunteer-${stamp}@example.test`, `correction-shared-qr-${stamp}`],
    );
    const sharedRequest = await client.post('/api/v1/volunteers/department-corrections', { requestedDepartmentId: caDept.rows[0].id }, signAccessToken(sharedVolunteer.rows[0].id, sharedVolunteer.rows[0].token_version));
    expect(sharedRequest.status).toBe(201);
    expect((await db.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM notifications WHERE title = \'Department correction request\' AND user_id = ANY($1::uuid[])', [[cstdReceivingLeader.id, caReceivingLeader.id]])).rows[0].count).toBe('2');
    expect((await client.get('/api/v1/volunteers/department-corrections/inbox', cstdReceivingLeader.token)).body.data)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: sharedRequest.body.data.id })]));
    const sharedApproval = await client.post(`/api/v1/volunteers/department-corrections/${sharedRequest.body.data.id}/decision`, { decision: 'APPROVED' }, cstdReceivingLeader.token);
    expect(sharedApproval.status).toBe(200);
    expect((await db.query<{ department_id: string }>('SELECT department_id FROM volunteers WHERE id=$1', [sharedVolunteerProfile.rows[0].id])).rows[0].department_id).toBe(caDept.rows[0].id);

    const secondUser = await db.query<{ id: string; token_version: number }>(
      `INSERT INTO users (email,password_hash,full_name,role_id) VALUES ($1,'test-hash','Reject Fixture',$2) RETURNING id,token_version`,
      [`correction-reject-${stamp}@example.test`, volunteerRole.rows[0].id],
    );
    await db.query(
      `INSERT INTO volunteers (user_id,full_name,registration_number,department_id,course,batch_id,current_semester_id,email,mobile_number,qr_token)
       VALUES ($1,'Reject Fixture',$2,$3,'BCA',$4,$5,$6,'9000012122',$7)`,
      [secondUser.rows[0].id, `CORRREJ${stamp}`, csDeptId, batch2026Id, sem1Id, `correction-reject-${stamp}@example.test`, `correction-reject-qr-${stamp}`],
    );
    const secondVolunteer = await db.query<{ id: string }>('SELECT id FROM volunteers WHERE user_id=$1', [secondUser.rows[0].id]);
    const secondRequest = await client.post('/api/v1/volunteers/department-corrections', { requestedDepartmentId: commDeptId }, signAccessToken(secondUser.rows[0].id, secondUser.rows[0].token_version));
    expect(secondRequest.status).toBe(201);
    const rejected = await client.post(`/api/v1/volunteers/department-corrections/${secondRequest.body.data.id}/decision`, { decision: 'REJECTED', message: 'The request did not include a valid reason.' }, unrelatedLeader.token);
    expect(rejected.status).toBe(200);
    expect((await db.query<{ department_id: string }>('SELECT department_id FROM volunteers WHERE id=$1', [secondVolunteer.rows[0].id])).rows[0].department_id).toBe(csDeptId);

    const thirdUser = await db.query<{ id: string; token_version: number }>(
      `INSERT INTO users (email,password_hash,full_name,role_id) VALUES ($1,'test-hash','Concurrent Fixture',$2) RETURNING id,token_version`,
      [`correction-concurrent-${stamp}@example.test`, volunteerRole.rows[0].id],
    );
    await db.query(
      `INSERT INTO volunteers (user_id,full_name,registration_number,department_id,course,batch_id,current_semester_id,email,mobile_number,qr_token)
       VALUES ($1,'Concurrent Fixture',$2,$3,'BCA',$4,$5,$6,'9000012123',$7)`,
      [thirdUser.rows[0].id, `CORRCON${stamp}`, csDeptId, batch2026Id, sem1Id, `correction-concurrent-${stamp}@example.test`, `correction-concurrent-qr-${stamp}`],
    );
    const concurrentRequest = await client.post('/api/v1/volunteers/department-corrections', { requestedDepartmentId: commDeptId }, signAccessToken(thirdUser.rows[0].id, thirdUser.rows[0].token_version));
    const anotherReceivingLeader = await createLeader(commDeptId, 'correction-comm-leader-2');
    const concurrentDecisions = await Promise.all([
      client.post(`/api/v1/volunteers/department-corrections/${concurrentRequest.body.data.id}/decision`, { decision: 'APPROVED' }, unrelatedLeader.token),
      client.post(`/api/v1/volunteers/department-corrections/${concurrentRequest.body.data.id}/decision`, { decision: 'REJECTED' }, anotherReceivingLeader.token),
    ]);
    expect(concurrentDecisions.map((result) => result.status).sort()).toEqual([200, 409]);
    const finalCorrection = await db.query<{ status: string; decided_by: string }>(
      'SELECT status,decided_by FROM department_correction_requests WHERE id=$1', [concurrentRequest.body.data.id],
    );
    expect(['APPROVED', 'REJECTED']).toContain(finalCorrection.rows[0].status);
    expect([unrelatedLeader.id, anotherReceivingLeader.id]).toContain(finalCorrection.rows[0].decided_by);
  });

  it('8b1a. Notification failures roll back correction submission and approval; deactivation closes pending requests', async () => {
    const stamp = Date.now();
    const volunteerRole = await db.query<{ id: string }>("SELECT id FROM roles WHERE code='VOLUNTEER'");
    const newDept = await db.query<{ id: string }>(
      `INSERT INTO departments (code, name, status) VALUES ($1, $2, 'ACTIVE') RETURNING id`,
      [`TEST${stamp}`.slice(0, 20), `Correction Deactivation ${stamp}`],
    );
    const newDeptLeader = await client.post('/api/v1/users', {
      email: `correction-deactivation-leader-${stamp}@example.test`, fullName: 'Deactivation Leader', password: 'Password@123',
      roleCode: 'DEPARTMENT_LEADER', departmentId: newDept.rows[0].id,
    }, superAdminToken);
    expect(newDeptLeader.status).toBe(201);
    const makeVolunteer = async (tag: string, departmentId: string) => {
      const user = await db.query<{ id: string; token_version: number }>(
        `INSERT INTO users (email,password_hash,full_name,role_id) VALUES ($1,'test-hash',$2,$3) RETURNING id,token_version`,
        [`correction-failure-${tag}-${stamp}@example.test`, tag, volunteerRole.rows[0].id],
      );
      const volunteer = await db.query<{ id: string }>(
        `INSERT INTO volunteers (user_id,full_name,registration_number,department_id,course,batch_id,current_semester_id,email,mobile_number,qr_token)
         VALUES ($1,$2,$3,$4,'BCA',$5,$6,$7,'9000012999',$8) RETURNING id`,
        [user.rows[0].id, tag, `CF${tag}${stamp}`.slice(0, 50), departmentId, batch2026Id, sem1Id, `correction-failure-${tag}-${stamp}@example.test`, `correction-failure-qr-${tag}-${stamp}`],
      );
      return { user: user.rows[0], volunteerId: volunteer.rows[0].id };
    };
    await db.query(`CREATE FUNCTION fail_test_correction_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title = 'Department correction request' THEN RAISE EXCEPTION 'simulated notification failure'; END IF; RETURN NEW; END $$`);
    await db.query('CREATE TRIGGER fail_test_correction_notice BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION fail_test_correction_notice()');
    try {
      const first = await makeVolunteer('submission', commDeptId);
      const failedSubmission = await client.post('/api/v1/volunteers/department-corrections', { requestedDepartmentId: csDeptId }, signAccessToken(first.user.id, first.user.token_version));
      expect(failedSubmission.status).toBe(500);
      expect((await db.query('SELECT id FROM department_correction_requests WHERE volunteer_id=$1', [first.volunteerId])).rows).toHaveLength(0);

    } finally {
      await db.query('DROP TRIGGER fail_test_correction_notice ON notifications');
      await db.query('DROP FUNCTION fail_test_correction_notice()');
    }

    const approvalVolunteer = await makeVolunteer('approval', csDeptId);
    const approvalRequest = await client.post('/api/v1/volunteers/department-corrections', { requestedDepartmentId: commDeptId }, signAccessToken(approvalVolunteer.user.id, approvalVolunteer.user.token_version));
    expect(approvalRequest.status).toBe(201);
    await db.query(`CREATE FUNCTION fail_test_correction_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title = 'Department correction approved' THEN RAISE EXCEPTION 'simulated notification failure'; END IF; RETURN NEW; END $$`);
    await db.query('CREATE TRIGGER fail_test_correction_notice BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION fail_test_correction_notice()');
    try {
      const receivingLeader = await client.post('/api/v1/users', {
        email: `correction-notification-leader-${stamp}@example.test`, fullName: 'Notification Leader', password: 'Password@123',
        roleCode: 'DEPARTMENT_LEADER', departmentId: commDeptId,
      }, superAdminToken);
      const login = await client.post('/api/v1/auth/login', { email: `correction-notification-leader-${stamp}@example.test`, password: 'Password@123' });
      const failedDecision = await client.post(`/api/v1/volunteers/department-corrections/${approvalRequest.body.data.id}/decision`, { decision: 'APPROVED' }, login.body.data.accessToken);
      expect(failedDecision.status).toBe(500);
      expect((await db.query<{ status: string }>('SELECT status FROM department_correction_requests WHERE id=$1', [approvalRequest.body.data.id])).rows[0].status).toBe('PENDING');
      expect((await db.query<{ department_id: string }>('SELECT department_id FROM volunteers WHERE id=$1', [approvalVolunteer.volunteerId])).rows[0].department_id).toBe(csDeptId);
      expect(receivingLeader.status).toBe(201);
    } finally {
      await db.query('DROP TRIGGER fail_test_correction_notice ON notifications');
      await db.query('DROP FUNCTION fail_test_correction_notice()');
    }

    const inactiveVolunteer = await makeVolunteer('inactive', commDeptId);
    const pending = await client.post('/api/v1/volunteers/department-corrections', { requestedDepartmentId: newDept.rows[0].id }, signAccessToken(inactiveVolunteer.user.id, inactiveVolunteer.user.token_version));
    expect(pending.status).toBe(201);
    await db.query(`CREATE FUNCTION fail_test_correction_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title = 'Department correction closed' THEN RAISE EXCEPTION 'simulated notification failure'; END IF; RETURN NEW; END $$`);
    await db.query('CREATE TRIGGER fail_test_correction_notice BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION fail_test_correction_notice()');
    try {
      const failedDeactivation = await client.patch(`/api/v1/departments/${newDept.rows[0].id}`, { status: 'INACTIVE' }, superAdminToken);
      expect(failedDeactivation.status).toBe(500);
      expect((await db.query<{ status: string }>('SELECT status FROM departments WHERE id=$1', [newDept.rows[0].id])).rows[0].status).toBe('ACTIVE');
      expect((await db.query<{ status: string }>('SELECT status FROM department_correction_requests WHERE id=$1', [pending.body.data.id])).rows[0].status).toBe('PENDING');
    } finally {
      await db.query('DROP TRIGGER fail_test_correction_notice ON notifications');
      await db.query('DROP FUNCTION fail_test_correction_notice()');
    }
    expect((await client.patch(`/api/v1/departments/${newDept.rows[0].id}`, { status: 'INACTIVE' }, superAdminToken)).status).toBe(200);
    expect((await db.query<{ status: string; decision_message: string }>('SELECT status, decision_message FROM department_correction_requests WHERE id=$1', [pending.body.data.id])).rows[0])
      .toMatchObject({ status: 'REJECTED', decision_message: 'The receiving department was deactivated.' });
  });

  it('8b2. Permanent deletion removes login, volunteer profile, exclusively owned records and private files', async () => {
    const stamp = Date.now();
    const created = await client.post('/api/v1/users', {
      email: `governance-${stamp}@example.test`, fullName: 'Governance Test Staff', password: 'Password@123',
      roleCode: 'DEPARTMENT_ADMIN', departmentId: commDeptId,
    }, superAdminToken);
    expect(created.status).toBe(201);
    const staffId = created.body.data.id as string;
    const initialVersion = await db.query<{ token_version: number }>('SELECT token_version FROM users WHERE id = $1', [staffId]);

    expect((await client.patch(`/api/v1/users/${staffId}`, { status: 'SUSPENDED' }, superAdminToken)).status).toBe(200);
    expect((await db.query<{ status: string }>('SELECT status FROM users WHERE id = $1', [staffId])).rows[0].status).toBe('SUSPENDED');
    expect((await client.patch(`/api/v1/users/${staffId}`, { status: 'ACTIVE' }, superAdminToken)).status).toBe(200);
    const revoke = await client.patch(`/api/v1/users/${staffId}`, { invalidateSessions: true }, superAdminToken);
    expect(revoke.status).toBe(200);
    const revokedVersion = await db.query<{ token_version: number }>('SELECT token_version FROM users WHERE id = $1', [staffId]);
    expect(revokedVersion.rows[0].token_version).toBeGreaterThan(initialVersion.rows[0].token_version);
    const staffDeleted = await client.delete(`/api/v1/users/${staffId}`, superAdminToken);
    expect(staffDeleted.status).toBe(200);
    const duplicateStaffDelete = await client.delete(`/api/v1/users/${staffId}`, superAdminToken);
    expect(duplicateStaffDelete.status).toBe(200);
    expect(duplicateStaffDelete.body.data).toMatchObject({ operationId: staffDeleted.body.data.operationId, deleted: true, alreadyCompleted: true });

    const coordinator = await client.post('/api/v1/users', {
      email: `governance-coordinator-${stamp}@example.test`, fullName: 'Linked Coordinator', password: 'Password@123',
      roleCode: 'DEPARTMENT_ADMIN', departmentId: commDeptId,
    }, superAdminToken);
    expect(coordinator.status).toBe(201);
    const linkedCard = await client.post('/api/v1/convenors', {
      departmentId: commDeptId, userId: coordinator.body.data.id, name: 'Untrusted', designation: 'Untrusted', phone: '555-0177', sortOrder: 19,
    }, superAdminToken);
    expect(linkedCard.status).toBe(201);
    const coordinatedEvent = await db.query<{ id: string }>('SELECT id FROM events ORDER BY event_date LIMIT 1');
    const coordinatorAssignment = await db.query<{ id: string }>(
      'INSERT INTO event_coordinators (event_id, user_id) VALUES ($1, $2) RETURNING id',
      [coordinatedEvent.rows[0].id, coordinator.body.data.id],
    );
    const sharedDocBytes = Buffer.from('disposable shared event document');
    const sharedDocKey = `events/${randomUUID()}`;
    const sharedDocHash = sha256Hex(sharedDocBytes);
    await deletionStorageService.put(sharedDocKey, sharedDocBytes, 'application/pdf', sharedDocHash);
    const sharedDoc = await db.query<{ id: string }>(
      `INSERT INTO uploaded_files (original_name,stored_name,mime_type,size_bytes,storage_path,entity_type,entity_id,uploaded_by,storage_provider,storage_key,sha256,storage_status)
       VALUES ('shared-event-document.pdf',$1,'application/pdf',$2,$3,'event_documentation',$4,$5,'local',$6,$7,'READY') RETURNING id`,
      [`${randomUUID()}.pdf`, sharedDocBytes.length, `object://local/${sharedDocKey}`, coordinatedEvent.rows[0].id,
        coordinator.body.data.id, sharedDocKey, sharedDocHash],
    );
    expect((await client.delete(`/api/v1/users/${coordinator.body.data.id}`, superAdminToken)).status).toBe(200);
    const preservedCard = await db.query<{ user_id: string | null; name: string; phone: string | null; sort_order: number }>(
      'SELECT user_id, name, phone, sort_order FROM department_convenors WHERE id = $1', [linkedCard.body.data.id],
    );
    expect(preservedCard.rows[0]).toEqual({ user_id: null, name: 'Linked Coordinator', phone: '555-0177', sort_order: 19 });
    expect((await db.query('SELECT id FROM event_coordinators WHERE id = $1', [coordinatorAssignment.rows[0].id])).rows).toHaveLength(0);
    expect((await db.query<{ uploaded_by: string | null }>('SELECT uploaded_by FROM uploaded_files WHERE id=$1', [sharedDoc.rows[0].id])).rows[0].uploaded_by).toBeNull();
    expect(await deletionStorageService.get(sharedDocKey)).toEqual(sharedDocBytes);

    const rollbackAccount = await client.post('/api/v1/users', {
      email: `governance-rollback-${stamp}@example.test`, fullName: 'Deletion Rollback Test', password: 'Password@123',
      roleCode: 'DEPARTMENT_ADMIN', departmentId: commDeptId,
    }, superAdminToken);
    expect(rollbackAccount.status).toBe(201);
    const rollbackFileBytes = Buffer.from('must remain until the deletion transaction is eligible');
    const rollbackFileKey = `events/${randomUUID()}`;
    await deletionStorageService.put(rollbackFileKey, rollbackFileBytes, 'application/octet-stream', sha256Hex(rollbackFileBytes));
    const rollbackFile = await db.query<{ id: string }>(
      `INSERT INTO uploaded_files (original_name,stored_name,mime_type,size_bytes,storage_path,entity_type,uploaded_by,storage_provider,storage_key,sha256,storage_status)
       VALUES ('rollback-private.bin',$1,'application/octet-stream',$2,$3,'private_upload',$4,'local',$5,$6,'READY') RETURNING id`,
      [`${randomUUID()}.bin`, rollbackFileBytes.length, `object://local/${rollbackFileKey}`, rollbackAccount.body.data.id, rollbackFileKey, sha256Hex(rollbackFileBytes)],
    );
    const rollbackCard = await client.post('/api/v1/convenors', {
      departmentId: commDeptId, userId: rollbackAccount.body.data.id,
      name: 'Rollback Contact', designation: 'Department Leader', phone: '555-0166', sortOrder: 20,
    }, superAdminToken);
    expect(rollbackCard.status).toBe(201);
    await db.query('CREATE TABLE account_deletion_test_restrict (user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT)');
    await db.query('INSERT INTO account_deletion_test_restrict (user_id) VALUES ($1)', [rollbackAccount.body.data.id]);
    const rollbackEvent = await db.query<{ id: string }>('SELECT id FROM events ORDER BY event_date LIMIT 1');
    const rollbackCoordinator = await db.query<{ id: string }>(
      'INSERT INTO event_coordinators (event_id, user_id) VALUES ($1, $2) RETURNING id',
      [rollbackEvent.rows[0].id, rollbackAccount.body.data.id],
    );
    const rollbackBefore = await db.query<{ status: string; token_version: number; password_hash: string }>(
      'SELECT status, token_version, password_hash FROM users WHERE id = $1', [rollbackAccount.body.data.id],
    );
    try {
      const failedDeletion = await client.delete(`/api/v1/users/${rollbackAccount.body.data.id}`, superAdminToken);
      expect(failedDeletion.status).toBe(409);
      expect(failedDeletion.body.error.code).toBe('USER_HAS_RESTRICTIVE_DEPENDENCIES');
      expect((await db.query<{ status: string; token_version: number; password_hash: string }>(
        'SELECT status, token_version, password_hash FROM users WHERE id = $1', [rollbackAccount.body.data.id],
      )).rows[0]).toMatchObject({ status: rollbackBefore.rows[0].status, password_hash: rollbackBefore.rows[0].password_hash });
      expect((await db.query<{ token_version: number }>('SELECT token_version FROM users WHERE id=$1', [rollbackAccount.body.data.id])).rows[0].token_version).toBe(rollbackBefore.rows[0].token_version);
      expect((await db.query<{ user_id: string | null }>('SELECT user_id FROM department_convenors WHERE id = $1', [rollbackCard.body.data.id])).rows[0].user_id).toBe(rollbackAccount.body.data.id);
      expect((await db.query<{ is_active: boolean }>('SELECT is_active FROM department_assignments WHERE user_id = $1', [rollbackAccount.body.data.id])).rows[0].is_active).toBe(true);
      expect((await db.query<{ user_id: string | null }>('SELECT user_id FROM event_coordinators WHERE id = $1', [rollbackCoordinator.rows[0].id])).rows[0].user_id).toBe(rollbackAccount.body.data.id);
      expect((await db.query('SELECT id FROM audit_logs WHERE action = \'USER_PERMANENTLY_DELETED\' AND entity_id = $1', [rollbackAccount.body.data.id])).rows).toHaveLength(0);
      expect((await db.query('SELECT id FROM account_deletion_jobs WHERE target_user_id=$1', [rollbackAccount.body.data.id])).rows).toHaveLength(0);
      expect((await db.query('SELECT id FROM uploaded_files WHERE id=$1', [rollbackFile.rows[0].id])).rows).toHaveLength(1);
      expect(await deletionStorageService.get(rollbackFileKey)).toEqual(rollbackFileBytes);
    } finally {
      await db.query('DROP TABLE account_deletion_test_restrict');
      const resumed = await client.delete(`/api/v1/users/${rollbackAccount.body.data.id}`, superAdminToken);
      expect(resumed.status).toBe(200);
      expect((await db.query('SELECT id FROM users WHERE id=$1', [rollbackAccount.body.data.id])).rows).toHaveLength(0);
      expect((await db.query('SELECT id FROM uploaded_files WHERE id=$1', [rollbackFile.rows[0].id])).rows).toHaveLength(0);
      await expect(deletionStorageService.get(rollbackFileKey)).rejects.toThrow();
      expect((await db.query<{ user_id: string | null }>('SELECT user_id FROM department_convenors WHERE id=$1', [rollbackCard.body.data.id])).rows[0].user_id).toBeNull();
      expect((await db.query('SELECT id FROM event_coordinators WHERE id=$1', [rollbackCoordinator.rows[0].id])).rows).toHaveLength(0);
    }

    const volunteerRole = await db.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'VOLUNTEER'`);
    const volunteerUser = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ($1, 'test-hash', 'No History Volunteer', $2) RETURNING id`,
      [`governance-volunteer-${stamp}@example.test`, volunteerRole.rows[0].id],
    );
    const noHistoryProfile = await db.query<{ id: string }>(
      `INSERT INTO volunteers (user_id, full_name, registration_number, department_id, course, batch_id, current_semester_id, email, mobile_number, qr_token)
       VALUES ($1, 'No History Volunteer', $2, $3, 'BCA', $4, $5, $6, '9000000177', $7) RETURNING id`,
      [volunteerUser.rows[0].id, `GV${stamp}`, csDeptId, batch2026Id, sem1Id, `governance-volunteer-${stamp}@example.test`, `governance-qr-${stamp}`],
    );
    const historySlot = await db.query<{ id: string; event_id: string }>(
      `SELECT bs.id, ar.event_id FROM batch_semesters bs
       JOIN attendance_records ar ON ar.batch_semester_id = bs.id
       WHERE bs.batch_id = $1 ORDER BY ar.marked_at LIMIT 1`, [batch2026Id],
    );
    expect(historySlot.rows[0]).toBeDefined();
    await db.query(
      `INSERT INTO academic_enrollments (volunteer_id, batch_id, semester_id, batch_semester_id, status)
       VALUES ($1, $2, $3, $4, 'COMPLETED')`,
      [noHistoryProfile.rows[0].id, batch2026Id, sem1Id, historySlot.rows[0].id],
    );
    const eventParticipant = await db.query<{ id: string }>(
      `INSERT INTO event_participants (event_id, volunteer_id, registration_status)
       VALUES ($1, $2, 'REGISTERED') RETURNING id`, [historySlot.rows[0].event_id, noHistoryProfile.rows[0].id],
    );
    const retainedAttendance = await db.query<{ id: string }>(
      `INSERT INTO attendance_records (event_id, volunteer_id, batch_semester_id, method, status, marked_by)
       VALUES ($1, $2, $3, 'MANUAL', 'PRESENT', $4) RETURNING id`,
      [historySlot.rows[0].event_id, noHistoryProfile.rows[0].id, historySlot.rows[0].id, volunteerUser.rows[0].id],
    );
    await db.query(
      `INSERT INTO attendance_audit_logs (attendance_record_id, event_id, volunteer_id, action, new_status, reason, performed_by)
       VALUES ($1, $2, $3, 'MARKED_MANUAL', 'PRESENT', 'retained test history', $4)`,
      [retainedAttendance.rows[0].id, historySlot.rows[0].event_id, noHistoryProfile.rows[0].id, volunteerUser.rows[0].id],
    );
    await db.query(
      `INSERT INTO volunteer_activities (volunteer_id, event_id, batch_semester_id, attendance_id)
       VALUES ($1, $2, $3, $4)`,
      [noHistoryProfile.rows[0].id, historySlot.rows[0].event_id, historySlot.rows[0].id, retainedAttendance.rows[0].id],
    );
    await db.query(
      `INSERT INTO eligibility_records (volunteer_id, batch_semester_id, status, is_snapshot, snapshot_reason)
       VALUES ($1, $2, 'ELIGIBLE', TRUE, 'retained test history')`, [noHistoryProfile.rows[0].id, historySlot.rows[0].id],
    );
    const accountOwnedAudit = await db.query<{ id: string }>(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id)
       VALUES ($1, 'DISPOSABLE_ACCOUNT_ACTION', 'event', $2) RETURNING id`,
      [volunteerUser.rows[0].id, historySlot.rows[0].event_id],
    );
    const privateBytes = Buffer.from('disposable account-owned document');
    const privateKey = `events/${randomUUID()}`;
    await deletionStorageService.put(privateKey, privateBytes, 'application/octet-stream', sha256Hex(privateBytes));
    const privateFile = await db.query<{ id: string }>(
      `INSERT INTO uploaded_files (original_name, stored_name, mime_type, size_bytes, storage_path, entity_type, uploaded_by, storage_provider, storage_key, sha256, storage_status)
       VALUES ('disposable-private.bin', $1, 'application/octet-stream', $2, $3, 'private_upload', $4, 'local', $5, $6, 'READY') RETURNING id`,
      [`${randomUUID()}.bin`, privateBytes.length, `object://local/${privateKey}`, volunteerUser.rows[0].id, privateKey, sha256Hex(privateBytes)],
    );
    const linkedVolunteerCard = await db.query<{ id: string }>(
      `INSERT INTO department_convenors (department_id, user_id, name, designation, phone, sort_order)
       VALUES ($1, $2, 'Preserved Contact Name', 'Department Leader', '555-0188', 31) RETURNING id`,
      [csDeptId, volunteerUser.rows[0].id],
    );
    const application = await db.query<{ id: string }>(
      `INSERT INTO volunteer_applications (
         full_name, date_of_birth, gender, registration_number, department_id, course, batch_id,
         batch_semester_id, email, mobile_number, password_hash, status, volunteer_id
       ) VALUES ('Applicant Private Name', '2004-01-02', 'FEMALE', $1, $2, 'BCA', $3,
         $4, $5, '9000000178', 'test-password-hash', 'APPROVED', $6) RETURNING id`,
      [`APP-${stamp}`, csDeptId, batch2026Id, historySlot.rows[0].id, `applicant-${stamp}@example.test`, noHistoryProfile.rows[0].id],
    );
    const applicationNote = `sensitive note ${stamp}`;
    await db.query(
      `INSERT INTO volunteer_application_history (application_id, actor_user_id, action, note)
       VALUES ($1, $2, 'APPROVED', $3)`, [application.rows[0].id, volunteerUser.rows[0].id, applicationNote],
    );
    const pendingCorrection = await db.query<{ id: string }>(
      `INSERT INTO department_correction_requests (volunteer_id, current_department_id, requested_department_id)
       VALUES ($1, $2, $3) RETURNING id`, [noHistoryProfile.rows[0].id, csDeptId, commDeptId],
    );
    const volunteerTokenVersion = await db.query<{ token_version: number }>('SELECT token_version FROM users WHERE id = $1', [volunteerUser.rows[0].id]);
    const priorVolunteerAccess = signAccessToken(volunteerUser.rows[0].id, volunteerTokenVersion.rows[0].token_version);
    const priorVolunteerRefresh = `yrc_refresh_token=${signRefreshToken(volunteerUser.rows[0].id, volunteerTokenVersion.rows[0].token_version)}`;
    expect((await client.delete(`/api/v1/users/${volunteerUser.rows[0].id}`, superAdminToken)).status).toBe(200);
    expect((await client.get('/api/v1/auth/me', priorVolunteerAccess)).status).toBe(401);
    const rejectedVolunteerRefresh = await client.post('/api/v1/auth/refresh', {}, undefined, { cookie: priorVolunteerRefresh });
    expect(rejectedVolunteerRefresh.status).toBe(401);
    expect(rejectedVolunteerRefresh.body.error.code).toBe('SESSION_REVOKED');
    expect((await db.query('SELECT id FROM users WHERE id = $1', [volunteerUser.rows[0].id])).rows).toHaveLength(0);
    expect((await db.query(
      `SELECT id FROM audit_logs
       WHERE entity_type = 'user' AND entity_id = $1 AND action = 'USER_PERMANENTLY_DELETED'`,
      [volunteerUser.rows[0].id],
    )).rows).toHaveLength(1);
    expect((await db.query(
      `SELECT id FROM audit_logs
       WHERE entity_type = 'user' AND entity_id = $1 AND action = 'USER_SUSPENDED_FOR_RETAINED_RECORDS'`,
      [volunteerUser.rows[0].id],
    )).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM volunteers WHERE id = $1 OR user_id = $2', [noHistoryProfile.rows[0].id, volunteerUser.rows[0].id])).rows).toHaveLength(0);
    const deletedHistoryCounts = await db.query<{ enrollments: number; participants: number; attendance: number; audit: number; activities: number; eligibility: number }>(
      `SELECT (SELECT COUNT(*)::int FROM academic_enrollments WHERE volunteer_id = $1) AS enrollments,
              (SELECT COUNT(*)::int FROM event_participants WHERE id = $2) AS participants,
              (SELECT COUNT(*)::int FROM attendance_records WHERE id = $3) AS attendance,
              (SELECT COUNT(*)::int FROM attendance_audit_logs WHERE attendance_record_id = $3) AS audit,
              (SELECT COUNT(*)::int FROM volunteer_activities WHERE attendance_id = $3) AS activities,
              (SELECT COUNT(*)::int FROM eligibility_records WHERE volunteer_id = $1) AS eligibility`,
      [noHistoryProfile.rows[0].id, eventParticipant.rows[0].id, retainedAttendance.rows[0].id],
    );
    expect(deletedHistoryCounts.rows[0]).toEqual({ enrollments: 0, participants: 0, attendance: 0, audit: 0, activities: 0, eligibility: 0 });
    expect((await db.query('SELECT id FROM audit_logs WHERE id=$1', [accountOwnedAudit.rows[0].id])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM uploaded_files WHERE id = $1', [privateFile.rows[0].id])).rows).toHaveLength(0);
    await expect(deletionStorageService.get(privateKey)).rejects.toThrow();
    expect((await db.query('SELECT id FROM volunteer_applications WHERE id = $1', [application.rows[0].id])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM volunteer_application_history WHERE application_id = $1', [application.rows[0].id])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM department_correction_requests WHERE id=$1', [pendingCorrection.rows[0].id])).rows).toHaveLength(0);
    expect((await db.query<{ user_id: string | null; name: string; phone: string | null }>('SELECT user_id, name, phone FROM department_convenors WHERE id = $1', [linkedVolunteerCard.rows[0].id])).rows[0]).toEqual({ user_id: null, name: 'Preserved Contact Name', phone: '555-0188' });
    const deletedProfileDetail = await client.get(`/api/v1/volunteers/${noHistoryProfile.rows[0].id}`, superAdminToken);
    expect(deletedProfileDetail.status).toBe(404);

    const noCredentialApplication = await db.query<{ id: string }>(
      `INSERT INTO volunteer_applications (
         full_name, date_of_birth, registration_number, department_id, course, batch_id,
         batch_semester_id, email, mobile_number, password_hash
       ) VALUES ('No Credential Applicant', '2004-01-03', $1, $2, 'BCA', $3, $4, $5, '9000000180', NULL) RETURNING id`,
      [`NOHASH-${stamp}`, csDeptId, batch2026Id, historySlot.rows[0].id, `nohash-${stamp}@example.test`],
    );
    const unsafeApproval = await client.post(
      `/api/v1/volunteers/registrations/${noCredentialApplication.rows[0].id}/decision`,
      { action: 'approve' },
      superAdminToken,
    );
    expect(unsafeApproval.status).toBe(409);
    expect(unsafeApproval.body.error.code).toBe('APPLICATION_CREDENTIAL_MISSING');

    const changedRoleVolunteer = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ($1, 'test-hash', 'Changed Role Volunteer', $2) RETURNING id`,
      [`governance-role-changed-${stamp}@example.test`, volunteerRole.rows[0].id],
    );
    await db.query(
      `INSERT INTO volunteers (user_id, full_name, registration_number, department_id, course, batch_id, current_semester_id, email, mobile_number, qr_token)
       VALUES ($1, 'Changed Role Volunteer', $2, $3, 'BCA', $4, $5, $6, '9000000178', $7)`,
      [changedRoleVolunteer.rows[0].id, `GR${stamp}`, csDeptId, batch2026Id, sem1Id, `governance-role-changed-${stamp}@example.test`, `governance-role-changed-qr-${stamp}`],
    );
    const departmentLeaderRole = await db.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'DEPARTMENT_LEADER'`);
    await db.query('UPDATE users SET role_id = $1 WHERE id = $2', [departmentLeaderRole.rows[0].id, changedRoleVolunteer.rows[0].id]);
    expect((await client.delete(`/api/v1/users/${changedRoleVolunteer.rows[0].id}`, superAdminToken)).status).toBe(200);
    expect((await db.query('SELECT id FROM volunteers WHERE user_id = $1', [changedRoleVolunteer.rows[0].id])).rows).toHaveLength(0);

    const self = await client.get('/api/v1/auth/me', superAdminToken);
    expect((await client.delete(`/api/v1/users/${self.body.data.user.id}`, superAdminToken)).status).toBe(400);

    const actor = await client.post('/api/v1/users', {
      email: `governance-actor-${stamp}@example.test`, fullName: 'Governance Test Actor', password: 'Password@123',
      roleCode: 'DEPARTMENT_ADMIN', departmentId: commDeptId,
    }, superAdminToken);
    expect(actor.status).toBe(201);
    const actorLogin = await client.post('/api/v1/auth/login', { email: `governance-actor-${stamp}@example.test`, password: 'Password@123' });
    expect(actorLogin.status).toBe(200);
    const activeSuperAdmin = await db.query<{ id: string }>(`SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.code = 'SUPER_ADMIN' AND u.status = 'ACTIVE'`);
    expect(activeSuperAdmin.rows).toHaveLength(1);
    const superAdminRole = await db.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'SUPER_ADMIN'`);
    await db.query(
      `INSERT INTO department_assignments (user_id, department_id, role_id, is_active, assigned_by)
       VALUES ($1, $2, $3, TRUE, $4)`,
      [activeSuperAdmin.rows[0].id, commDeptId, superAdminRole.rows[0].id, actor.body.data.id],
    );
    const targetFixtureScope = await db.query<{ department_id: string }>(
      'SELECT department_id FROM department_assignments WHERE user_id = $1 AND is_active = TRUE', [activeSuperAdmin.rows[0].id],
    );
    const actorRole = await db.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'DEPARTMENT_ADMIN'`);
    for (const { department_id } of targetFixtureScope.rows) {
      if (department_id === commDeptId) continue;
      await db.query(
        `INSERT INTO department_assignments (user_id, department_id, role_id, is_active, assigned_by)
         VALUES ($1, $2, $3, TRUE, $4)`,
        [actor.body.data.id, department_id, actorRole.rows[0].id, actor.body.data.id],
      );
    }
    try {
      const lastAdminDelete = await client.delete(`/api/v1/users/${activeSuperAdmin.rows[0].id}`, actorLogin.body.data.accessToken);
      expect(lastAdminDelete.status).toBe(409);
      expect(lastAdminDelete.body.error.code).toBe('LAST_ACTIVE_SUPER_ADMIN');
    } finally {
      await db.query('DELETE FROM department_assignments WHERE user_id = $1 AND department_id = $2', [activeSuperAdmin.rows[0].id, commDeptId]);
    }
    expect((await client.delete(`/api/v1/users/${actor.body.data.id}`, superAdminToken)).status).toBe(200);


  });

  it('8b2a. Permanent deletion removes owned legacy certificates and preserves only shared certificate files', async () => {
    const stamp = Date.now();
    const certificateBatchSemester = await db.query<{ id: string }>(
      'SELECT id FROM batch_semesters WHERE batch_id = $1 AND semester_id = $2 LIMIT 1',
      [batch2026Id, sem1Id],
    );
    const volunteerRole = await db.query<{ id: string }>("SELECT id FROM roles WHERE code = 'VOLUNTEER'");
    const deletedUser = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ($1, 'test-hash', 'Certificate Cleanup Fixture', $2) RETURNING id`,
      [`certificate-delete-${stamp}@example.test`, volunteerRole.rows[0].id],
    );
    const deletedVolunteer = await db.query<{ id: string }>(
      `INSERT INTO volunteers (user_id, full_name, registration_number, department_id, course, batch_id, current_semester_id, email, mobile_number, qr_token)
       VALUES ($1, 'Certificate Cleanup Fixture', $2, $3, 'BCA', $4, $5, $6, '9000000111', $7) RETURNING id`,
      [deletedUser.rows[0].id, `CERTDEL${stamp}`, csDeptId, batch2026Id, sem1Id, `certificate-delete-${stamp}@example.test`, `certificate-delete-qr-${stamp}`],
    );
    const otherUser = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ($1, 'test-hash', 'Other Certificate Owner', $2) RETURNING id`,
      [`certificate-other-${stamp}@example.test`, volunteerRole.rows[0].id],
    );
    const otherVolunteer = await db.query<{ id: string }>(
      `INSERT INTO volunteers (user_id, full_name, registration_number, department_id, course, batch_id, current_semester_id, email, mobile_number, qr_token)
       VALUES ($1, 'Other Certificate Owner', $2, $3, 'BCA', $4, $5, $6, '9000000112', $7) RETURNING id`,
      [otherUser.rows[0].id, `CERTOTHER${stamp}`, csDeptId, batch2026Id, sem1Id, `certificate-other-${stamp}@example.test`, `certificate-other-qr-${stamp}`],
    );
    const addCertificateFile = async (label: string, volunteerIds: Array<string | null>) => {
      const bytes = Buffer.from(`disposable ${label} certificate bytes`);
      const key = `events/${randomUUID()}`;
      const digest = sha256Hex(bytes);
      await deletionStorageService.put(key, bytes, 'application/octet-stream', digest);
      const file = await db.query<{ id: string }>(
        `INSERT INTO uploaded_files (original_name, stored_name, mime_type, size_bytes, storage_path, entity_type, uploaded_by, storage_provider, storage_key, sha256, storage_status)
         VALUES ($1, $2, 'application/octet-stream', $3, $4, 'certificate', $5, 'local', $6, $7, 'READY') RETURNING id`,
        [`${label}.bin`, `${randomUUID()}.bin`, bytes.length, `object://local/${key}`, deletedUser.rows[0].id, key, digest],
      );
      const certificates: Array<{ id: string }> = [];
      for (const volunteerId of volunteerIds) {
        const certificate = await db.query<{ id: string }>(
          `INSERT INTO certificates (volunteer_id, batch_semester_id, title, file_id, file_url)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [volunteerId, certificateBatchSemester.rows[0].id, label, file.rows[0].id, `object://local/${key}`],
        );
        certificates.push(certificate.rows[0]);
      }
      return { fileId: file.rows[0].id, key, bytes, certificates };
    };
    const ownedCertificate = await addCertificateFile('owned-certificate', [deletedVolunteer.rows[0].id]);
    const sharedCertificate = await addCertificateFile('shared-certificate', [deletedVolunteer.rows[0].id, otherVolunteer.rows[0].id]);
    const unassignedCertificate = await addCertificateFile('unassigned-certificate', [null]);
    const notice = await db.query<{ volunteer_id: string }>(
      `INSERT INTO volunteer_department_migration_notices (volunteer_id, previous_department_code, previous_department_name)
       VALUES ($1, 'OLD', 'Old Department') RETURNING volunteer_id`,
      [deletedVolunteer.rows[0].id],
    );
    const otherApplication = await db.query<{ id: string }>(
      `INSERT INTO volunteer_applications (
         full_name, date_of_birth, gender, registration_number, department_id, course, batch_id,
         batch_semester_id, email, mobile_number, password_hash, status, volunteer_id
       ) VALUES ('Other Volunteer Applicant', '2004-01-02', 'FEMALE', $1, $2, 'BCA', $3, $4, $5, '9000000113', 'test-hash', 'APPROVED', $6)
       RETURNING id`,
      [`APP-CERT-${stamp}`, csDeptId, batch2026Id, certificateBatchSemester.rows[0].id, `other-app-${stamp}@example.test`, otherVolunteer.rows[0].id],
    );
    const actedHistory = await db.query<{ id: string }>(
      `INSERT INTO volunteer_application_history (application_id, actor_user_id, action, note)
       VALUES ($1, $2, 'APPROVED', 'Actor history must be removed') RETURNING id`,
      [otherApplication.rows[0].id, deletedUser.rows[0].id],
    );

    const deletion = await client.delete(`/api/v1/users/${deletedUser.rows[0].id}`, superAdminToken);
    expect(deletion.status, JSON.stringify(deletion.body)).toBe(200);
    expect((await db.query('SELECT id FROM certificates WHERE id = $1 OR id = $2', [
      ownedCertificate.certificates[0].id, sharedCertificate.certificates[0].id,
    ])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM certificates WHERE id = $1 AND volunteer_id = $2', [
      sharedCertificate.certificates[1].id, otherVolunteer.rows[0].id,
    ])).rows).toHaveLength(1);
    expect((await db.query('SELECT id FROM certificates WHERE id = $1 AND volunteer_id IS NULL', [
      unassignedCertificate.certificates[0].id,
    ])).rows).toHaveLength(1);
    expect((await db.query('SELECT volunteer_id FROM volunteer_department_migration_notices WHERE volunteer_id = $1', [
      notice.rows[0].volunteer_id,
    ])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM volunteer_application_history WHERE id = $1', [actedHistory.rows[0].id])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM volunteer_applications WHERE id = $1', [otherApplication.rows[0].id])).rows).toHaveLength(1);
    expect((await db.query('SELECT id FROM volunteers WHERE id = $1', [otherVolunteer.rows[0].id])).rows).toHaveLength(1);

    expect((await db.query('SELECT id FROM uploaded_files WHERE id = $1', [ownedCertificate.fileId])).rows).toHaveLength(0);
    await expect(deletionStorageService.get(ownedCertificate.key)).rejects.toThrow();
    for (const shared of [sharedCertificate, unassignedCertificate]) {
      expect((await db.query('SELECT uploaded_by FROM uploaded_files WHERE id = $1', [shared.fileId])).rows[0].uploaded_by).toBeNull();
      expect(await deletionStorageService.get(shared.key)).toEqual(shared.bytes);
      expect((await db.query<{ disposition: string; state: string; preserve_reason: string }>(
        'SELECT disposition, state, preserve_reason FROM account_deletion_file_manifest WHERE job_id = $1 AND file_id = $2',
        [deletion.body.data.operationId, shared.fileId],
      )).rows[0]).toEqual({ disposition: 'PRESERVE', state: 'PRESERVED', preserve_reason: 'SHARED_CERTIFICATE_REFERENCE' });
    }
    expect((await db.query<{ disposition: string; state: string }>(
      'SELECT disposition, state FROM account_deletion_file_manifest WHERE job_id = $1 AND file_id = $2',
      [deletion.body.data.operationId, ownedCertificate.fileId],
    )).rows[0]).toEqual({ disposition: 'DELETE', state: 'DELETED' });
  });

  it('8b2b. Late deletion manifests preserve certificate files still referenced by another volunteer', async () => {
    const stamp = Date.now();
    const certificateBatchSemester = await db.query<{ id: string }>(
      'SELECT id FROM batch_semesters WHERE batch_id = $1 AND semester_id = $2 LIMIT 1',
      [batch2026Id, sem1Id],
    );
    const volunteerRole = await db.query<{ id: string }>("SELECT id FROM roles WHERE code = 'VOLUNTEER'");
    const deletedUser = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ($1, 'test-hash', 'Late Certificate Cleanup Fixture', $2) RETURNING id`,
      [`late-certificate-delete-${stamp}@example.test`, volunteerRole.rows[0].id],
    );
    const deletedVolunteer = await db.query<{ id: string }>(
      `INSERT INTO volunteers (user_id, full_name, registration_number, department_id, course, batch_id, current_semester_id, email, mobile_number, qr_token)
       VALUES ($1, 'Late Certificate Cleanup Fixture', $2, $3, 'BCA', $4, $5, $6, '9000000114', $7) RETURNING id`,
      [deletedUser.rows[0].id, `LATECERT${stamp}`, csDeptId, batch2026Id, sem1Id, `late-certificate-delete-${stamp}@example.test`, `late-certificate-delete-qr-${stamp}`],
    );
    const otherUser = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ($1, 'test-hash', 'Late Other Certificate Owner', $2) RETURNING id`,
      [`late-certificate-other-${stamp}@example.test`, volunteerRole.rows[0].id],
    );
    const otherVolunteer = await db.query<{ id: string }>(
      `INSERT INTO volunteers (user_id, full_name, registration_number, department_id, course, batch_id, current_semester_id, email, mobile_number, qr_token)
       VALUES ($1, 'Late Other Certificate Owner', $2, $3, 'BCA', $4, $5, $6, '9000000115', $7) RETURNING id`,
      [otherUser.rows[0].id, `LATEOTHER${stamp}`, csDeptId, batch2026Id, sem1Id, `late-certificate-other-${stamp}@example.test`, `late-certificate-other-qr-${stamp}`],
    );
    const addCertificateFile = async (label: string, volunteerIds: string[]) => {
      const bytes = Buffer.from(`disposable late ${label} certificate bytes`);
      const key = `events/${randomUUID()}`;
      const digest = sha256Hex(bytes);
      await deletionStorageService.put(key, bytes, 'application/octet-stream', digest);
      const file = await db.query<{ id: string }>(
        `INSERT INTO uploaded_files (original_name, stored_name, mime_type, size_bytes, storage_path, entity_type, uploaded_by, storage_provider, storage_key, sha256, storage_status)
         VALUES ($1, $2, 'application/octet-stream', $3, $4, 'certificate', $5, 'local', $6, $7, 'READY') RETURNING id`,
        [`late-${label}.bin`, `${randomUUID()}.bin`, bytes.length, `object://local/${key}`, deletedUser.rows[0].id, key, digest],
      );
      const certificates: Array<{ id: string }> = [];
      for (const volunteerId of volunteerIds) {
        const certificate = await db.query<{ id: string }>(
          `INSERT INTO certificates (volunteer_id, batch_semester_id, title, file_id, file_url)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [volunteerId, certificateBatchSemester.rows[0].id, `Late ${label}`, file.rows[0].id, `object://local/${key}`],
        );
        certificates.push(certificate.rows[0]);
      }
      return { fileId: file.rows[0].id, key, bytes, certificates };
    };
    const triggerBytes = Buffer.from('initial file starts account cleanup');
    const triggerKey = `events/${randomUUID()}`;
    await deletionStorageService.put(triggerKey, triggerBytes, 'application/octet-stream', sha256Hex(triggerBytes));
    const triggerFile = await db.query<{ id: string }>(
      `INSERT INTO uploaded_files (original_name, stored_name, mime_type, size_bytes, storage_path, entity_type, uploaded_by, storage_provider, storage_key, sha256, storage_status)
       VALUES ('late-manifest-trigger.bin', $1, 'application/octet-stream', $2, $3, 'private_upload', $4, 'local', $5, $6, 'READY') RETURNING id`,
      [`${randomUUID()}.bin`, triggerBytes.length, `object://local/${triggerKey}`, deletedUser.rows[0].id, triggerKey, sha256Hex(triggerBytes)],
    );

    let injected = false;
    let ownedLateFile: Awaited<ReturnType<typeof addCertificateFile>>;
    let sharedLateFile: Awaited<ReturnType<typeof addCertificateFile>>;
    const originalDelete = deletionStorageService.delete.bind(deletionStorageService);
    deletionStorageService.delete = async (key) => {
      await originalDelete(key);
      if (key === triggerKey && !injected) {
        injected = true;
        ownedLateFile = await addCertificateFile('owned-only', [deletedVolunteer.rows[0].id]);
        sharedLateFile = await addCertificateFile('shared', [deletedVolunteer.rows[0].id, otherVolunteer.rows[0].id]);
      }
    };
    let firstDeletion;
    try {
      firstDeletion = await client.delete(`/api/v1/users/${deletedUser.rows[0].id}`, superAdminToken);
    } finally {
      deletionStorageService.delete = originalDelete;
    }
    expect(injected).toBe(true);
    expect(firstDeletion.status, JSON.stringify(firstDeletion.body)).toBe(503);
    expect(firstDeletion.body.error.code).toBe('USER_DELETION_PENDING');
    const deletionJob = await db.query<{ id: string }>(
      'SELECT id FROM account_deletion_jobs WHERE target_user_id = $1',
      [deletedUser.rows[0].id],
    );
    expect(deletionJob.rows).toHaveLength(1);
    expect((await db.query<{ disposition: string; state: string }>(
      'SELECT disposition, state FROM account_deletion_file_manifest WHERE job_id = $1 AND file_id = $2',
      [deletionJob.rows[0].id, ownedLateFile!.fileId],
    )).rows[0]).toEqual({ disposition: 'DELETE', state: 'PENDING' });
    expect((await db.query<{ disposition: string; state: string; preserve_reason: string }>(
      'SELECT disposition, state, preserve_reason FROM account_deletion_file_manifest WHERE job_id = $1 AND file_id = $2',
      [deletionJob.rows[0].id, sharedLateFile!.fileId],
    )).rows[0]).toEqual({ disposition: 'PRESERVE', state: 'PRESERVED', preserve_reason: 'SHARED_CERTIFICATE_REFERENCE' });

    const retried = await client.delete(`/api/v1/users/${deletedUser.rows[0].id}`, superAdminToken);
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    expect((await db.query('SELECT id FROM uploaded_files WHERE id = $1', [triggerFile.rows[0].id])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM uploaded_files WHERE id = $1', [ownedLateFile!.fileId])).rows).toHaveLength(0);
    await expect(deletionStorageService.get(ownedLateFile!.key)).rejects.toThrow();
    expect((await db.query('SELECT uploaded_by FROM uploaded_files WHERE id = $1', [sharedLateFile!.fileId])).rows[0].uploaded_by).toBeNull();
    expect(await deletionStorageService.get(sharedLateFile!.key)).toEqual(sharedLateFile!.bytes);
    expect((await db.query('SELECT id FROM certificates WHERE id = $1', [ownedLateFile!.certificates[0].id])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM certificates WHERE id = $1', [sharedLateFile!.certificates[0].id])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM certificates WHERE id = $1 AND volunteer_id = $2', [
      sharedLateFile!.certificates[1].id, otherVolunteer.rows[0].id,
    ])).rows).toHaveLength(1);
  });

  it('8b3. Staff role deletion revokes department assignments and detaches coordinator history', async () => {
    const stamp = Date.now();
    const event = await db.query<{ id: string }>('SELECT id FROM events ORDER BY event_date LIMIT 1');
    expect(event.rows[0]).toBeDefined();

    for (const roleCode of ['DEPARTMENT_ADMIN', 'DEPARTMENT_LEADER', 'JOINT_SECRETARY', 'SUPER_ADMIN'] as const) {
      const isDepartmentRole = roleCode !== 'SUPER_ADMIN';
      const created = await client.post('/api/v1/users', {
        email: `staff-delete-${roleCode.toLowerCase()}-${stamp}@example.test`,
        fullName: `Disposable ${roleCode} Deletion Fixture`,
        password: 'Password@123',
        roleCode,
        departmentId: isDepartmentRole ? commDeptId : null,
      }, superAdminToken);
      expect(created.status).toBe(201);
      const userId = created.body.data.id as string;
      const access = await db.query<{ token_version: number }>('SELECT token_version FROM users WHERE id = $1', [userId]);
      const staleAccess = signAccessToken(userId, access.rows[0].token_version);
      const staleRefresh = `yrc_refresh_token=${signRefreshToken(userId, access.rows[0].token_version)}`;

      let assignmentId: string | null = null;
      if (isDepartmentRole) {
        const assignment = await db.query<{ id: string }>(
          'SELECT id FROM department_assignments WHERE user_id = $1 AND department_id = $2 AND is_active = TRUE',
          [userId, commDeptId],
        );
        expect(assignment.rows).toHaveLength(1);
        assignmentId = assignment.rows[0].id;
      }

      const contact = await db.query<{ id: string }>(
        `INSERT INTO department_convenors (department_id, user_id, name, designation, phone, sort_order)
         VALUES ($1, $2, $3, 'Department Leader', '555-0199', $4) RETURNING id`,
        [commDeptId, userId, `Preserved ${roleCode} Card`, stamp % 1000],
      );
      const coordinator = await db.query<{ id: string }>(
        'INSERT INTO event_coordinators (event_id, user_id) VALUES ($1, $2) RETURNING id',
        [event.rows[0].id, userId],
      );

      const deleted = await client.delete(`/api/v1/users/${userId}`, superAdminToken);
      expect(deleted.status).toBe(200);
      expect((await db.query('SELECT id FROM users WHERE id = $1', [userId])).rows).toHaveLength(0);
      expect((await client.get('/api/v1/auth/me', staleAccess)).status).toBe(401);
      const refresh = await client.post('/api/v1/auth/refresh', {}, undefined, { cookie: staleRefresh });
      expect(refresh.status).toBe(401);
      expect(refresh.body.error.code).toBe('SESSION_REVOKED');

      const retainedContact = await db.query<{ user_id: string | null; name: string; phone: string | null }>(
        'SELECT user_id, name, phone FROM department_convenors WHERE id = $1', [contact.rows[0].id],
      );
      expect(retainedContact.rows).toEqual([{ user_id: null, name: `Preserved ${roleCode} Card`, phone: '555-0199' }]);
      expect((await db.query('SELECT id FROM event_coordinators WHERE id = $1', [coordinator.rows[0].id])).rows).toHaveLength(0);

      if (assignmentId) {
        expect((await db.query('SELECT id FROM department_assignments WHERE id = $1', [assignmentId])).rows).toHaveLength(0);
      } else {
        expect((await db.query('SELECT id FROM department_assignments WHERE user_id = $1', [userId])).rows).toHaveLength(0);
      }
    }
  });

  it('8b4. Deletion waits for an in-flight upload and then removes its bytes and metadata', async () => {
    const stamp = Date.now();
    const initiatorLogin = await client.post('/api/v1/auth/login', {
      email: 'admin.test@example.invalid', password: 'test-only-password-123',
    });
    expect(initiatorLogin.status).toBe(200);
    const initiatorToken = initiatorLogin.body.data.accessToken as string;
    const created = await client.post('/api/v1/users', {
      email: `upload-delete-race-${stamp}@example.test`, fullName: 'Disposable Upload Race Admin',
      password: 'Password@123', roleCode: 'SUPER_ADMIN',
    }, initiatorToken);
    expect(created.status).toBe(201);
    const uploadLogin = await client.post('/api/v1/auth/login', {
      email: `upload-delete-race-${stamp}@example.test`, password: 'Password@123',
    });
    expect(uploadLogin.status).toBe(200);
    const category = await db.query<{ id: string }>('SELECT id FROM event_categories ORDER BY name LIMIT 1');
    const event = await db.query<{ id: string }>(
      `INSERT INTO events (title, description, category_id, event_date, location, status, created_by)
       VALUES ($1, 'Disposable upload race fixture', $2, NOW(), 'Local test venue', 'PUBLISHED', $3) RETURNING id`,
      [`Upload deletion race ${stamp}`, category.rows[0].id, created.body.data.id],
    );

    let announcePutStarted!: () => void;
    let permitPut!: () => void;
    const putStarted = new Promise<void>((resolve) => { announcePutStarted = resolve; });
    const putGate = new Promise<void>((resolve) => { permitPut = resolve; });
    const trackedKeys = new Set<string>();
    const gatedStorage: StorageService = {
      provider: deletionStorageService.provider,
      assertAvailable: () => deletionStorageService.assertAvailable(),
      put: async (key, bytes, contentType, checksum) => {
        trackedKeys.add(key);
        announcePutStarted();
        await putGate;
        await deletionStorageService.put(key, bytes, contentType, checksum);
      },
      get: (key) => deletionStorageService.get(key),
      delete: (key) => deletionStorageService.delete(key),
      getLegacy: (storagePath) => deletionStorageService.getLegacy(storagePath),
      deleteLegacy: (storagePath, allowMissing) => deletionStorageService.deleteLegacy(storagePath, allowMissing),
    };
    const uploadApp = createApp(db, { disableRateLimit: true, storageService: gatedStorage });
    const pdf = Buffer.from('%PDF-1.4\nDisposable upload race fixture\n%%EOF\n');
    let uploadPromise: Promise<any> | undefined;
    let deletionFinished = false;
    try {
      uploadPromise = (async () => await request(uploadApp)
        .post(`/api/v1/events/${event.rows[0].id}/documentation`)
        .set('Authorization', `Bearer ${uploadLogin.body.data.accessToken}`)
        .attach('file', pdf, { filename: `upload-race-${stamp}.pdf`, contentType: 'application/pdf' }))();
      await putStarted;
      const deletionPromise = client.delete(`/api/v1/users/${created.body.data.id}`, initiatorToken)
        .finally(() => { deletionFinished = true; });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(deletionFinished).toBe(false);
      permitPut();
      const [upload, deleted] = await Promise.all([
        uploadPromise,
        deletionPromise,
      ]);
      expect(upload.status).toBe(201);
      expect(upload.body.data.storage_status).toBe('READY');
      expect(deleted.status).toBe(200);
      const uploadedMetadata = await db.query<{ id: string; uploaded_by: string | null; storage_status: string }>(
        "SELECT id, uploaded_by, storage_status FROM uploaded_files WHERE entity_type='event_documentation' AND entity_id=$1 ORDER BY created_at DESC LIMIT 1",
        [event.rows[0].id],
      );
      expect(uploadedMetadata.rows[0]).toMatchObject({ uploaded_by: null, storage_status: 'READY' });
      for (const key of trackedKeys) expect(await deletionStorageService.get(key)).toEqual(pdf);
      expect((await db.query('SELECT id FROM users WHERE id=$1', [created.body.data.id])).rows).toHaveLength(0);
    } finally {
      permitPut();
      if (uploadPromise) await uploadPromise.catch(() => undefined);
      for (const key of trackedKeys) await deletionStorageService.delete(key).catch(() => undefined);
    }
  });

  it('8b4a. Deletion cancels a PENDING upload paused after metadata commit without leaving an object or blocking retry', async () => {
    const stamp = Date.now();
    const initiatorLogin = await client.post('/api/v1/auth/login', {
      email: 'admin.test@example.invalid', password: 'test-only-password-123',
    });
    expect(initiatorLogin.status).toBe(200);
    const initiatorToken = initiatorLogin.body.data.accessToken as string;
    const created = await client.post('/api/v1/users', {
      email: `upload-cancel-race-${stamp}@example.test`, fullName: 'Disposable Upload Cancellation Admin',
      password: 'Password@123', roleCode: 'SUPER_ADMIN',
    }, initiatorToken);
    expect(created.status).toBe(201);
    const uploadLogin = await client.post('/api/v1/auth/login', {
      email: `upload-cancel-race-${stamp}@example.test`, password: 'Password@123',
    });
    expect(uploadLogin.status).toBe(200);
    const category = await db.query<{ id: string }>('SELECT id FROM event_categories ORDER BY name LIMIT 1');
    const event = await db.query<{ id: string }>(
      `INSERT INTO events (title, description, category_id, event_date, location, status, created_by)
       VALUES ($1, 'Disposable cancelled upload fixture', $2, NOW(), 'Local test venue', 'PUBLISHED', $3) RETURNING id`,
      [`Upload cancellation race ${stamp}`, category.rows[0].id, created.body.data.id],
    );
    let releaseAfterMetadata!: () => void;
    let announceMetadataCommitted!: () => void;
    const metadataCommitted = new Promise<void>((resolve) => { announceMetadataCommitted = resolve; });
    const afterMetadata = new Promise<void>((resolve) => { releaseAfterMetadata = resolve; });
    const pausedPool: DbPool = {
      query: db.query.bind(db),
      async withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
        let insertedFileMetadata = false;
        const result = await db.withTransaction((tx) => fn({
          async query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]) {
            if (/INSERT INTO uploaded_files/i.test(text)) insertedFileMetadata = true;
            return tx.query<R>(text, params);
          },
        }));
        if (insertedFileMetadata) {
          announceMetadataCommitted();
          await afterMetadata;
        }
        return result;
      },
      async close() {},
    };
    const uploadApp = createApp(pausedPool, { disableRateLimit: true, storageService: deletionStorageService });
    const pdf = Buffer.from('%PDF-1.4\nDisposable cancelled upload fixture\n%%EOF\n');
    let uploadPromise: Promise<any> | undefined;
    try {
      uploadPromise = (async () => await request(uploadApp)
        .post(`/api/v1/events/${event.rows[0].id}/documentation`)
        .set('Authorization', `Bearer ${uploadLogin.body.data.accessToken}`)
        .attach('file', pdf, { filename: `upload-cancel-${stamp}.pdf`, contentType: 'application/pdf' }))();
      await metadataCommitted;
      const pendingFile = await db.query<{ id: string; storage_key: string; storage_status: string }>(
        "SELECT id, storage_key, storage_status FROM uploaded_files WHERE uploaded_by = $1 AND entity_type = 'event_documentation' ORDER BY created_at DESC LIMIT 1",
        [created.body.data.id],
      );
      expect(pendingFile.rows[0]?.storage_status).toBe('PENDING');

      const firstDeletion = await client.delete(`/api/v1/users/${created.body.data.id}`, initiatorToken);
      expect(firstDeletion.status).toBe(503);
      expect(firstDeletion.body.error.code).toBe('USER_DELETION_PENDING');
      releaseAfterMetadata();
      const upload = await uploadPromise;
      expect(upload.status).toBe(409);
      expect(JSON.stringify(upload.body)).toContain('UPLOAD_ACCOUNT_INVALIDATED');
      await expect(deletionStorageService.get(pendingFile.rows[0].storage_key)).rejects.toThrow();

      const retry = await client.delete(`/api/v1/users/${created.body.data.id}`, initiatorToken);
      expect(retry.status).toBe(200);
      expect((await db.query('SELECT id FROM users WHERE id = $1', [created.body.data.id])).rows).toHaveLength(0);
      expect((await db.query('SELECT id FROM uploaded_files WHERE id = $1', [pendingFile.rows[0].id])).rows).toHaveLength(0);
    } finally {
      releaseAfterMetadata();
      await uploadPromise?.catch(() => undefined);
    }
  });

  it('8b5. User management reports deletion success only after API resolution and reports failures', async () => {
    const usersPage = await readFile(path.resolve(process.cwd(), '../../apps/web/src/pages/UsersPage.tsx'), 'utf8');
    const deleteCall = usersPage.indexOf('await api.delete(`/users/${deleteTarget.id}`)');
    const successState = usersPage.indexOf("setDeleteSuccess('Account permanently deleted.')");
    const catchBlock = usersPage.indexOf('} catch (err) {', deleteCall);
    const deleteError = usersPage.indexOf('setDeleteError(message)', catchBlock);
    expect(deleteCall).toBeGreaterThanOrEqual(0);
    expect(successState).toBeGreaterThan(deleteCall);
    expect(catchBlock).toBeGreaterThan(successState);
    expect(deleteError).toBeGreaterThan(catchBlock);
    expect(usersPage).not.toContain('current password');
    expect(usersPage).not.toContain('Mandatory deletion reason');
  });

  it('8b5. Department Admin deletion review and execution stay inside assigned department scope', async () => {
    const stamp = Date.now();
    const inside = await client.post('/api/v1/users', {
      email: `scoped-delete-in-${stamp}@example.test`, fullName: 'Disposable In-Scope Account',
      password: 'Password@123', roleCode: 'DEPARTMENT_LEADER', departmentId: commDeptId,
    }, superAdminToken);
    const outside = await client.post('/api/v1/users', {
      email: `scoped-delete-out-${stamp}@example.test`, fullName: 'Disposable Out-of-Scope Account',
      password: 'Password@123', roleCode: 'DEPARTMENT_LEADER', departmentId: csDeptId,
    }, superAdminToken);
    expect(inside.status).toBe(201);
    expect(outside.status).toBe(201);

    const scopedList = await client.get('/api/v1/users', commAdminToken);
    expect(scopedList.status).toBe(200);
    expect(scopedList.body.data.users.some((user: { id: string }) => user.id === inside.body.data.id)).toBe(true);
    const commAdminId = await db.query<{ id: string }>(`SELECT id FROM users WHERE email = 'comm.admin@kristujayanti.com'`);
    const actualScopes = await db.query<{ code: string }>(
      `SELECT d.code FROM department_assignments da JOIN departments d ON d.id = da.department_id
       WHERE da.user_id = $1 AND da.is_active = TRUE`, [commAdminId.rows[0].id],
    );
    const outsideAssignment = await db.query<{ code: string }>(
      `SELECT d.code FROM department_assignments da JOIN departments d ON d.id = da.department_id
       WHERE da.user_id = $1 AND da.is_active = TRUE`, [outside.body.data.id],
    );
    expect(scopedList.body.data.users.some((user: { id: string }) => user.id === outside.body.data.id),
      `actor scope ${actualScopes.rows.map((row) => row.code).join(',')}; target scope ${outsideAssignment.rows.map((row) => row.code).join(',')}`,
    ).toBe(false);

    const impact = await client.get(`/api/v1/users/${inside.body.data.id}/deletion-impact`, commAdminToken);
    expect(impact.status).toBe(200);
    expect(impact.body.data.account.departments).toContainEqual(expect.objectContaining({ departmentId: commDeptId }));
    expect(impact.body.data.counts.departmentAssignments).toBe(1);

    const outsideImpact = await client.get(`/api/v1/users/${outside.body.data.id}/deletion-impact`, commAdminToken);
    expect(outsideImpact.status).toBe(404);
    const deniedDelete = await client.delete(`/api/v1/users/${outside.body.data.id}`, commAdminToken);
    expect(deniedDelete.status).toBe(403);
    expect(deniedDelete.body.error.code).toBe('USER_OUTSIDE_DEPARTMENT_SCOPE');
    const jointSecretaryLogin = await client.post('/api/v1/auth/login', {
      email: 'cstd.secretary@kristujayanti.com', password: 'Password@123',
    });
    expect(jointSecretaryLogin.status).toBe(200);
    for (const token of [sharedLeaderToken, jointSecretaryLogin.body.data.accessToken, vol2027Token]) {
      const deniedRoleDelete = await client.delete(`/api/v1/users/${outside.body.data.id}`, token);
      expect(deniedRoleDelete.status).toBe(403);
    }
    expect((await db.query('SELECT id FROM users WHERE id = $1', [outside.body.data.id])).rows).toHaveLength(1);

    const allowedDelete = await client.delete(`/api/v1/users/${inside.body.data.id}`, commAdminToken);
    expect(allowedDelete.status).toBe(200);
    expect(allowedDelete.body.data.deleted).toBe(true);
    expect((await db.query('SELECT id FROM users WHERE id = $1', [inside.body.data.id])).rows).toHaveLength(0);
  });

  it('8b6. Permanent deletion needs no password or reason and removes account-specific notifications and receipts', async () => {
    const created = await client.post('/api/v1/users', {
      email: `reason-required-${Date.now()}@example.test`, fullName: 'Disposable Reason Fixture',
      password: 'Password@123', roleCode: 'DEPARTMENT_LEADER', departmentId: commDeptId,
    }, superAdminToken);
    expect(created.status).toBe(201);
    const announcement = await db.query<{ id: string }>(
      `INSERT INTO announcements (title, content, scope, created_by)
       VALUES ('Disposable account-specific receipt fixture', 'Test-only announcement content.', 'UNIVERSITY', $1) RETURNING id`,
      [(await db.query<{ id: string }>(`SELECT id FROM users WHERE email = 'admin.test@example.invalid'`)).rows[0].id],
    );
    await db.query('INSERT INTO notifications (user_id, title, message) VALUES ($1, $2, $3)',
      [created.body.data.id, 'Disposable notification', 'Disposable account-specific fixture.']);
    await db.query('INSERT INTO announcement_reads (announcement_id, user_id) VALUES ($1, $2)',
      [announcement.rows[0].id, created.body.data.id]);
    const response = await client.deleteWithoutBody(`/api/v1/users/${created.body.data.id}`, superAdminToken);
    expect(response.status).toBe(200);
    expect((await db.query('SELECT id FROM users WHERE id = $1', [created.body.data.id])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM notifications WHERE user_id = $1', [created.body.data.id])).rows).toHaveLength(0);
    expect((await db.query('SELECT user_id FROM announcement_reads WHERE announcement_id = $1', [announcement.rows[0].id])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM announcements WHERE id = $1', [announcement.rows[0].id])).rows).toHaveLength(1);
  });

  it('8b6b. Deletion operation IDs are stable, replayable and cannot be reused for another target', async () => {
    const suffix = randomUUID();
    const first = await client.post('/api/v1/users', {
      email: `idempotency-first-${suffix}@example.test`, fullName: 'First Idempotency Fixture',
      password: 'Password@123', roleCode: 'DEPARTMENT_LEADER', departmentId: commDeptId,
    }, superAdminToken);
    const second = await client.post('/api/v1/users', {
      email: `idempotency-second-${suffix}@example.test`, fullName: 'Second Idempotency Fixture',
      password: 'Password@123', roleCode: 'DEPARTMENT_LEADER', departmentId: commDeptId,
    }, superAdminToken);
    const operationId = randomUUID();
    const completed = await client.delete(`/api/v1/users/${first.body.data.id}`, superAdminToken, operationId);
    expect(completed.status).toBe(200);
    expect(completed.body.data.operationId).toBe(operationId);
    const replay = await client.delete(`/api/v1/users/${first.body.data.id}`, superAdminToken, operationId);
    expect(replay.status).toBe(200);
    expect(replay.body.data).toMatchObject({ operationId, deleted: true, alreadyCompleted: true });
    const conflict = await client.delete(`/api/v1/users/${second.body.data.id}`, superAdminToken, operationId);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('OPERATION_ID_CONFLICT');
    expect((await db.query('SELECT id FROM users WHERE id=$1', [second.body.data.id])).rows).toHaveLength(1);
  });

  it('8b6a. Legacy password and reason fields are no longer required for permanent deletion', async () => {
    const created = await client.post('/api/v1/users', {
      email: `password-reverify-${Date.now()}@example.test`, fullName: 'Password Reverification Fixture',
      password: 'Password@123', roleCode: 'DEPARTMENT_LEADER', departmentId: commDeptId,
    }, superAdminToken);
    expect(created.status).toBe(201);

    const deleted = await client.deleteWithoutBody(`/api/v1/users/${created.body.data.id}`, superAdminToken);
    expect(deleted.status).toBe(200);
    expect((await db.query('SELECT id FROM users WHERE id = $1', [created.body.data.id])).rows).toHaveLength(0);
  });

  it('8b7. Concurrent Super Admin deletions serialize at the institutional guard', async () => {
    const stamp = Date.now();
    const createAdmin = (suffix: string) => client.post('/api/v1/users', {
      email: `concurrent-admin-${suffix}-${stamp}@example.test`, fullName: `Disposable Concurrent Admin ${suffix}`,
      password: 'Password@123', roleCode: 'SUPER_ADMIN', departmentId: null,
    }, superAdminToken);
    const [first, second] = await Promise.all([createAdmin('a'), createAdmin('b')]);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    const firstEmail = `concurrent-admin-a-${stamp}@example.test`;
    const secondEmail = `concurrent-admin-b-${stamp}@example.test`;
    const firstLogin = await client.post('/api/v1/auth/login', { email: firstEmail, password: 'Password@123' });
    const secondLogin = await client.post('/api/v1/auth/login', { email: secondEmail, password: 'Password@123' });
    expect(firstLogin.status).toBe(200);
    expect(secondLogin.status).toBe(200);

    const outcomes = await Promise.all([
      client.delete(`/api/v1/users/${second.body.data.id}`, firstLogin.body.data.accessToken),
      client.delete(`/api/v1/users/${first.body.data.id}`, secondLogin.body.data.accessToken),
    ]);
    const firstSuccessCount = outcomes.filter((result) => result.status === 200).length;
    expect(firstSuccessCount).toBe(1);
    const rejectedConcurrentRequest = outcomes.find((result) => result.status !== 200);
    expect([401, 403, 409]).toContain(rejectedConcurrentRequest?.status);
    const activeAdmins = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM users u JOIN roles r ON r.id = u.role_id
       WHERE r.code = 'SUPER_ADMIN' AND u.status = 'ACTIVE'`,
    );
    expect(activeAdmins.rows[0].count).toBe(2);

    // Remove any surviving disposable admin so later tests keep the seeded
    // Super Admin count and last-admin guard independent of this concurrency case.
    const survivingFixture = await db.query<{ id: string }>(
      `SELECT id FROM users WHERE email IN ($1, $2)`, [firstEmail, secondEmail],
    );
    for (const fixture of survivingFixture.rows) {
      expect((await client.delete(`/api/v1/users/${fixture.id}`, superAdminToken)).status).toBe(200);
    }
  });

  it('8c. Assigned department managers maintain contact cards visible to their volunteers', async () => {
    await db.query(`UPDATE users SET mobile_number = '9876500088' WHERE email = 'comm.admin@kristujayanti.com'`);
    const coordinatorAccounts = await client.get('/api/v1/convenors/accounts', commAdminToken);
    expect(coordinatorAccounts.status).toBe(200);
    const coordinator = coordinatorAccounts.body.data.find((account: { email: string }) => account.email === 'comm.admin@kristujayanti.com');
    expect(coordinator).toBeDefined();
    expect(coordinator.password_hash).toBeUndefined();
    const superAdminAccount = coordinatorAccounts.body.data.find((account: { role_code: string; department_id: string }) => account.role_code === 'SUPER_ADMIN' && account.department_id === commDeptId);
    expect(superAdminAccount).toBeDefined();
    const linked = await client.post('/api/v1/convenors', {
      departmentId: commDeptId,
      userId: coordinator.id,
      name: 'untrusted client value',
      designation: 'untrusted client value',
      sortOrder: 1,
    }, commAdminToken);
    expect(linked.status).toBe(201);
    expect(linked.body.data).toMatchObject({ name: coordinator.full_name, email: coordinator.email, phone: coordinator.mobile_number });
    const linkedSuperAdmin = await client.post('/api/v1/convenors', {
      departmentId: commDeptId,
      userId: superAdminAccount.id,
      name: 'untrusted client value',
      designation: 'untrusted client value',
      phone: '555-0101',
    }, commAdminToken);
    expect(linkedSuperAdmin.status).toBe(201);
    expect(linkedSuperAdmin.body.data).toMatchObject({
      user_id: superAdminAccount.id,
      name: superAdminAccount.full_name,
      designation: superAdminAccount.role_name,
      phone: '555-0101',
    });
    const duplicateLink = await client.post('/api/v1/convenors', {
      departmentId: commDeptId, userId: coordinator.id, name: coordinator.full_name, designation: coordinator.role_name,
    }, commAdminToken);
    expect(duplicateLink.status).toBe(409);
    expect((await client.get('/api/v1/convenors/accounts', vol2027Token)).status).toBe(403);
    const secretaryLogin = await client.post('/api/v1/auth/login', { email: 'cstd.secretary@kristujayanti.com', password: 'Password@123' });
    expect(secretaryLogin.status).toBe(200);
    const secretaryToken = secretaryLogin.body.data.accessToken as string;

    const created = await client.post('/api/v1/convenors', {
      departmentId: commDeptId,
      name: 'Commerce Contact',
      designation: 'Student Support',
      sortOrder: 3,
    }, commAdminToken);
    expect(created.status).toBe(201);
    expect(created.body.data.updated_at).toBeTruthy();

    const caDepartment = await db.query<{ id: string }>(`SELECT id FROM departments WHERE code = 'CA'`);
    expect(caDepartment.rows[0]).toBeDefined();
    const csContact = await client.post('/api/v1/convenors', {
      departmentId: csDeptId, name: 'Computational Studies Contact', designation: 'Department Leader', phone: '9000000002', email: 'cs-contact@example.test',
    }, csAdminToken);
    const caContact = await client.post('/api/v1/convenors', {
      departmentId: caDepartment.rows[0].id, name: 'Computer Applications Contact', designation: 'Joint Secretary', phone: '9000000003', email: 'ca-contact@example.test',
    }, superAdminToken);
    expect(csContact.status).toBe(201);
    expect(caContact.status).toBe(201);

    // The volunteer's own department determines the result; CA and CS share
    // the departments configured in department_access_group_members.
    await db.query('UPDATE volunteers SET department_id = $1 WHERE id = $2', [csDeptId, vol2027Id]);
    const csVolunteerContacts = await client.get('/api/v1/convenors', vol2027Token);
    expect(csVolunteerContacts.body.data.map((contact: { id: string }) => contact.id)).toEqual(expect.arrayContaining([csContact.body.data.id, caContact.body.data.id]));
    expect(csVolunteerContacts.body.data).toContainEqual(expect.objectContaining({ id: csContact.body.data.id, phone: '9000000002', email: 'cs-contact@example.test' }));
    expect(csVolunteerContacts.body.data).toContainEqual(expect.objectContaining({ id: caContact.body.data.id, phone: '9000000003', email: 'ca-contact@example.test' }));
    expect(csVolunteerContacts.body.data.map((contact: { id: string }) => contact.id)).not.toContain(created.body.data.id);
    expect((await client.get(`/api/v1/convenors?departmentId=${commDeptId}`, vol2027Token)).status).toBe(403);
    await db.query('UPDATE volunteers SET department_id = $1 WHERE id = $2', [commDeptId, vol2027Id]);

    const volunteerContacts = await client.get('/api/v1/convenors', vol2027Token);
    expect(volunteerContacts.status).toBe(200);
    expect(volunteerContacts.body.data).toContainEqual(
      expect.objectContaining({ id: created.body.data.id, updated_at: created.body.data.updated_at, phone: null }),
    );
    expect(volunteerContacts.body.data.map((contact: { id: string }) => contact.id)).not.toContain(csContact.body.data.id);
    expect(volunteerContacts.body.data.map((contact: { id: string }) => contact.id)).not.toContain(caContact.body.data.id);
    const publicContact = volunteerContacts.body.data.find((contact: { id: string }) => contact.id === linked.body.data.id);
    expect(publicContact).toMatchObject({ name: coordinator.full_name, designation: coordinator.role_name, email: coordinator.email, phone: coordinator.mobile_number });

    const temporaryAccount = await client.post('/api/v1/users', {
      email: `delete.coordinator.${Date.now()}@example.test`,
      fullName: 'Temporary Linked Coordinator',
      password: 'Password@123',
      roleCode: 'DEPARTMENT_LEADER',
      departmentId: commDeptId,
    }, superAdminToken);
    expect(temporaryAccount.status).toBe(201);
    const temporaryContact = await client.post('/api/v1/convenors', {
      departmentId: commDeptId,
      name: 'Preserved Contact Card',
      designation: 'Department Leader',
      phone: '9876500011',
      sortOrder: 9,
    }, commAdminToken);
    expect(temporaryContact.status).toBe(201);
    await db.query('UPDATE department_convenors SET user_id = $1 WHERE id = $2', [temporaryAccount.body.data.id, temporaryContact.body.data.id]);
    const deletedCoordinatorAccount = await client.delete(`/api/v1/users/${temporaryAccount.body.data.id}`, superAdminToken);
    expect(deletedCoordinatorAccount.status).toBe(200);
    expect(deletedCoordinatorAccount.body.message).toContain('permanently deleted');
    const preservedContact = await db.query<{ user_id: string | null; name: string; phone: string }>(
      'SELECT user_id, name, phone FROM department_convenors WHERE id = $1',
      [temporaryContact.body.data.id],
    );
    expect(preservedContact.rows[0]).toEqual({ user_id: null, name: 'Preserved Contact Card', phone: '9876500011' });
    const superAdminId = (await db.query<{ id: string }>(`SELECT id FROM users WHERE email = 'admin.test@example.invalid'`)).rows[0].id;
    const selfDelete = await client.delete(`/api/v1/users/${superAdminId}`, superAdminToken);
    expect(selfDelete.status).toBe(400);
    expect(selfDelete.body.error.code).toBe('SELF_DELETE_BLOCKED');

    // Associate the isolated seeded Super Admin with this fixture department so
    // the Department Admin can reach the last-admin guard within its scope.
    const guardEmail = `delete.guard.${Date.now()}@example.test`;
    const guardActor = await client.post('/api/v1/users', {
      email: guardEmail,
      fullName: 'Deletion Guard Test Actor',
      password: 'Password@123',
      roleCode: 'DEPARTMENT_ADMIN',
      departmentId: commDeptId,
    }, superAdminToken);
    expect(guardActor.status).toBe(201);
    const guardLogin = await client.post('/api/v1/auth/login', {
      email: guardEmail,
      password: 'Password@123',
    });
    expect(guardLogin.status).toBe(200);
    const targetDepartments = await db.query<{ department_id: string }>(
      'SELECT department_id FROM department_assignments WHERE user_id = $1 AND is_active = TRUE', [superAdminId],
    );
    const tempRole = await db.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'DEPARTMENT_ADMIN'`);
    for (const { department_id } of targetDepartments.rows) {
      if (department_id === commDeptId) continue;
      await db.query(
        `INSERT INTO department_assignments (user_id, department_id, role_id, is_active, assigned_by)
         VALUES ($1, $2, $3, TRUE, $4)`,
        [guardActor.body.data.id, department_id, tempRole.rows[0].id, guardActor.body.data.id],
      );
    }
    const superAdminRole = await db.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'SUPER_ADMIN'`);
    await db.query(
      `INSERT INTO department_assignments (user_id, department_id, role_id, is_active, assigned_by)
       VALUES ($1, $2, $3, TRUE, $4)`,
      [superAdminId, commDeptId, superAdminRole.rows[0].id, guardActor.body.data.id],
    );
    try {
      const lastAdminDelete = await client.delete(`/api/v1/users/${superAdminId}`, guardLogin.body.data.accessToken);
      expect(lastAdminDelete.status, JSON.stringify(lastAdminDelete.body)).toBe(409);
      expect(lastAdminDelete.body.error.code).toBe('LAST_ACTIVE_SUPER_ADMIN');
    } finally {
      await db.query('DELETE FROM department_assignments WHERE user_id = $1 AND department_id = $2', [superAdminId, commDeptId]);
    }
    expect((await client.delete(`/api/v1/users/${guardActor.body.data.id}`, superAdminToken)).status).toBe(200);

    const directoryRoles = [
      ['SUPER_ADMIN', superAdminToken],
      ['DEPARTMENT_ADMIN', csAdminToken],
      ['DEPARTMENT_LEADER', sharedLeaderToken],
      ['JOINT_SECRETARY', secretaryToken],
      ['VOLUNTEER', vol2027Token],
    ] as const;
    for (const [role, token] of directoryRoles) {
      const contacts = await client.get('/api/v1/convenors', token);
      expect(contacts.status, `${role} Convenors directory`).toBe(200);
      expect(contacts.body.data).toContainEqual(expect.objectContaining({ id: linked.body.data.id, phone: coordinator.mobile_number, email: coordinator.email }));
      const leadership = await client.get('/api/v1/convenors/leadership', token);
      expect(leadership.status, `${role} leadership directory`).toBe(200);
      expect(leadership.body.data.length).toBeGreaterThan(0);
      expect(leadership.body.data.some((row: { department_id: string }) => row.department_id === commDeptId)).toBe(true);
    }
    for (const token of [vol2027Token, sharedLeaderToken, secretaryToken]) {
      expect((await client.get('/api/v1/convenors/accounts', token)).status).toBe(403);
      expect((await client.post('/api/v1/convenors', { departmentId: commDeptId, name: 'Unauthorized', designation: 'Test' }, token)).status).toBe(403);
    }

    const bloodConnectRoles = [
      ['SUPER_ADMIN', superAdminToken, 200],
      ['DEPARTMENT_ADMIN', csAdminToken, 200],
      ['DEPARTMENT_LEADER', sharedLeaderToken, 200],
      ['JOINT_SECRETARY', secretaryToken, 200],
      ['VOLUNTEER', vol2027Token, 403],
    ] as const;
    for (const [role, token, expectedStatus] of bloodConnectRoles) {
      expect((await client.get('/api/v1/volunteers/blood-connect', token)).status, `${role} Blood Connect`).toBe(expectedStatus);
    }

    const updated = await client.patch(
      `/api/v1/convenors/${created.body.data.id}`,
      { sortOrder: 8 },
      commAdminToken,
    );
    expect(updated.status).toBe(200);
    expect(updated.body.data.sort_order).toBe(8);
    expect(updated.body.data.updated_at).toBeTruthy();
    expect((await client.delete(`/api/v1/convenors/${linked.body.data.id}`, vol2027Token)).status).toBe(403);
    expect((await client.delete(`/api/v1/convenors/${linked.body.data.id}`, csAdminToken)).status).toBe(403);
    const removedLinked = await client.delete(`/api/v1/convenors/${linked.body.data.id}`, commAdminToken);
    expect(removedLinked.status).toBe(200);
    expect(removedLinked.body.data).toMatchObject({ id: linked.body.data.id, removed: true });
    expect((await db.query('SELECT id FROM department_convenors WHERE id = $1', [linked.body.data.id])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM users WHERE id = $1', [coordinator.id])).rows).toHaveLength(1);
    const removedManual = await client.delete(`/api/v1/convenors/${created.body.data.id}`, commAdminToken);
    expect(removedManual.status).toBe(200);
    expect((await db.query('SELECT id FROM department_convenors WHERE id = $1', [created.body.data.id])).rows).toHaveLength(0);
    expect((await client.delete(`/api/v1/convenors/${linkedSuperAdmin.body.data.id}`, commAdminToken)).status).toBe(200);
    expect((await db.query('SELECT id FROM users WHERE id = $1', [superAdminAccount.id])).rows).toHaveLength(1);
  });

  it('8e. Explicit registration batches win over inferred years and archived batches reject applications', async () => {
    const suffix = String(Date.now());
    const duplicateYearBatch = await client.post('/api/v1/batches', {
      batchCode: `2026-DUP-${suffix}`,
      name: 'Duplicate admission year test batch',
      startYear: 2026,
      endYear: 2028,
      totalSemesters: 6,
      initialSemesterNumber: 1,
    }, superAdminToken);
    expect(duplicateYearBatch.status).toBe(201);
    const register = (registrationNumber: string, batchId: string | undefined, email: string, mobileNumber: string) => client.post('/api/v1/auth/register', {
      fullName: 'Explicit Batch Registration',
      dateOfBirth: '2005-05-05',
      registrationNumber,
      departmentId: csDeptId,
      course: 'BCA',
      batchId,
      email,
      mobileNumber,
      password: 'Volunteer@123',
      confirmPassword: 'Volunteer@123',
      termsAccepted: true,
    });

    const legacy = await register(
      'LEGACY-0001',
      batch2026Id,
      `legacy.explicit.${suffix}@kristujayanti.com`,
      `90000${suffix.slice(-5)}1`,
    );
    expect(legacy.status).toBe(201);
    const legacyApplication = await db.query<{ batch_id: string; batch_semester_id: string }>(
      'SELECT batch_id, batch_semester_id FROM volunteer_applications WHERE id = $1',
      [legacy.body.data.applicationId],
    );
    expect(legacyApplication.rows[0].batch_id).toBe(batch2026Id);

    const inferredDifferentYear = await register(
      '27BEXPLICIT100',
      batch2026Id,
      `year.explicit.${suffix}@kristujayanti.com`,
      `90000${suffix.slice(-5)}2`,
    );
    expect(inferredDifferentYear.status).toBe(201);
    const yearApplication = await db.query<{ batch_id: string }>(
      'SELECT batch_id FROM volunteer_applications WHERE id = $1',
      [inferredDifferentYear.body.data.applicationId],
    );
    expect(yearApplication.rows[0].batch_id).toBe(batch2026Id);

    const ambiguous = await register(
      '26BAMBIGUOUS100',
      undefined,
      `year.ambiguous.${suffix}@kristujayanti.com`,
      `90000${suffix.slice(-5)}4`,
    );
    expect(ambiguous.status).toBe(400);
    expect(ambiguous.body.error.code).toBe('INVALID_BATCH');

    expect((await client.patch(
      `/api/v1/batches/${duplicateYearBatch.body.data.id}`,
      { status: 'ARCHIVED' },
      superAdminToken,
    )).status).toBe(200);

    const archivedBatch = await client.post('/api/v1/batches', {
      batchCode: `2098-${suffix}`,
      name: 'Archived registration test batch',
      startYear: 2098,
      endYear: 2100,
      totalSemesters: 6,
      initialSemesterNumber: 1,
    }, superAdminToken);
    expect(archivedBatch.status).toBe(201);
    const archive = await client.patch(`/api/v1/batches/${archivedBatch.body.data.id}`, { status: 'ARCHIVED' }, superAdminToken);
    expect(archive.status).toBe(200);

    const rejected = await register(
      'LEGACY-ARCHIVE',
      archivedBatch.body.data.id,
      `archived.explicit.${suffix}@kristujayanti.com`,
      `90000${suffix.slice(-5)}3`,
    );
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.code).toBe('INVALID_BATCH');
    const rejectedApplication = await db.query(
      'SELECT id FROM volunteer_applications WHERE email = $1',
      [`archived.explicit.${suffix}@kristujayanti.com`],
    );
    expect(rejectedApplication.rows).toHaveLength(0);
  });

  it('8f. Closing a reopened semester retains prior snapshots and reports the latest closed result', async () => {
    const listed = await client.get('/api/v1/batches', superAdminToken);
    const batch = listed.body.data.batches.find((item: { id: string }) => item.id === batch2026Id);
    const semester2 = batch.semesters.find((slot: { semester_number: number }) => slot.semester_number === 2);
    const semester3 = batch.semesters.find((slot: { semester_number: number }) => slot.semester_number === 3);
    const volunteerRole = await db.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'VOLUNTEER'`);
    const lateSuffix = String(Date.now());
    const lateUser = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ($1, 'test-hash', 'Late Semester Entrant', $2) RETURNING id`,
      [`late-semester-${lateSuffix}@example.test`, volunteerRole.rows[0].id],
    );
    const lateVolunteer = await db.query<{ id: string }>(
      `INSERT INTO volunteers (
         user_id, full_name, registration_number, department_id, course, batch_id,
         current_semester_id, email, mobile_number, qr_token
       ) VALUES ($1, 'Late Semester Entrant', $2, $3, 'BCA', $4, $5, $6, $7, $8)
       RETURNING id`,
      [
        lateUser.rows[0].id, `99LATE${lateSuffix.slice(-5)}`, csDeptId, batch2026Id,
        semester3.semester_id, `late-semester-${lateSuffix}@example.test`,
        `90000${lateSuffix.slice(-5)}`, `late-semester-qr-${lateSuffix}`,
      ],
    );
    await db.query(
      `INSERT INTO academic_enrollments (volunteer_id, batch_id, semester_id, batch_semester_id, status)
       VALUES ($1, $2, $3, $4, 'ENROLLED')`,
      [lateVolunteer.rows[0].id, batch2026Id, semester3.semester_id, semester3.id],
    );
    const reportBeforeReopen = await client.get(
      `/api/v1/eligibility/semester-report?semesterId=${semester2.semester_id}&batchId=${batch2026Id}`,
      superAdminToken,
    );
    expect(reportBeforeReopen.body.data.rows.some(
      (row: { volunteer_name: string }) => row.volunteer_name === 'Late Semester Entrant',
    )).toBe(false);
    const volunteer = await db.query<{ id: string }>(
      'SELECT id FROM volunteers WHERE id = $1',
      [vol2026Id],
    );
    await db.query(
      `INSERT INTO academic_enrollments (volunteer_id, batch_id, semester_id, batch_semester_id, status, completed_at)
       VALUES ($1, $2, $3, $4, 'COMPLETED', NOW())
       ON CONFLICT (volunteer_id, batch_semester_id) DO NOTHING`,
      [volunteer.rows[0].id, batch2026Id, semester2.semester_id, semester2.id],
    );
    const baseline = await client.post('/api/v1/eligibility/snapshot', {
      batchSemesterId: semester2.id,
      reason: 'Baseline before reopening',
    }, superAdminToken);
    expect(baseline.status).toBe(201);
    const initialSnapshots = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM eligibility_records
       WHERE volunteer_id = $1 AND batch_semester_id = $2 AND is_snapshot = TRUE
         AND snapshot_reason = 'Baseline before reopening'
       ORDER BY calculated_at DESC LIMIT 1`,
      [volunteer.rows[0].id, semester2.id],
    );
    expect(initialSnapshots.rows.length).toBeGreaterThan(0);
    const priorSnapshotId = initialSnapshots.rows[0].id;
    expect(initialSnapshots.rows[0].status).toBe('NOT_ELIGIBLE');

    const reopened = await client.post(`/api/v1/batches/${batch2026Id}/set-semester`, { semesterNumber: 2 }, superAdminToken);
    expect(reopened.status).toBe(200);
    const policy = await publishRequirement(client, superAdminToken, {
      batchSemesterId: semester2.id,
      minApprovedActivities: 0,
    });
    expect(policy.status).toBe(200);
    const closed = await client.post(
      `/api/v1/batches/${batch2026Id}/advance-semester`,
      { targetSemesterId: semester3.semester_id },
      superAdminToken,
    );
    expect(closed.status).toBe(200);

    const savedSnapshots = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM eligibility_records
       WHERE volunteer_id = $1 AND batch_semester_id = $2 AND is_snapshot = TRUE
       ORDER BY calculated_at DESC`,
      [volunteer.rows[0].id, semester2.id],
    );
    expect(savedSnapshots.rows.find((snapshot) => snapshot.id === priorSnapshotId)?.status)
      .toBe('NOT_ELIGIBLE');
    expect(savedSnapshots.rows.length).toBeGreaterThan(initialSnapshots.rows.length);
    expect(savedSnapshots.rows[0].status).toBe('ELIGIBLE');

    const report = await client.get(
      `/api/v1/eligibility/semester-report?semesterId=${semester2.semester_id}&batchId=${batch2026Id}`,
      superAdminToken,
    );
    expect(report.status).toBe(200);
    expect(report.body.data.rows.find((row: { volunteer_name: string }) => row.volunteer_name === 'Ananya Rao'))
      .toMatchObject({ eligibility: 'ELIGIBLE', is_snapshot: true });
  });

  it('8g. Department-scoped batch managers can see empty batches they create', async () => {
    const permission = await db.query<{ id: string }>(
      `SELECT id FROM permissions WHERE code = 'batches:manage'`,
    );
    const role = await db.query<{ id: string }>(
      `SELECT id FROM roles WHERE code = 'DEPARTMENT_ADMIN'`,
    );
    const existingGrant = await db.query(
      `SELECT 1 FROM role_permissions WHERE role_id = $1 AND permission_id = $2`,
      [role.rows[0].id, permission.rows[0].id],
    );
    if (!existingGrant.rows[0]) {
      await db.query(
        `INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2)`,
        [role.rows[0].id, permission.rows[0].id],
      );
    }

    try {
      const suffix = String(Date.now());
      const created = await client.post('/api/v1/batches', {
        batchCode: `2097-${suffix}`,
        name: 'Empty scoped manager batch',
        startYear: 2097,
        endYear: 2100,
        totalSemesters: 6,
        initialSemesterNumber: 1,
      }, csAdminToken);
      expect(created.status).toBe(201);

      const scoped = await client.get(`/api/v1/batches?departmentId=${csDeptId}`, csAdminToken);
      const visibleBatch = scoped.body.data.batches.find((item: { id: string }) => item.id === created.body.data.id);
      expect(visibleBatch).toMatchObject({ id: created.body.data.id, total_students: 0 });
    } finally {
      if (!existingGrant.rows[0]) {
        await db.query(
          `DELETE FROM role_permissions WHERE role_id = $1 AND permission_id = $2`,
          [role.rows[0].id, permission.rows[0].id],
        );
      }
    }
  });

  it('8h. Returning a volunteer to a batch reopens its target enrollment without removing snapshots', async () => {
    const sourceSlot = await db.query<{ id: string; semester_id: string }>(
      `SELECT id, semester_id FROM batch_semesters WHERE batch_id = $1 AND is_current = TRUE`,
      [batch2026Id],
    );
    const targetSlot = await db.query<{ id: string; semester_id: string }>(
      `SELECT id, semester_id FROM batch_semesters WHERE batch_id = $1 AND is_current = TRUE`,
      [batch2027Id],
    );
    const volunteerRole = await db.query<{ id: string }>(
      `SELECT id FROM roles WHERE code = 'VOLUNTEER'`,
    );
    const suffix = String(Date.now());
    const user = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id)
       VALUES ($1, 'test-hash', 'Batch Move Test Volunteer', $2)
       RETURNING id`,
      [`batch-move-${suffix}@example.test`, volunteerRole.rows[0].id],
    );
    const volunteer = await db.query<{ id: string }>(
      `INSERT INTO volunteers (
         user_id, full_name, registration_number, department_id, course, batch_id,
         current_semester_id, email, mobile_number, qr_token
       ) VALUES ($1, 'Batch Move Test Volunteer', $2, $3, 'BCA', $4, $5, $6, $7, $8)
       RETURNING id`,
      [
        user.rows[0].id,
        `99BM${suffix.slice(-6)}`,
        csDeptId,
        batch2026Id,
        sourceSlot.rows[0].semester_id,
        `batch-move-${suffix}@example.test`,
        `90000${suffix.slice(-5)}`,
        `batch-move-qr-${suffix}`,
      ],
    );
    await db.query(
      `INSERT INTO academic_enrollments (volunteer_id, batch_id, semester_id, batch_semester_id, status)
       VALUES ($1, $2, $3, $4, 'ENROLLED')`,
      [volunteer.rows[0].id, batch2026Id, sourceSlot.rows[0].semester_id, sourceSlot.rows[0].id],
    );
    await db.query(
      `INSERT INTO academic_enrollments (volunteer_id, batch_id, semester_id, batch_semester_id, status, completed_at)
       VALUES ($1, $2, $3, $4, 'COMPLETED', NOW())`,
      [volunteer.rows[0].id, batch2027Id, targetSlot.rows[0].semester_id, targetSlot.rows[0].id],
    );

    const firstMove = await client.patch(`/api/v1/volunteers/${volunteer.rows[0].id}`, { batchId: batch2027Id }, superAdminToken);
    expect(firstMove.status).toBe(200);
    const sourceSnapshotsBeforeReturn = await db.query<{ id: string }>(
      `SELECT id FROM eligibility_records
       WHERE volunteer_id = $1 AND batch_semester_id = $2 AND is_snapshot = TRUE`,
      [volunteer.rows[0].id, sourceSlot.rows[0].id],
    );
    expect(sourceSnapshotsBeforeReturn.rows.length).toBeGreaterThan(0);
    const sourceSnapshotId = sourceSnapshotsBeforeReturn.rows[0].id;
    const returnedEnrollment = await db.query<{ status: string; completed_at: Date | null }>(
      `SELECT status, completed_at FROM academic_enrollments
       WHERE volunteer_id = $1 AND batch_semester_id = $2`,
      [volunteer.rows[0].id, targetSlot.rows[0].id],
    );
    expect(returnedEnrollment.rows[0]).toMatchObject({ status: 'ENROLLED', completed_at: null });

    const secondMove = await client.patch(`/api/v1/volunteers/${volunteer.rows[0].id}`, { batchId: batch2026Id }, superAdminToken);
    expect(secondMove.status).toBe(200);
    const restoredEnrollment = await db.query<{ status: string; completed_at: Date | null }>(
      `SELECT status, completed_at FROM academic_enrollments
       WHERE volunteer_id = $1 AND batch_semester_id = $2`,
      [volunteer.rows[0].id, sourceSlot.rows[0].id],
    );
    expect(restoredEnrollment.rows[0]).toMatchObject({ status: 'ENROLLED', completed_at: null });
    const savedSnapshots = await db.query<{ id: string }>(
      `SELECT id FROM eligibility_records
       WHERE volunteer_id = $1 AND batch_semester_id = $2 AND is_snapshot = TRUE`,
      [volunteer.rows[0].id, sourceSlot.rows[0].id],
    );
    expect(savedSnapshots.rows.some((snapshot) => snapshot.id === sourceSnapshotId)).toBe(true);

    const policyUpdate = await publishRequirement(client, superAdminToken, {
      batchSemesterId: sourceSlot.rows[0].id,
      minApprovedActivities: 0,
    });
    expect(policyUpdate.status).toBe(200);
    const thirdMove = await client.patch(`/api/v1/volunteers/${volunteer.rows[0].id}`, { batchId: batch2027Id }, superAdminToken);
    expect(thirdMove.status).toBe(200);
    const repeatedDepartureSnapshots = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM eligibility_records
       WHERE volunteer_id = $1 AND batch_semester_id = $2 AND is_snapshot = TRUE`,
      [volunteer.rows[0].id, sourceSlot.rows[0].id],
    );
    expect(repeatedDepartureSnapshots.rows.length).toBe(savedSnapshots.rows.length + 1);
    expect(repeatedDepartureSnapshots.rows.some((snapshot) => snapshot.id === sourceSnapshotId)).toBe(true);
    expect(repeatedDepartureSnapshots.rows.some((snapshot) => snapshot.status === 'ELIGIBLE')).toBe(true);
  });

  it('8i. Event registration, batch reassignment, and attendance keep the participant semester consistent', async () => {
    expect((await client.patch(`/api/v1/volunteers/${vol2026Id}`, { accountStatus: 'ACTIVE' }, csAdminToken)).status).toBe(200);
    const activeLogin = await client.post('/api/v1/auth/login', {
      email: 'ananya.26bcaa101@kristujayanti.com',
      password: 'Volunteer@123',
    });
    expect(activeLogin.status).toBe(200);
    const category = await client.get('/api/v1/events/categories', superAdminToken);
    const event = await client.post('/api/v1/events', {
      title: 'Concurrent Registration Semester Test',
      description: 'Verifies participant semester persistence during a batch reassignment.',
      categoryId: category.body.data[0].id,
      departmentId: null,
      eventDate: new Date().toISOString(),
      location: 'KJU Campus',
      status: 'PUBLISHED',
      semesterApplicability: 'ODD',
    }, superAdminToken);
    expect(event.status).toBe(201);
    await db.query(
      `DELETE FROM event_batch_semesters WHERE event_id = $1 AND batch_id = $2`,
      [event.body.data.id, batch2026Id],
    );
    const repairedRegistration = await client.post(
      `/api/v1/events/${event.body.data.id}/register`,
      {},
      activeLogin.body.data.accessToken,
    );
    expect(repairedRegistration.status).toBe(201);
    const currentSlot = await db.query<{ id: string }>(
      `SELECT id FROM batch_semesters WHERE batch_id = $1 AND is_current = TRUE`,
      [batch2026Id],
    );
    const repairedMapping = await db.query<{ batch_semester_id: string }>(
      `SELECT batch_semester_id FROM event_batch_semesters WHERE event_id = $1 AND batch_id = $2`,
      [event.body.data.id, batch2026Id],
    );
    const participantSlot = await db.query<{ batch_semester_id: string }>(
      `SELECT batch_semester_id FROM event_participants WHERE event_id = $1 AND volunteer_id = $2`,
      [event.body.data.id, vol2026Id],
    );
    expect(repairedMapping.rows[0].batch_semester_id).toBe(currentSlot.rows[0].id);
    expect(participantSlot.rows[0].batch_semester_id).toBe(currentSlot.rows[0].id);

    const [registration, reassignment] = await Promise.all([
      client.post(`/api/v1/events/${event.body.data.id}/register`, {}, activeLogin.body.data.accessToken),
      client.patch(`/api/v1/volunteers/${vol2026Id}`, { batchId: batch2027Id }, superAdminToken),
    ]);
    expect(registration.status).toBe(201);
    expect(reassignment.status).toBe(200);

    const attendance = await client.post('/api/v1/attendance/scan-qr', {
      eventId: event.body.data.id,
      qrTokenOrRegNo: vol2026Qr,
    }, csAdminToken);
    expect(attendance.status).toBe(201);
    const persistedSlots = await db.query<{ participant_slot: string; attendance_slot: string; activity_slot: string }>(
      `SELECT ep.batch_semester_id AS participant_slot,
              ar.batch_semester_id AS attendance_slot,
              va.batch_semester_id AS activity_slot
       FROM event_participants ep
       JOIN attendance_records ar ON ar.event_id = ep.event_id AND ar.volunteer_id = ep.volunteer_id
       JOIN volunteer_activities va ON va.attendance_id = ar.id
       WHERE ep.event_id = $1 AND ep.volunteer_id = $2`,
      [event.body.data.id, vol2026Id],
    );
    expect(persistedSlots.rows[0].attendance_slot).toBe(persistedSlots.rows[0].participant_slot);
    expect(persistedSlots.rows[0].activity_slot).toBe(persistedSlots.rows[0].participant_slot);
    expect(attendance.body.data.batchSemesterId).toBe(persistedSlots.rows[0].participant_slot);
    expect((await client.patch(`/api/v1/volunteers/${vol2026Id}`, { batchId: batch2026Id }, superAdminToken)).status).toBe(200);
    expect((await client.patch(`/api/v1/volunteers/${vol2026Id}`, { accountStatus: 'INACTIVE' }, csAdminToken)).status).toBe(200);
  });

  it('9. Logout immediately invalidates active JWT session via token_version', async () => {
    const logoutRes = await client.post('/api/v1/auth/logout', {}, commAdminToken);
    expect(logoutRes.status).toBe(200);

    const reusedToken = await client.get('/api/v1/auth/me', commAdminToken);
    expect(reusedToken.status).toBe(401);
    expect(reusedToken.body.error.code).toBe('SESSION_REVOKED');
  });

  it('4b. Blood Connect grants university-wide coordinator access and blocks volunteers', async () => {
    // This test creates an approved volunteer, so run it last to avoid changing earlier report totals.
    // Test 8i deactivates this account and increments token_version; restore both sides
    // of the fixture and log in again so the profile request uses a current active session.
    await db.query(`UPDATE volunteers SET account_status = 'ACTIVE' WHERE id = $1`, [vol2026Id]);
    await db.query(
      `UPDATE users SET status = 'ACTIVE' WHERE id = (SELECT user_id FROM volunteers WHERE id = $1)`,
      [vol2026Id],
    );
    const bloodConnectLogin = await client.post('/api/v1/auth/login', {
      email: 'ananya.26bcaa101@kristujayanti.com',
      password: 'Volunteer@123',
    });
    expect(bloodConnectLogin.status).toBe(200);
    vol2026Token = bloodConnectLogin.body.data.accessToken;
    await db.query(
      `UPDATE volunteers
       SET blood_group = 'O+', blood_connect_contact_consent = TRUE
       WHERE id = $1`,
      [vol2026Id],
    );
    await db.query(
      `UPDATE volunteers
       SET blood_group = 'AB+', blood_connect_contact_consent = FALSE
       WHERE id = $1`,
      [vol2027Id],
    );

    const initialDirectory = await client.get('/api/v1/volunteers/blood-connect', superAdminToken);
    expect(initialDirectory.status).toBe(200);
    expect(initialDirectory.body.data.length).toBeGreaterThanOrEqual(2);
    expect(initialDirectory.body.data.find((row: { registration_number: string }) => row.registration_number === '26BCAA101')).toMatchObject({
      registration_number: '26BCAA101',
      blood_group: 'O+',
      mobile_number: expect.any(String),
    });

    const departmentDirectory = await client.get('/api/v1/volunteers/blood-connect', csAdminToken);
    expect(departmentDirectory.status).toBe(200);
    expect(departmentDirectory.body.data.map((row: { registration_number: string }) => row.registration_number)).toContain('27BTEST998');
    expect((await client.get('/api/v1/volunteers/blood-connect', sharedLeaderToken)).status).toBe(200);
    expect((await client.get('/api/v1/volunteers/blood-connect', vol2026Token)).status).toBe(403);
    expect((await client.get('/api/v1/volunteers/blood-connect')).status).toBe(401);
    const secretaryLogin = await client.post('/api/v1/auth/login', { email: 'cstd.secretary@kristujayanti.com', password: 'Password@123' });
    expect(secretaryLogin.status).toBe(200);
    expect((await client.get('/api/v1/volunteers/blood-connect', secretaryLogin.body.data.accessToken)).status).toBe(200);

    const filtered = await client.get('/api/v1/volunteers/blood-connect?bloodGroup=O%2B', superAdminToken);
    expect(filtered.body.data.map((row: { registration_number: string }) => row.registration_number))
      .toEqual(['26BCAA101']);

    const afterRevocation = await client.get('/api/v1/volunteers/blood-connect', superAdminToken);
    expect(afterRevocation.body.data.map((row: { registration_number: string }) => row.registration_number)).toContain('26BCAA101');

    const registration = await client.post('/api/v1/auth/register', {
      fullName: 'Blood Connect Approval Test',
      dateOfBirth: '2005-05-05',
      registrationNumber: '26BCAA901',
      departmentId: csDeptId,
      course: 'BCA',
      batchId: batch2026Id,
      email: 'blood.connect.approval@kristujayanti.com',
      mobileNumber: '9876500901',
      password: 'Volunteer@123',
      confirmPassword: 'Volunteer@123',
      termsAccepted: true,
      bloodGroup: 'B+',
    });
    expect(registration.status).toBe(201);

    const pending = await db.query<{
      blood_group: string;
    }>(
      `SELECT blood_group, blood_connect_contact_consent
       FROM volunteer_applications WHERE id = $1`,
      [registration.body.data.applicationId],
    );
    expect(pending.rows[0]).toMatchObject({
      blood_group: 'B+',
    });

    const approval = await client.post(
      `/api/v1/volunteers/registrations/${registration.body.data.applicationId}/decision`,
      { action: 'approve', emailOwnershipVerified: true },
      superAdminToken,
    );
    expect(approval.status).toBe(200);

    const approved = await db.query<{
      blood_group: string;
    }>(
      `SELECT blood_group, blood_connect_contact_consent
       FROM volunteers WHERE registration_number = '26BCAA901'`,
    );
    expect(approved.rows[0]).toMatchObject({
      blood_group: 'B+',
    });

    const afterApproval = await client.get('/api/v1/volunteers/blood-connect?bloodGroup=B%2B', superAdminToken);
    expect(afterApproval.body.data.map((row: { registration_number: string }) => row.registration_number))
      .toContain('26BCAA901');

    const savedBloodGroup = await client.patch('/api/v1/auth/profile', { bloodGroup: 'AB-' }, vol2026Token);
    expect(savedBloodGroup.status).toBe(200);
    const updatedVolunteerProfile = await client.get('/api/v1/auth/me', vol2026Token);
    expect(updatedVolunteerProfile.body.data.volunteerProfile.blood_group).toBe('AB-');
  });

  it('4c. Admin dashboard attention lists include only each volunteer’s current semester', async () => {
    await db.query(`UPDATE eligibility_records SET status = 'ELIGIBLE' WHERE is_snapshot = FALSE`);

    const slots = await db.query<{ id: string }>(
      `SELECT bs.id
       FROM batch_semesters bs
       JOIN semesters s ON s.id = bs.semester_id
       WHERE bs.batch_id = $1 AND s.semester_number BETWEEN 1 AND 6`,
      [batch2026Id],
    );
    expect(slots.rows).toHaveLength(6);

    for (const slot of slots.rows) {
      await db.query(
        `INSERT INTO eligibility_records (
           volunteer_id, batch_semester_id, status, activities_completed, activities_required, is_snapshot
         ) VALUES ($1, $2, 'NOT_ELIGIBLE', 0, 2, FALSE)
         ON CONFLICT (volunteer_id, batch_semester_id) WHERE is_snapshot = FALSE
         DO UPDATE SET status = 'NOT_ELIGIBLE', activities_completed = 0, activities_required = 2`,
        [vol2026Id, slot.id],
      );
    }

    const universityDashboard = await client.get('/api/v1/dashboard', superAdminToken);
    expect(universityDashboard.status).toBe(200);
    expect(universityDashboard.body.data.volunteersRequiringAttention
      .filter((volunteer: { id: string }) => volunteer.id === vol2026Id)).toHaveLength(1);

    const departmentDashboard = await client.get('/api/v1/dashboard', csAdminToken);
    expect(departmentDashboard.status).toBe(200);
    expect(departmentDashboard.body.data.volunteersRequiringAttention
      .filter((volunteer: { id: string }) => volunteer.id === vol2026Id)).toHaveLength(1);
  });

  it('8j. Removing a student convenor revokes only the assignment and preserves the volunteer account', async () => {
    const before = await db.query<{ user_id: string; email: string; token_version: number }>(
      `SELECT u.id AS user_id, u.email, u.token_version
       FROM volunteers v JOIN users u ON u.id = v.user_id
       WHERE v.registration_number = '27BTEST998'`,
    );
    expect(before.rows).toHaveLength(1);
    const user = before.rows[0];

    const assigned = await client.post(`/api/v1/departments/${commDeptId}/assignments`, {
      email: user.email,
      roleCode: 'DEPARTMENT_LEADER',
      accountMode: 'existing',
    }, superAdminToken);
    expect(assigned.status).toBe(201);
    const assignment = await db.query<{ id: string }>(
      `SELECT id FROM department_assignments
       WHERE user_id = $1 AND department_id = $2 AND is_active = TRUE`,
      [user.user_id, commDeptId],
    );
    expect(assignment.rows).toHaveLength(1);

    const refreshedStudentSession = await client.post('/api/v1/auth/login', {
      email: user.email,
      password: 'Volunteer@123',
    });
    expect(refreshedStudentSession.status).toBe(200);
    expect((await client.delete(`/api/v1/departments/${commDeptId}/assignments/${assignment.rows[0].id}`, refreshedStudentSession.body.data.accessToken)).status).toBe(403);

    const coordinatorSession = await client.post('/api/v1/auth/login', {
      email: 'comm.admin@kristujayanti.com',
      password: 'Password@123',
    });
    expect(coordinatorSession.status).toBe(200);
    const removed = await client.delete(`/api/v1/departments/${commDeptId}/assignments/${assignment.rows[0].id}`, coordinatorSession.body.data.accessToken);
    expect(removed.status).toBe(200);
    expect(removed.body.message).toBe('Department assignment revoked.');

    const after = await db.query<{ user_id: string; volunteer_id: string; role_code: string; assignment_active: boolean; token_version: number }>(
      `SELECT u.id AS user_id, v.id AS volunteer_id, r.code AS role_code,
              da.is_active AS assignment_active, u.token_version
       FROM users u
       JOIN volunteers v ON v.user_id = u.id
       JOIN roles r ON r.id = u.role_id
       JOIN department_assignments da ON da.user_id = u.id AND da.id = $2
       WHERE u.id = $1`,
      [user.user_id, assignment.rows[0].id],
    );
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0]).toMatchObject({ user_id: user.user_id, role_code: 'VOLUNTEER', assignment_active: false });
    expect(after.rows[0].volunteer_id).toBeTruthy();
    expect(after.rows[0].token_version).toBeGreaterThan(user.token_version);
  });
});
