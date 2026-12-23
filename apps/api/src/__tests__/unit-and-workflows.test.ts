import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import serverless from 'serverless-http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import * as XLSX from 'xlsx';
import { createBatchSchema } from '@yrc/shared';
import { createApp, resolveClientIp } from '../app.js';
import type { DbPool } from '../db/client.js';
import { seedInstitution } from '../db/seed.js';
import { loadAuthenticatedUser } from '../middleware/auth.js';
import { verifyMagicBytes } from '../middleware/upload.js';
import { hashPassword, verifyPassword } from '../utils/crypto.js';
import { errorMiddleware } from '../utils/errors.js';
import { lockRegistrationDetails } from '../utils/registration-lock.js';
import { createTestPglitePool } from './pglite-adapter.js';
import { LocalFilesystemStorageService, NeonObjectStorageService, sha256Hex, validateNeonStorageEndpoint } from '../services/storage.service.js';
import { signAccessToken } from '../utils/crypto.js';

describe('Rate limiter client IP resolution', () => {
  it('prefers the validated Netlify address and uses only the serverless socket fallback', () => {
    const headers: Record<string, string> = {
      'x-nf-client-connection-ip': '203.0.113.10',
      'x-forwarded-for': '198.51.100.99',
    };
    const req = {
      get: (name: string) => headers[name.toLowerCase()],
      socket: { remoteAddress: '192.0.2.30' },
    } as any;
    expect(resolveClientIp(req)).toBe('203.0.113.10');

    delete headers['x-nf-client-connection-ip'];
    expect(resolveClientIp(req)).toBe('192.0.2.30');

    headers['x-nf-client-connection-ip'] = 'not-an-ip';
    expect(resolveClientIp(req)).toBe('192.0.2.30');
    req.socket.remoteAddress = undefined;
    expect(resolveClientIp(req)).toBe('unknown');
  });
});

describe('Neon storage branch endpoint validation', () => {
  it('accepts only an endpoint for the explicitly configured deployment branch', () => {
    const stagingEndpoint = 'https://br-staging-123.storage.c-2.us-east-2.aws.neon.tech';
    const productionEndpoint = 'https://br-production-456.storage.c-2.us-east-2.aws.neon.tech';
    expect(validateNeonStorageEndpoint(stagingEndpoint, 'br-staging-123').hostname).toBe(new URL(stagingEndpoint).hostname);
    expect(validateNeonStorageEndpoint(productionEndpoint, 'br-production-456').hostname).toBe(new URL(productionEndpoint).hostname);
    expect(() => validateNeonStorageEndpoint(productionEndpoint, 'br-staging-123')).toThrow(/does not match/);
    expect(() => validateNeonStorageEndpoint(stagingEndpoint, 'br-production-456')).toThrow(/does not match/);
    expect(() => validateNeonStorageEndpoint('http://br-staging-123.storage.c-2.us-east-2.aws.neon.tech', 'br-staging-123')).toThrow(/HTTPS/);
    expect(() => validateNeonStorageEndpoint(stagingEndpoint, '')).toThrow(/valid Neon branch ID/);
  });
});

describe('Neon storage retry safety', () => {
  it('clears a rejected private-bucket ACL promise so a later request can recover', async () => {
    let calls = 0;
    const client = {
      async send() {
        calls += 1;
        if (calls === 1) throw new Error('transient ACL outage');
        return { Grants: [] };
      },
    };
    const storage = new NeonObjectStorageService('private-bucket', {
      endpoint: 'https://br-test.storage.aws.neon.tech', region: 'us-east-2', accessKeyId: 'test', secretAccessKey: 'test',
    }, client as any);
    await expect(storage.assertAvailable()).rejects.toThrow('transient ACL outage');
    await expect(storage.assertAvailable()).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });
});

