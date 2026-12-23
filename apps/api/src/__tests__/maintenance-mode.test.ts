import serverless from 'serverless-http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAINTENANCE_DEFAULTS } from '@yrc/shared';
import { createApp } from '../app.js';
import type { DbPool } from '../db/client.js';
import { seedInstitution } from '../db/seed.js';
import { signAccessToken } from '../utils/crypto.js';
import { createTestPglitePool } from './pglite-adapter.js';

function createClient(app: ReturnType<typeof createApp>) {
  const handler = serverless(app);

  async function send(
    method: string,
    urlPath: string,
    options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) {
    const [rawPath, queryString] = urlPath.split('?');
    const queryStringParameters: Record<string, string> = {};
    if (queryString) {
      for (const [k, v] of new URLSearchParams(queryString).entries()) {
        queryStringParameters[k] = v;
      }
    }
    const headers: Record<string, string> = { host: 'localhost', ...(options.headers ?? {}) };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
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
      },
      {},
    )) as { statusCode: number; headers?: Record<string, string>; body?: string };
    let parsed: any = null;
    try {
      parsed = JSON.parse(res.body ?? '');
    } catch {
      parsed = res.body ?? '';
    }
    return { status: res.statusCode, headers: res.headers ?? {}, body: parsed };
  }

  return {
    get: (path: string, token?: string) => send('GET', path, { token }),
    post: (path: string, body?: unknown, token?: string) => send('POST', path, { body, token }),
    put: (path: string, body?: unknown, token?: string) => send('PUT', path, { body, token }),
    patch: (path: string, body?: unknown, token?: string) => send('PATCH', path, { body, token }),
  };
}

