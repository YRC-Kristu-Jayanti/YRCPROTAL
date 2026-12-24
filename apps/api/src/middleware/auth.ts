import type { NextFunction, Request, Response } from 'express';
import { ROLES, type AuthenticatedUser, type PermissionCode } from '@yrc/shared';
import type { DbPool } from '../db/client.js';
import { verifyAccessToken } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import type { StorageService } from '../services/storage.service.js';

declare global {
  namespace Express {
    interface Request {
      db: DbPool;
      storageService: StorageService;
      authUser?: AuthenticatedUser;
    }
  }
}

export async function loadAuthenticatedUser(
  db: DbPool,
  userId: string,
): Promise<(AuthenticatedUser & { tokenVersion: number }) | null> {
  const userRes = await db.query<{
    id: string;
    email: string;
    mobile_number: string | null;
    full_name: string;
    status: string;
    token_version: number;
    role_code: AuthenticatedUser['role'];
    role_name: string;
    volunteer_id: string | null;
  }>(
    `SELECT u.id, u.email, u.mobile_number, u.full_name, u.status, u.token_version,
            r.code AS role_code, r.name AS role_name,
            v.id AS volunteer_id
     FROM users u
     JOIN roles r ON r.id = u.role_id
     LEFT JOIN volunteers v ON v.user_id = u.id
     WHERE u.id = $1
     LIMIT 1`,
    [userId],
  );

  const row = userRes.rows[0];
  if (!row) return null;

  const permRes = await db.query<{ code: string }>(
    `SELECT p.code
     FROM role_permissions rp
     JOIN permissions p ON p.id = rp.permission_id
     JOIN roles r ON r.id = rp.role_id
     WHERE r.code = $1`,
    [row.role_code],
  );

  const departmentScopeQuery = `WITH authorized_departments AS (
       SELECT da.department_id, d.name AS department_name
       FROM department_assignments da
       JOIN departments d ON d.id = da.department_id
       WHERE da.user_id = $1 AND da.is_active = TRUE AND d.status = 'ACTIVE'

       UNION

       SELECT shared.department_id, d.name AS department_name
       FROM department_assignments da
       JOIN department_access_group_members assigned
         ON assigned.department_id = da.department_id AND assigned.role_id = da.role_id
       JOIN department_access_group_members shared
         ON shared.group_code = assigned.group_code AND shared.role_id = da.role_id
       JOIN departments d ON d.id = shared.department_id AND d.status = 'ACTIVE'
       WHERE da.user_id = $1 AND da.is_active = TRUE
     )
     SELECT department_id, department_name
     FROM authorized_departments
     ORDER BY department_name`;
  let deptRes;
  try {
    deptRes = await db.query<{ department_id: string; department_name: string }>(departmentScopeQuery, [userId]);
  } catch (err) {
    // Keep authentication compatible with databases that have not yet applied
    // migration 008. In that case users retain only their direct assignments;
    // shared department membership becomes available as soon as the migration runs.
    if ((err as { code?: string })?.code !== '42P01') throw err;
    deptRes = await db.query<{ department_id: string; department_name: string }>(
      `SELECT da.department_id, d.name AS department_name
       FROM department_assignments da
       JOIN departments d ON d.id = da.department_id
       WHERE da.user_id = $1 AND da.is_active = TRUE AND d.status = 'ACTIVE'
       ORDER BY d.name`,
      [userId],
    );
  }

  const departmentIds = deptRes.rows.map((d) => d.department_id);
  const departmentNames = deptRes.rows.map((d) => d.department_name);

  // If user is a volunteer, include their volunteer department as read context
  if (row.volunteer_id && departmentIds.length === 0) {
    const volDept = await db.query<{ department_id: string; department_name: string }>(
      `SELECT v.department_id, d.name AS department_name
       FROM volunteers v JOIN departments d ON d.id = v.department_id
       WHERE v.id = $1 LIMIT 1`,
      [row.volunteer_id],
    );
    if (volDept.rows[0]) {
      departmentIds.push(volDept.rows[0].department_id);
      departmentNames.push(volDept.rows[0].department_name);
    }
  }

  return {
    id: row.id,
    email: row.email,
    mobileNumber: row.mobile_number,
    fullName: row.full_name,
    role: row.role_code,
    roleName: row.role_name,
    permissions: permRes.rows.map((p) => p.code),
    departmentIds,
    departmentNames,
    volunteerId: row.volunteer_id,
    status: row.status,
    tokenVersion: row.token_version,
  };
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = decodeURIComponent(pair.slice(idx + 1).trim());
    result[key] = val;
  }
  return result;
}

export function extractBearerOrCookieToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies.yrc_access_token ?? null;
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const token = extractBearerOrCookieToken(req);
    if (!token) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required.');
    }

    let decoded;
    try {
      decoded = verifyAccessToken(token);
    } catch {
      throw new AppError(401, 'INVALID_TOKEN', 'Session token is invalid or expired.');
    }

    const user = await loadAuthenticatedUser(req.db, decoded.sub);
    if (!user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Account no longer exists.');
    }
    if (user.status !== 'ACTIVE') {
      throw new AppError(403, 'ACCOUNT_INACTIVE', `Account is ${user.status.toLowerCase()}. Contact YRC administrator.`);
    }
    if (user.tokenVersion !== decoded.tv) {
      throw new AppError(401, 'SESSION_REVOKED', 'Session has been invalidated. Please log in again.');
    }

    const { tokenVersion: _tv, ...authUser } = user;
    req.authUser = authUser;
    next();
  } catch (err) {
    next(err);
  }
}

export function requirePermission(permission: PermissionCode) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.authUser) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required.'));
    }
    if (req.authUser.role === ROLES.SUPER_ADMIN || req.authUser.permissions.includes(permission)) {
      return next();
    }
    return next(
      new AppError(403, 'FORBIDDEN', `Insufficient institutional permission (${permission}).`),
    );
  };
}

export function requireAnyPermission(permissions: PermissionCode[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.authUser) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required.'));
    }
    if (
      req.authUser.role === ROLES.SUPER_ADMIN ||
      permissions.some((p) => req.authUser!.permissions.includes(p))
    ) {
      return next();
    }
    return next(new AppError(403, 'FORBIDDEN', 'Insufficient permissions for this action.'));
  };
}

export function isSuperAdmin(user: AuthenticatedUser): boolean {
  return user.role === ROLES.SUPER_ADMIN;
}

export function assertDepartmentAccess(user: AuthenticatedUser, departmentId: string): void {
  if (isSuperAdmin(user)) return;
  if (!user.departmentIds.includes(departmentId)) {
    throw new AppError(403, 'DEPARTMENT_ISOLATION_VIOLATION', 'Access denied: record belongs to another department.');
  }
}