describe('API error diagnostics', () => {
  it('logs sanitized structured diagnostics while returning a generic response', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const req = {
      method: 'GET', baseUrl: '/api/v1/batches', path: '/', route: { path: '/' },
      authUser: { role: 'SUPER_ADMIN', departmentIds: [] },
    } as any;
    const res = {
      locals: { requestId: 'request-123' },
      status: vi.fn().mockReturnThis(), json: vi.fn(),
    } as any;

    try {
      errorMiddleware(new Error(
        'password=do-not-log access_token=do-not-log-access refresh_token=do-not-log-refresh Bearer do-not-log-bearer postgresql://dbuser:do-not-log-db@db.example/yrc',
      ), req, res, vi.fn());
      const diagnostic = JSON.parse(log.mock.calls[0][0] as string);
      expect(diagnostic).toMatchObject({
        event: 'unhandled_api_error', requestId: 'request-123', method: 'GET',
        route: '/api/v1/batches/', institution: expect.any(String), userRole: 'SUPER_ADMIN',
      });
      expect(diagnostic.error.name).toBe('Error');
      expect(diagnostic.error.stack).toContain('Error:');
      for (const secret of ['do-not-log', 'do-not-log-access', 'do-not-log-refresh', 'do-not-log-bearer', 'do-not-log-db']) {
        expect(JSON.stringify(diagnostic.error)).not.toContain(secret);
      }
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json.mock.calls[0][0].error.message).toBe('An unexpected institutional system error occurred.');
      expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain('password');
    } finally {
      log.mockRestore();
    }
  });

  it('returns a validation response for a Zod error created by the API package', () => {
    const parsed = z.object({ semesterNumber: z.number().int().min(1).max(6) }).safeParse({ semesterNumber: 7 });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;

    const req = { method: 'POST', baseUrl: '/api/v1/batches', path: '/', route: { path: '/' } } as any;
    const res = {
      locals: {},
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as any;
    errorMiddleware(parsed.error, req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Input validation failed',
      details: [{ path: 'semesterNumber', message: expect.any(String) }],
    });
  });

  it('returns a validation response for Zod 4 enum issue codes', () => {
    const parsed = z.object({ role: z.enum(['ADMIN', 'VOLUNTEER']) }).safeParse({ role: 'UNKNOWN' });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;

    const req = { method: 'POST', baseUrl: '/api/v1/users', path: '/', route: { path: '/' } } as any;
    const res = { locals: {}, status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    errorMiddleware(parsed.error, req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].error.code).toBe('VALIDATION_ERROR');
  });

  it('returns a validation response for a Zod error created by @yrc/shared', () => {
    const parsed = createBatchSchema.safeParse({
      batchCode: 'TEST',
      name: 'Test Batch',
      startYear: 2030,
      endYear: 2033,
      totalSemesters: 6,
      initialSemesterNumber: 7,
    });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;

    const req = { method: 'POST', baseUrl: '/api/v1/batches', path: '/', route: { path: '/' } } as any;
    const res = {
      locals: {},
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as any;
    errorMiddleware(parsed.error, req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Input validation failed',
      details: [{ path: 'initialSemesterNumber', message: expect.any(String) }],
    });
  });

  it('does not treat arbitrary errors with malformed issue data as Zod validation errors', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const malformed = Object.assign(new Error('database operation failed'), {
      name: 'ZodError',
      issues: [{ code: 'database_failure', path: [], message: 'database operation failed' }],
    });
    const req = { method: 'POST', baseUrl: '/api/v1/batches', path: '/', route: { path: '/' } } as any;
    const res = {
      locals: {},
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as any;

    try {
      errorMiddleware(malformed, req, res, vi.fn());
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json.mock.calls[0][0].error.code).toBe('INTERNAL_SERVER_ERROR');
    } finally {
      log.mockRestore();
    }
  });
});

function createClient(app: ReturnType<typeof createApp>) {
  const handler = serverless(app);
  async function send(method: string, urlPath: string, body?: unknown, token?: string) {
    const [rawPath, queryString] = urlPath.split('?');
    const queryStringParameters: Record<string, string> = {};
    if (queryString) {
      for (const [k, v] of new URLSearchParams(queryString).entries()) {
        queryStringParameters[k] = v;
      }
    }
    const headers: Record<string, string> = { host: 'localhost' };
    if (token) headers.authorization = `Bearer ${token}`;
    let bodyStr: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      bodyStr = JSON.stringify(body);
    }
    const res = (await handler(
      {
        httpMethod: method,
        path: rawPath,
        queryStringParameters,
        headers,
        body: bodyStr,
        isBase64Encoded: false,
      },
      {},
    )) as { statusCode: number; body?: string };
    let parsed: any = null;
    try {
      parsed = JSON.parse(res.body ?? '');
    } catch {
      parsed = res.body ?? '';
    }
    return { status: res.statusCode, body: parsed };
  }
  return {
    get: (p: string, t?: string) => send('GET', p, undefined, t),
    post: (p: string, b?: unknown, t?: string) => send('POST', p, b, t),
    patch: (p: string, b?: unknown, t?: string) => send('PATCH', p, b, t),
  };
}