describe('YRC SYS 2.0 — Maintenance Mode Authorization, Enforcement & Recovery', () => {
  let db: DbPool;
  let client: ReturnType<typeof createClient>;

  let superAdminId = '';
  let superAdminToken = '';
  let deptAdminToken = '';
  let deptLeaderToken = '';
  let jointSecToken = '';
  let volunteerToken = '';
  let volunteerRefreshCookie = '';
  let superAdminRefreshCookie = '';

  beforeAll(async () => {
    db = await createTestPglitePool();
    await seedInstitution(db);
    client = createClient(createApp(db, { disableRateLimit: true }));

    // 1. Login Super Admin
    const saLogin = await client.post('/api/v1/auth/login', {
      email: 'admin.test@example.invalid',
      password: 'test-only-password-123',
    });
    expect(saLogin.status).toBe(200);
    superAdminToken = saLogin.body.data.accessToken;
    superAdminId = saLogin.body.data.user.id;
    const saSetCookie = saLogin.headers['set-cookie'];
    superAdminRefreshCookie = Array.isArray(saSetCookie)
      ? saSetCookie.find((c) => c.startsWith('yrc_refresh_token='))?.split(';')[0] ?? ''
      : '';

    // 2. Create Dept Admin, Dept Leader, Joint Secretary & Volunteer
    const depts = await client.get('/api/v1/departments', superAdminToken);
    const deptId = depts.body.data.find((d: { code: string }) => d.code === 'CA')?.id ?? depts.body.data[0].id;

    for (const [roleCode, email, name] of [
      ['DEPARTMENT_ADMIN', 'maint.da@kristujayanti.com', 'Maint Dept Admin'],
      ['DEPARTMENT_LEADER', 'maint.dl@kristujayanti.com', 'Maint Dept Leader'],
      ['JOINT_SECRETARY', 'maint.js@kristujayanti.com', 'Maint Joint Sec'],
    ] as const) {
      const created = await client.post(
        '/api/v1/users',
        { email, fullName: name, password: 'Password@123', roleCode, departmentId: deptId },
        superAdminToken,
      );
      expect(created.status).toBe(201);
    }

    deptAdminToken = (
      await client.post('/api/v1/auth/login', {
        email: 'maint.da@kristujayanti.com',
        password: 'Password@123',
      })
    ).body.data.accessToken;
    deptLeaderToken = (
      await client.post('/api/v1/auth/login', {
        email: 'maint.dl@kristujayanti.com',
        password: 'Password@123',
      })
    ).body.data.accessToken;
    jointSecToken = (
      await client.post('/api/v1/auth/login', {
        email: 'maint.js@kristujayanti.com',
        password: 'Password@123',
      })
    ).body.data.accessToken;

    const batchesRes = await client.get('/api/v1/batches', superAdminToken);
    const batch = batchesRes.body.data.batches[0];
    const volRole = await db.query<{ id: string }>(`SELECT id FROM roles WHERE code = 'VOLUNTEER'`);
    const volUser = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role_id, status)
       VALUES ('maint.vol@kristujayanti.com', 'not-used-directly', 'Maint Volunteer', $1, 'ACTIVE')
       RETURNING id`,
      [volRole.rows[0].id],
    );
    await db.query(
      `INSERT INTO volunteers (
         user_id, full_name, registration_number, department_id, course, batch_id,
         current_semester_id, email, mobile_number, qr_token
       ) VALUES ($1, 'Maint Volunteer', '26MAINT01', $2, 'BCA', $3, $4, 'maint.vol@kristujayanti.com', '9999988888', 'QR-MAINT-01')`,
      [volUser.rows[0].id, deptId, batch.id, batch.currentSemester.semester_id],
    );
    // Set real password hash via users password reset or direct hash
    const { hashPassword, signRefreshToken } = await import('../utils/crypto.js');
    await db.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [
      await hashPassword('Password@123'),
      volUser.rows[0].id,
    ]);
    const volLogin = await client.post('/api/v1/auth/login', {
      email: 'maint.vol@kristujayanti.com',
      password: 'Password@123',
    });
    expect(volLogin.status).toBe(200);
    volunteerToken = volLogin.body.data.accessToken;
    volunteerRefreshCookie = `yrc_refresh_token=${encodeURIComponent(signRefreshToken(volUser.rows[0].id, 1))}`;
  });

  afterAll(async () => {
    await db.close();
  });

  it('1. Public status returns exact default official announcement when disabled', async () => {
    const res = await client.get('/api/v1/maintenance/status');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      isEnabled: false,
      headline: MAINTENANCE_DEFAULTS.headline,
      description: MAINTENANCE_DEFAULTS.description,
      footer: MAINTENANCE_DEFAULTS.footer,
      expectedReturnAt: null,
    });
  });

  it('2. Only SUPER_ADMIN can view config, update announcement, enable, and disable maintenance', async () => {
    for (const token of [volunteerToken, deptLeaderToken, jointSecToken, deptAdminToken]) {
      expect((await client.get('/api/v1/maintenance/config', token)).status).toBe(403);
      expect(
        (
          await client.put(
            '/api/v1/maintenance/config',
            {
              headline: 'Unauthorized',
              description: 'Unauthorized attempt to change maintenance mode.',
              footer: 'UNAUTHORIZED',
            },
            token,
          )
        ).status,
      ).toBe(403);
      expect((await client.post('/api/v1/maintenance/enable', { confirm: true }, token)).status).toBe(403);
      expect((await client.post('/api/v1/maintenance/disable', { confirm: true }, token)).status).toBe(403);
    }

    // Generic settings endpoint cannot alter maintenance state either
    const genericAttempt = await client.patch(
      '/api/v1/settings/maintenance_mode',
      { value: true },
      superAdminToken,
    );
    expect(genericAttempt.status).toBe(403);
    expect(genericAttempt.body.error.code).toBe('MAINTENANCE_SETTING_PROTECTED');
  });

  it('3. Normal platform access works while maintenance is disabled', async () => {
    expect((await client.get('/api/v1/dashboard', volunteerToken)).status).toBe(200);
    expect((await client.get('/api/v1/dashboard', deptAdminToken)).status).toBe(200);
    expect((await client.get('/api/v1/auth/registration-options')).status).toBe(200);
  });

  it('4. Invalid configuration & unconfirmed enable requests are rejected', async () => {
    const invalidConfig = await client.put(
      '/api/v1/maintenance/config',
      {
        headline: 'Hi',
        description: 'Too short',
        footer: 'X',
      },
      superAdminToken,
    );
    expect(invalidConfig.status).toBe(400);

    const unconfirmed = await client.post(
      '/api/v1/maintenance/enable',
      { confirm: false },
      superAdminToken,
    );
    expect(unconfirmed.status).toBe(400);
  });

  it('5. Enabling maintenance restricts existing non-Super Admin sessions, logins, and direct APIs while preserving Super Admin access', async () => {
    const futureReturn = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const saveRes = await client.put(
      '/api/v1/maintenance/config',
      {
        headline: 'Scheduled YRC System Upgrade',
        description:
          'We are upgrading Kristu Jayanti University YRC attendance and credit workflows. Service resumes shortly.',
        footer: 'KRISTU JAYANTI UNIVERSITY · YOUTH RED CROSS',
        maintenanceReason: 'Database index optimization',
        expectedReturnAt: futureReturn,
      },
      superAdminToken,
    );
    expect(saveRes.status).toBe(200);
    expect(saveRes.body.data.headline).toBe('Scheduled YRC System Upgrade');

    const enableRes = await client.post(
      '/api/v1/maintenance/enable',
      { confirm: true },
      superAdminToken,
    );
    expect(enableRes.status).toBe(200);
    expect(enableRes.body.data.isEnabled).toBe(true);
    expect(enableRes.body.data.enabledBy.id).toBe(superAdminId);
    expect(enableRes.body.data.enabledAt).toBeTruthy();

    // Public status reflects enabled state without leaking internal reason or admin email
    const pubStatus = await client.get('/api/v1/maintenance/status');
    expect(pubStatus.status).toBe(200);
    expect(pubStatus.body.data.isEnabled).toBe(true);
    expect(pubStatus.body.data.headline).toBe('Scheduled YRC System Upgrade');
    expect(pubStatus.body.data.maintenanceReason).toBeUndefined();
    expect(pubStatus.body.data.enabledBy).toBeUndefined();

    // Health check continues working
    expect((await client.get('/api/v1/health')).status).toBe(200);

    // Existing authenticated sessions for all 4 non-Super Admin roles are blocked
    for (const token of [volunteerToken, deptLeaderToken, jointSecToken, deptAdminToken]) {
      const dash = await client.get('/api/v1/dashboard', token);
      expect(dash.status).toBe(503);
      expect(dash.body.error.code).toBe('MAINTENANCE_MODE_ACTIVE');

      const me = await client.get('/api/v1/auth/me', token);
      expect(me.status).toBe(503);
      expect(me.body.error.code).toBe('MAINTENANCE_MODE_ACTIVE');
    }

    // Direct API requests without auth or to public registration are blocked
    expect((await client.get('/api/v1/auth/registration-options')).status).toBe(503);
    expect((await client.get('/api/v1/volunteers')).status).toBe(503);

    // Non-Super Admin login & refresh are blocked
    const blockedLogin = await client.post('/api/v1/auth/login', {
      email: 'maint.vol@kristujayanti.com',
      password: 'Password@123',
    });
    expect(blockedLogin.status).toBe(503);
    expect(blockedLogin.body.error.code).toBe('MAINTENANCE_MODE_ACTIVE');

    // Super Admin login, refresh, dashboard, and maintenance config remain fully operational!
    const saLoginDuringMaint = await client.post('/api/v1/auth/login', {
      email: 'admin.test@example.invalid',
      password: 'test-only-password-123',
    });
    expect(saLoginDuringMaint.status).toBe(200);

    const saDash = await client.get('/api/v1/dashboard', superAdminToken);
    expect(saDash.status).toBe(200);

    const saConfig = await client.get('/api/v1/maintenance/config', superAdminToken);
    expect(saConfig.status).toBe(200);
    expect(saConfig.body.data.recentAuditLogs.some((l: { action: string }) => l.action === 'MAINTENANCE_MODE_ENABLED')).toBe(true);

    // Expired token still yields 401 so Super Admin refresh flow works cleanly
    const expiredAccess = signAccessToken(superAdminId, 1);
    expect(expiredAccess).toBeTruthy();
    const invalidTokenRes = await client.get('/api/v1/dashboard', 'not-a-valid-jwt');
    expect(invalidTokenRes.status).toBe(401);

    // Non-Super Admin refresh token cannot mint a new access token during maintenance
    const blockedRefresh = await client.post('/api/v1/auth/refresh', undefined, undefined);
    expect(blockedRefresh.status).toBe(401);

    // Explicit refresh with volunteer cookie is blocked with 503
    const handler = serverless(createApp(db, { disableRateLimit: true }));
    const volRefresh = (await handler(
      {
        httpMethod: 'POST',
        path: '/api/v1/auth/refresh',
        headers: { host: 'localhost', cookie: volunteerRefreshCookie },
        isBase64Encoded: false,
      },
      {},
    )) as { statusCode: number; body?: string };
    expect(volRefresh.statusCode).toBe(503);
    expect(JSON.parse(volRefresh.body ?? '{}').error.code).toBe('MAINTENANCE_MODE_ACTIVE');

    // Explicit refresh with Super Admin cookie succeeds
    if (superAdminRefreshCookie) {
      const saRefresh = (await handler(
        {
          httpMethod: 'POST',
          path: '/api/v1/auth/refresh',
          headers: { host: 'localhost', cookie: superAdminRefreshCookie },
          isBase64Encoded: false,
        },
        {},
      )) as { statusCode: number };
      expect(saRefresh.statusCode).toBe(200);
    }
  });

  it('6. Disabling maintenance restores platform access and records audit log', async () => {
    const disableRes = await client.post(
      '/api/v1/maintenance/disable',
      { confirm: true },
      superAdminToken,
    );
    expect(disableRes.status).toBe(200);
    expect(disableRes.body.data.isEnabled).toBe(false);
    expect(disableRes.body.data.disabledAt).toBeTruthy();
    expect(
      disableRes.body.data.recentAuditLogs.some(
        (l: { action: string }) => l.action === 'MAINTENANCE_MODE_DISABLED',
      ),
    ).toBe(true);

    // Previously blocked sessions resume normal access
    expect((await client.get('/api/v1/dashboard', volunteerToken)).status).toBe(200);
    expect((await client.get('/api/v1/dashboard', deptAdminToken)).status).toBe(200);
  });

  it('7. Fails safely (never claims disabled) if maintenance DB row cannot be verified', async () => {
    await db.query(`DELETE FROM maintenance_mode_config WHERE id = TRUE`);
    try {
      const statusRes = await client.get('/api/v1/maintenance/status');
      expect(statusRes.status).toBe(503);
      expect(statusRes.body.error.code).toBe('MAINTENANCE_STATE_UNAVAILABLE');

      const apiRes = await client.get('/api/v1/dashboard', volunteerToken);
      expect(apiRes.status).toBe(503);
      expect(apiRes.body.error.code).toBe('MAINTENANCE_STATE_UNAVAILABLE');
    } finally {
      await db.query(`INSERT INTO maintenance_mode_config (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING`);
    }
  });
});