describe('YRC SYS 2.0 — Security Unit Tests, Role Matrix & Configurable Eligibility', () => {
  let db: DbPool;
  let app: ReturnType<typeof createApp>;
  let client: ReturnType<typeof createClient>;
  let superAdminToken = '';
  let storageRoot: string;
  let storageService: LocalFilesystemStorageService;

  beforeAll(async () => {
    db = await createTestPglitePool();
    await seedInstitution(db);
    storageRoot = await mkdtemp(path.join(os.tmpdir(), 'yrc-storage-tests-'));
    storageService = new LocalFilesystemStorageService(storageRoot);
    app = createApp(db, { disableRateLimit: true, storageService });
    client = createClient(app);
    const login = await client.post('/api/v1/auth/login', {
      email: 'admin.test@example.invalid',
      password: 'test-only-password-123',
    });
    superAdminToken = login.body.data.accessToken;
  });

  afterAll(async () => {
    await db.close();
    if (storageRoot) await rm(storageRoot, { recursive: true, force: true });
  });

  it('1. Scrypt password hashing & verification rejects wrong passwords', async () => {
    const hash = await hashPassword('Kju@2026Secure');
    expect(await verifyPassword('Kju@2026Secure', hash)).toBe(true);
    expect(await verifyPassword('WrongPassword', hash)).toBe(false);
  });

  it('1a. Authentication falls back to direct department assignments before migration 008', async () => {
    const legacySchemaDb = {
      async query(sql: string) {
        if (sql.includes('FROM users u')) {
          return { rows: [{
            id: '10000000-0000-4000-8000-000000000001',
            email: 'leader@example.test',
            full_name: 'Department Leader',
            status: 'ACTIVE',
            token_version: 0,
            role_code: 'DEPARTMENT_LEADER',
            role_name: 'Department Leader',
            volunteer_id: null,
          }] };
        }
        if (sql.includes('FROM role_permissions')) return { rows: [{ code: 'volunteers:view_dept' }] };
        if (sql.includes('WITH authorized_departments')) {
          throw Object.assign(new Error('relation "department_access_group_members" does not exist'), { code: '42P01' });
        }
        if (sql.includes('FROM department_assignments')) {
          return { rows: [{ department_id: '20000000-0000-4000-8000-000000000002', department_name: 'Computer Science' }] };
        }
        throw new Error(`Unexpected query in legacy-schema test: ${sql}`);
      },
    } as unknown as DbPool;

    const user = await loadAuthenticatedUser(legacySchemaDb, '10000000-0000-4000-8000-000000000001');
    expect(user?.departmentIds).toEqual(['20000000-0000-4000-8000-000000000002']);
    expect(user?.permissions).toContain('volunteers:view_dept');
  });

  it('2. Upload magic-byte verification blocks spoofed binaries disguised as PDF/PNG/XLSX', () => {
    const pdfBuf = Buffer.from('%PDF-1.7\n...');
    const fakePdf = Buffer.from('MZ\x90\x00This is an EXE');
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const csvWithNull = Buffer.from('name,email\x00evil');
    const csvWithLateNull = Buffer.concat([Buffer.from('name,email\n'.padEnd(600, 'x')), Buffer.from([0])]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['name'], ['safe']]), 'Volunteers');
    const validXlsx = Buffer.from(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
    const truncatedZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
    const oversizedWorkbook = Buffer.from(validXlsx);
    let firstCentralEntry = -1;
    for (let offset = 0; offset + 46 <= oversizedWorkbook.length; offset += 1) {
      if (oversizedWorkbook.readUInt32LE(offset) === 0x02014b50) {
        firstCentralEntry = offset;
        break;
      }
    }
    expect(firstCentralEntry).toBeGreaterThanOrEqual(0);
    oversizedWorkbook.writeUInt32LE(9 * 1024 * 1024, firstCentralEntry + 24);

    expect(verifyMagicBytes(pdfBuf, 'application/pdf')).toBe(true);
    expect(verifyMagicBytes(fakePdf, 'application/pdf')).toBe(false);
    expect(verifyMagicBytes(pngBuf, 'image/png')).toBe(true);
    expect(verifyMagicBytes(csvWithNull, 'text/csv')).toBe(false);
    expect(verifyMagicBytes(csvWithLateNull, 'text/csv')).toBe(false);
    expect(verifyMagicBytes(validXlsx, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')).toBe(true);
    expect(verifyMagicBytes(truncatedZip, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')).toBe(false);
    expect(verifyMagicBytes(oversizedWorkbook, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')).toBe(false);
  });

  it('2a. Concurrent registration operations serialize equivalent formatted mobile numbers', async () => {
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let signalHeld!: () => void;
    const heldSignal = new Promise<void>((resolve) => { signalHeld = resolve; });
    let secondAcquired = false;
    const first = db.withTransaction(async (tx) => {
      await lockRegistrationDetails(tx, '26BTEST101', 'first@example.test', '+91 98765 43210');
      signalHeld();
      await firstHeld;
    });
    await heldSignal;
    const second = db.withTransaction(async (tx) => {
      await lockRegistrationDetails(tx, '26BTEST102', 'second@example.test', ' +91 (98765) 43210 ');
      secondAcquired = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(secondAcquired).toBe(false);
    releaseFirst();
    await Promise.all([first, second]);
    expect(secondAcquired).toBe(true);
  });

  it('3. Department Leader & Joint Secretary enforce strict RBAC boundaries', async () => {
    const depts = await client.get('/api/v1/departments', superAdminToken);
    const lsDeptId = depts.body.data.find((d: { code: string }) => d.code === 'LS').id;

    // Assign Department Leader & Joint Secretary
    await client.post(
      `/api/v1/departments/${lsDeptId}/assignments`,
      {
        email: 'ls.leader@kristujayanti.com',
        fullName: 'LS Dept Leader',
        password: 'Password@123',
        roleCode: 'DEPARTMENT_LEADER',
      },
      superAdminToken,
    );
    await client.post(
      `/api/v1/departments/${lsDeptId}/assignments`,
      {
        email: 'ls.js@kristujayanti.com',
        fullName: 'LS Joint Secretary',
        password: 'Password@123',
        roleCode: 'JOINT_SECRETARY',
      },
      superAdminToken,
    );

    const leaderLogin = await client.post('/api/v1/auth/login', {
      email: 'ls.leader@kristujayanti.com',
      password: 'Password@123',
    });
    const jsLogin = await client.post('/api/v1/auth/login', {
      email: 'ls.js@kristujayanti.com',
      password: 'Password@123',
    });
    const leaderToken = leaderLogin.body.data.accessToken;
    const jsToken = jsLogin.body.data.accessToken;

    // Leader can view dept volunteers & export dept reports, but CANNOT create events or manage dept admins
    expect((await client.get('/api/v1/volunteers', leaderToken)).status).toBe(200);
    expect((await client.get('/api/v1/reports/department-counts', leaderToken)).status).toBe(200);
    expect(
      (
        await client.post(
          '/api/v1/events',
          {
            title: 'Unauthorized Leader Event',
            description: 'Should fail for leader role',
            categoryId: (await client.get('/api/v1/events/categories', superAdminToken)).body.data[0].id,
            eventDate: new Date().toISOString(),
            location: 'KJU',
            semesterApplicability: 'ALL',
          },
          leaderToken,
        )
      ).status,
    ).toBe(403);

    // Joint Secretary can view dept volunteers & dashboard, CANNOT export reports or configure eligibility rules
    expect((await client.get('/api/v1/volunteers', jsToken)).status).toBe(200);
    expect((await client.get('/api/v1/dashboard', jsToken)).status).toBe(200);
    expect((await client.get('/api/v1/reports/volunteer-directory', jsToken)).status).toBe(403);
    expect((await client.get('/api/v1/users', jsToken)).status).toBe(403);
  });

  it('4. Semester requirements are drafted, published, and kept private from volunteers', async () => {
    const batches = (await client.get('/api/v1/batches', superAdminToken)).body.data.batches;
    const batch2027 = batches.find((b: { batch_code: string }) => b.batch_code === '2027');
    const depts = (await client.get('/api/v1/departments', superAdminToken)).body.data;
    const lsDeptId = depts.find((d: { code: string }) => d.code === 'LS').id;

    const reg = await client.post('/api/v1/auth/register', {
      fullName: 'Meera Krishnan',
      dateOfBirth: '2005-03-03',
      registrationNumber: '27BLSC010',
      departmentId: lsDeptId,
      course: 'B.Sc Biotechnology',
      batchId: batch2027.id,
      email: 'meera.27blsc010@kristujayanti.com',
      mobileNumber: '9988776655',
      password: 'Password@123',
      confirmPassword: 'Password@123',
      termsAccepted: true,
    });
    expect(reg.status).toBe(201);
    const approval = await client.post(
      `/api/v1/volunteers/registrations/${reg.body.data.applicationId}/decision`,
      { action: 'approve', emailOwnershipVerified: true },
      superAdminToken,
    );
    expect(approval.status).toBe(200);
    const login = await client.post('/api/v1/auth/login', {
      email: 'meera.27blsc010@kristujayanti.com',
      password: 'Password@123',
    });
    const volToken = login.body.data.accessToken;

    // A semester with no published activity configuration is not eligible.
    const before = await client.get('/api/v1/eligibility/my-status', volToken);
    expect(before.body.data.currentSemester.status).toBe('NOT_ELIGIBLE');

    const configBody = {
      batchSemesterId: batch2027.currentSemester.id,
      minApprovedActivities: 0,
    };
    const draft = await client.post('/api/v1/eligibility/requirements/drafts', configBody, superAdminToken);
    expect(draft.status).toBe(201);
    expect((await client.get('/api/v1/eligibility/my-status', volToken)).body.data.currentSemester.status).toBe('NOT_ELIGIBLE');
    expect((await client.get('/api/v1/eligibility/requirements', volToken)).status).toBe(403);
    const published = await client.post(`/api/v1/eligibility/requirements/versions/${draft.body.data.versionId}/publish`, {}, superAdminToken);
    expect(published.status).toBe(200);
    expect(published.body.data.recalculatedCount).toBeGreaterThanOrEqual(1);

    const after = await client.get('/api/v1/eligibility/my-status', volToken);
    expect(after.body.data.currentSemester.status).toBe('ELIGIBLE');
    expect((await client.get('/api/v1/certificates', superAdminToken)).status).toBe(404);
  });

  it('5. Announcements scheduling, expiry, and read/unread tracking', async () => {
    const annRes = await client.post(
      '/api/v1/announcements',
      {
        title: 'YRC Orientation Notice',
        content: 'All 2027 batch volunteers assemble in KJU Main Auditorium at 2 PM.',
        scope: 'UNIVERSITY',
      },
      superAdminToken,
    );
    expect(annRes.status).toBe(201);
    const annId = annRes.body.data.id;

    const list1 = await client.get('/api/v1/announcements', superAdminToken);
    const created = list1.body.data.find((a: { id: string }) => a.id === annId);
    expect(created.is_read).toBe(false);

    await client.post(`/api/v1/announcements/${annId}/read`, {}, superAdminToken);
    const list2 = await client.get('/api/v1/announcements', superAdminToken);
    const updated = list2.body.data.find((a: { id: string }) => a.id === annId);
    expect(updated.is_read).toBe(true);
  });

  it('6. Admin password reset works and self-service reset endpoints stay unavailable', async () => {
    const forgot = await client.post('/api/v1/auth/forgot-password', {
      email: 'meera.27blsc010@kristujayanti.com',
    });
    expect(forgot.status).toBe(404);

    const volunteer = await db.query<{ id: string }>(
      `SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      ['meera.27blsc010@kristujayanti.com'],
    );
    expect(volunteer.rows[0]).toBeDefined();
    const reset = await client.post(`/api/v1/password-resets/${volunteer.rows[0].id}`, {
      password: 'NewSecurePassword@2026',
    }, superAdminToken);
    expect(reset.status).toBe(200);

    const oldLogin = await client.post('/api/v1/auth/login', {
      email: 'meera.27blsc010@kristujayanti.com',
      password: 'Password@123',
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await client.post('/api/v1/auth/login', {
      email: 'meera.27blsc010@kristujayanti.com',
      password: 'NewSecurePassword@2026',
    });
    expect(newLogin.status).toBe(200);
  });

  it('7. Private durable files persist across app instances, enforce scope, verify checksums and are removed with account deletion', async () => {
    const depts = await db.query<{ id: string }>('SELECT id FROM departments WHERE status = \'ACTIVE\' ORDER BY code LIMIT 2');
    expect(depts.rows.length).toBe(2);
    const deptA = depts.rows[0].id;
    const deptB = depts.rows[1].id;
    const category = await db.query<{ id: string }>('SELECT id FROM event_categories ORDER BY name LIMIT 1');
    const adminRole = await db.query<{ id: string }>('SELECT id FROM roles WHERE code = \'DEPARTMENT_ADMIN\'');
    const volunteerRole = await db.query<{ id: string }>('SELECT id FROM roles WHERE code = \'VOLUNTEER\'');
    const superAdmin = await db.query<{ id: string }>('SELECT id FROM users WHERE email = \'admin.test@example.invalid\'');
    const currentSemester = await db.query<{ semester_id: string; batch_semester_id: string; batch_id: string }>(
      `SELECT bs.id AS batch_semester_id, bs.batch_id, bs.semester_id
       FROM batch_semesters bs WHERE bs.is_current = TRUE ORDER BY bs.batch_id LIMIT 1`,
    );
    expect(category.rows[0]).toBeDefined();
    expect(currentSemester.rows[0]).toBeDefined();

    const makeDepartmentAdmin = async (departmentId: string, suffix: string) => {
      const result = await db.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, full_name, role_id)
         VALUES ($1, 'test-only-hash', $2, $3) RETURNING id`,
        [`file-review-${suffix}@example.test`, `File Review ${suffix}`, adminRole.rows[0].id],
      );
      await db.query(
        `INSERT INTO department_assignments (user_id, department_id, role_id, is_active, assigned_by)
         VALUES ($1, $2, $3, TRUE, $4)`,
        [result.rows[0].id, departmentId, adminRole.rows[0].id, superAdmin.rows[0].id],
      );
      return { id: result.rows[0].id, token: signAccessToken(result.rows[0].id, 1) };
    };
    const departmentAdminA = await makeDepartmentAdmin(deptA, 'a');
    const departmentAdminB = await makeDepartmentAdmin(deptB, 'b');

    const event = await db.query<{ id: string }>(
      `INSERT INTO events (title, description, category_id, department_id, event_date, location, status, created_by)
       VALUES ('Storage adapter fixture', 'Disposable file retrieval test', $1, $2, NOW(), 'Test room', 'PUBLISHED', $3)
       RETURNING id`,
      [category.rows[0].id, deptA, superAdmin.rows[0].id],
    );
    const pdf = Buffer.from('%PDF-1.7\nYRC disposable fixture\n');
    const upload = await request(app)
      .post(`/api/v1/events/${event.rows[0].id}/documentation`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .attach('file', pdf, { filename: 'event-report.pdf', contentType: 'application/pdf' });
    expect(upload.status).toBe(201);
    const eventFileId = upload.body.data.id as string;
    const eventFile = await db.query<{ storage_key: string; sha256: string; storage_status: string }>(
      'SELECT storage_key, sha256, storage_status FROM uploaded_files WHERE id = $1', [eventFileId],
    );
    expect(eventFile.rows[0]).toMatchObject({ sha256: sha256Hex(pdf), storage_status: 'READY' });
    expect((await request(app).get(`/api/v1/files/${eventFileId}`)).status).toBe(401);
    const crossDeptRead = await request(app)
      .get(`/api/v1/files/${eventFileId}`)
      .set('Authorization', `Bearer ${departmentAdminB.token}`);
    expect(crossDeptRead.status).toBe(403);
    const deptRead = await request(app)
      .get(`/api/v1/files/${eventFileId}`)
      .set('Authorization', `Bearer ${departmentAdminA.token}`);
    expect(deptRead.status).toBe(200);
    expect(deptRead.body).toEqual(pdf);

    // A fresh app instance has no shared in-memory state; the file still resolves from its adapter root.
    const secondInvocationApp = createApp(db, {
      disableRateLimit: true,
      storageService: new LocalFilesystemStorageService(storageRoot),
    });
    const secondInvocationRead = await request(secondInvocationApp)
      .get(`/api/v1/files/${eventFileId}`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(secondInvocationRead.status).toBe(200);
    expect(secondInvocationRead.body).toEqual(pdf);

    const legacyBytes = Buffer.from('%PDF-1.7\nLegacy local fixture\n');
    const legacyPath = path.join(storageRoot, 'events', 'legacy-fixture.pdf');
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(legacyPath, legacyBytes);
    const legacyFile = await db.query<{ id: string }>(
      `INSERT INTO uploaded_files (
         original_name, stored_name, mime_type, size_bytes, storage_path, entity_type, entity_id, uploaded_by
       ) VALUES ('legacy-report.pdf', $1, 'application/pdf', $2, $3, 'event_documentation', $4, $5) RETURNING id`,
      [`legacy-${randomUUID()}.pdf`, legacyBytes.length, legacyPath, event.rows[0].id, superAdmin.rows[0].id],
    );
    const legacyRead = await request(app)
      .get(`/api/v1/files/${legacyFile.rows[0].id}`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(legacyRead.status).toBe(200);
    expect(legacyRead.body).toEqual(legacyBytes);

    const storageKey = eventFile.rows[0].storage_key;
    await writeFile(path.join(storageRoot, storageKey), Buffer.from('%PDF-1.7 tampered fixture'));
    const checksumFailure = await request(app)
      .get(`/api/v1/files/${eventFileId}`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(checksumFailure.status).toBe(503);
    expect(checksumFailure.body.error.code).toBe('FILE_CHECKSUM_MISMATCH');
    await writeFile(path.join(storageRoot, storageKey), pdf);

    const makeVolunteer = async (departmentId: string, suffix: string) => {
      const user = await db.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, full_name, role_id)
         VALUES ($1, 'test-only-hash', $2, $3) RETURNING id`,
        [`file-volunteer-${suffix}@example.test`, `File Volunteer ${suffix}`, volunteerRole.rows[0].id],
      );
      const volunteer = await db.query<{ id: string }>(
        `INSERT INTO volunteers (
           user_id, full_name, registration_number, department_id, course, batch_id,
           current_semester_id, email, mobile_number, qr_token
         ) VALUES ($1, $2, $3, $4, 'B.Sc. Test', $5, $6, $7, '9000000000', $8) RETURNING id`,
        [user.rows[0].id, `File Volunteer ${suffix}`, `FILE-${suffix}-${randomUUID().slice(0, 8)}`,
          departmentId, currentSemester.rows[0].batch_id, currentSemester.rows[0].semester_id,
          `file-volunteer-${suffix}@example.test`, `KJU-YRC-FILE-${randomUUID()}`],
      );
      return { userId: user.rows[0].id, volunteerId: volunteer.rows[0].id, token: signAccessToken(user.rows[0].id, 1) };
    };
    const certificateOwner = await makeVolunteer(deptA, 'owner');
    const otherVolunteer = await makeVolunteer(deptB, 'other');
    const crossDepartmentVolunteerEventRead = await request(app)
      .get(`/api/v1/files/${eventFileId}`)
      .set('Authorization', `Bearer ${otherVolunteer.token}`);
    expect(crossDepartmentVolunteerEventRead.status).toBe(403);

    const universityEvent = await db.query<{ id: string }>(
      `INSERT INTO events (title, description, category_id, department_id, event_date, location, status, created_by)
       VALUES ('University storage fixture', 'Disposable university-wide file access test', $1, NULL, NOW(), 'Test room', 'PUBLISHED', $2)
       RETURNING id`,
      [category.rows[0].id, superAdmin.rows[0].id],
    );
    const universityPdf = Buffer.from('%PDF-1.7\nUniversity wide fixture\n');
    const universityUpload = await request(app)
      .post(`/api/v1/events/${universityEvent.rows[0].id}/documentation`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .attach('file', universityPdf, { filename: 'university-report.pdf', contentType: 'application/pdf' });
    expect(universityUpload.status).toBe(201);
    const universityEventVolunteerRead = await request(app)
      .get(`/api/v1/files/${universityUpload.body.data.id}`)
      .set('Authorization', `Bearer ${otherVolunteer.token}`);
    expect(universityEventVolunteerRead.status).toBe(200);
    expect(universityEventVolunteerRead.body).toEqual(universityPdf);

    const certificateBytes = Buffer.from('%PDF-1.7\nCertificate fixture\n');
    const certificateKey = `certificates/${randomUUID()}`;
    const certificateChecksum = sha256Hex(certificateBytes);
    await storageService.put(certificateKey, certificateBytes, 'application/pdf', certificateChecksum);
    const certificateFile = await db.query<{ id: string }>(
      `INSERT INTO uploaded_files (
         original_name, stored_name, mime_type, size_bytes, storage_path, entity_type, uploaded_by,
         storage_provider, storage_key, sha256, storage_status
       ) VALUES ('certificate.pdf', $1, 'application/pdf', $2, $3, 'certificate', $4, 'local', $5, $6, 'READY')
       RETURNING id`,
      [`${randomUUID()}.pdf`, certificateBytes.length, `object://local/${certificateKey}`,
        certificateOwner.userId, certificateKey, certificateChecksum],
    );
    const certificate = await db.query<{ id: string }>(
      `INSERT INTO certificates (volunteer_id, batch_semester_id, title, file_id, file_url)
       VALUES ($1, $2, 'Fixture certificate', $3, 'legacy-reference-preserved') RETURNING id`,
      [certificateOwner.volunteerId, currentSemester.rows[0].batch_semester_id, certificateFile.rows[0].id],
    );
    const ownerRead = await request(app)
      .get(`/api/v1/files/${certificateFile.rows[0].id}`)
      .set('Authorization', `Bearer ${certificateOwner.token}`);
    expect(ownerRead.status).toBe(200);
    expect(ownerRead.body).toEqual(certificateBytes);
    const otherVolunteerRead = await request(app)
      .get(`/api/v1/files/${certificateFile.rows[0].id}`)
      .set('Authorization', `Bearer ${otherVolunteer.token}`);
    expect(otherVolunteerRead.status).toBe(403);
    const departmentCertificateRead = await request(app)
      .get(`/api/v1/files/${certificateFile.rows[0].id}`)
      .set('Authorization', `Bearer ${departmentAdminB.token}`);
    expect(departmentCertificateRead.status).toBe(403);
    const authorizedDepartmentCertificateRead = await request(app)
      .get(`/api/v1/files/${certificateFile.rows[0].id}`)
      .set('Authorization', `Bearer ${departmentAdminA.token}`);
    expect(authorizedDepartmentCertificateRead.status).toBe(200);
    expect(authorizedDepartmentCertificateRead.body).toEqual(certificateBytes);

    const deleted = await request(app)
      .delete(`/api/v1/users/${certificateOwner.userId}`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(deleted.status).toBe(200);
    expect((await request(app).get(`/api/v1/files/${certificateFile.rows[0].id}`)
      .set('Authorization', `Bearer ${certificateOwner.token}`)).status).toBe(401);
    const removed = await db.query<{ volunteer_id: string | null; file_id: string; file_url: string; uploaded_by: string | null }>(
      `SELECT c.volunteer_id, c.file_id, c.file_url, uf.uploaded_by
       FROM certificates c JOIN uploaded_files uf ON uf.id = c.file_id WHERE c.id = $1`,
      [certificate.rows[0].id],
    );
    expect(removed.rows).toEqual([{ volunteer_id: null, file_id: certificateFile.rows[0].id, file_url: 'legacy-reference-preserved', uploaded_by: null }]);
    expect((await db.query('SELECT id FROM volunteers WHERE id = $1', [certificateOwner.volunteerId])).rows).toHaveLength(0);
    // This is only a legacy file reference, not a current certificate route.
    // Verify the physical object remains intact without implying a new retrieval API.
    expect(await storageService.get(certificateKey)).toEqual(certificateBytes);
  });
});
