import { Router, type Request } from 'express';
import { z } from 'zod';
import { PERMISSIONS, ROLES } from '@yrc/shared';
import { extractBearerOrCookieToken, requireAnyPermission, requireAuth, requirePermission } from '../middleware/auth.js';
import { recordAuditLog } from '../utils/audit.js';
import { hashPassword, verifyAccessToken } from '../utils/crypto.js';
import { AppError, asyncHandler } from '../utils/errors.js';
import type { DbClient } from '../db/client.js';
import { StorageObjectNotFoundError, StorageUnavailableError } from '../services/storage.service.js';

export const usersRouter = Router();

usersRouter.use(requireAuth);

function hasPermission(req: Request, permission: string): boolean {
  return req.authUser?.permissions.includes(permission) ?? false;
}

function assertCanReviewUsers(req: Request): void {
  const user = req.authUser!;
  if (user.role === ROLES.DEPARTMENT_ADMIN) {
    if (hasPermission(req, PERMISSIONS.USERS_DELETE_ASSIGNED)) return;
    throw new AppError(403, 'FORBIDDEN', 'You are not authorised to manage user accounts.');
  }
  if (hasPermission(req, PERMISSIONS.USERS_MANAGE)) return;
  throw new AppError(403, 'FORBIDDEN', 'You are not authorised to manage user accounts.');
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

/**
 * Refuse a deletion before any object cleanup if an unknown restrictive FK has
 * live references. The explicitly owned rows below are deleted transactionally
 * during finalization; shared/unknown references are never guessed away.
 */
async function assertNoUnknownRestrictiveReferences(tx: DbClient, userId: string, volunteerId: string | null): Promise<void> {
  const references = await tx.query<{
    table_schema: string; table_name: string; column_name: string; target_table: 'users' | 'volunteers';
  }>(
    `SELECT source_ns.nspname AS table_schema, source.relname AS table_name, source_column.attname AS column_name,
            target.relname AS target_table
     FROM pg_constraint fk
     JOIN pg_class source ON source.oid = fk.conrelid
     JOIN pg_namespace source_ns ON source_ns.oid = source.relnamespace
     JOIN pg_class target ON target.oid = fk.confrelid
     JOIN LATERAL unnest(fk.conkey) WITH ORDINALITY source_key(attnum, position) ON TRUE
     JOIN LATERAL unnest(fk.confkey) WITH ORDINALITY target_key(attnum, position) ON target_key.position = source_key.position
     JOIN pg_attribute source_column ON source_column.attrelid = source.oid AND source_column.attnum = source_key.attnum
     WHERE fk.contype = 'f' AND fk.confdeltype IN ('a', 'r')
       AND cardinality(fk.conkey) = 1 AND cardinality(fk.confkey) = 1
       AND fk.confrelid IN ('public.users'::regclass, 'public.volunteers'::regclass)
     ORDER BY source_ns.nspname, source.relname, source_column.attname`,
  );
  const explicitlyDeleted = new Set([
    'users.volunteers.user_id',
    'users.department_assignments.user_id',
    'users.event_coordinators.user_id',
    'volunteers.academic_enrollments.volunteer_id',
    'volunteers.attendance_records.volunteer_id',
    'volunteers.attendance_audit_logs.volunteer_id',
    'volunteers.event_participants.volunteer_id',
    'volunteers.volunteer_activities.volunteer_id',
    'volunteers.eligibility_records.volunteer_id',
    'volunteers.department_correction_requests.volunteer_id',
    'volunteers.volunteer_applications.volunteer_id',
  ]);
  for (const reference of references.rows) {
    const key = `${reference.target_table}.${reference.table_name}.${reference.column_name}`;
    if (explicitlyDeleted.has(key)) continue;
    const rowId = reference.target_table === 'users' ? userId : volunteerId;
    if (!rowId) continue;
    const result = await tx.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM ${quoteIdentifier(reference.table_schema)}.${quoteIdentifier(reference.table_name)} WHERE ${quoteIdentifier(reference.column_name)} = $1) AS exists`,
      [rowId],
    );
    if (result.rows[0]?.exists) {
      throw new AppError(409, 'USER_HAS_RESTRICTIVE_DEPENDENCIES',
        'Permanent deletion is blocked by an unrecognized restrictive reference. No account, file, or history changes were made.',
        { table: `${reference.table_schema}.${reference.table_name}`, column: reference.column_name });
    }
  }
}

function assertCanDeleteUsers(req: Request): void {
  if (req.authUser?.role === ROLES.SUPER_ADMIN) return;
  if (req.authUser?.role === ROLES.DEPARTMENT_ADMIN && hasPermission(req, PERMISSIONS.USERS_DELETE_ASSIGNED)) return;
  throw new AppError(403, 'FORBIDDEN', 'You are not authorised to delete user accounts.');
}

function scopedUserPredicate(req: Request, userAlias: string, params: unknown[]): string | undefined {
  const user = req.authUser!;
  if (user.role !== ROLES.DEPARTMENT_ADMIN && hasPermission(req, PERMISSIONS.USERS_MANAGE)) return undefined;
  assertCanReviewUsers(req);
  params.push(user.departmentIds);
  const index = params.length;
  return `(
    EXISTS (
      SELECT 1 FROM department_assignments scoped_da
      WHERE scoped_da.user_id = ${userAlias}.id AND scoped_da.is_active = TRUE
        AND scoped_da.department_id = ANY($${index}::uuid[])
      UNION ALL
      SELECT 1 FROM volunteers scoped_v
      WHERE scoped_v.user_id = ${userAlias}.id AND scoped_v.department_id = ANY($${index}::uuid[])
    )
    AND NOT EXISTS (
      SELECT 1 FROM department_assignments outside_da
      WHERE outside_da.user_id = ${userAlias}.id AND outside_da.is_active = TRUE
        AND NOT (outside_da.department_id = ANY($${index}::uuid[]))
      UNION ALL
      SELECT 1 FROM volunteers outside_v
      WHERE outside_v.user_id = ${userAlias}.id AND NOT (outside_v.department_id = ANY($${index}::uuid[]))
    )
  )`;
}

usersRouter.get(
  '/',
  requireAnyPermission([PERMISSIONS.USERS_MANAGE, PERMISSIONS.USERS_DELETE_ASSIGNED]),
  asyncHandler(async (req, res) => {
    assertCanReviewUsers(req);
    const search = (req.query.search as string | undefined)?.trim() ?? '';
    const roleFilter = (req.query.role as string | undefined)?.trim() ?? '';
    const statusFilter = (req.query.status as string | undefined)?.trim() ?? '';

    const params: unknown[] = [];
    const where: string[] = [];
    if (search) {
      params.push(`%${search}%`);
      where.push(`(u.full_name ILIKE $${params.length} OR u.email ILIKE $${params.length})`);
    }
    if (roleFilter) {
      params.push(roleFilter);
      where.push(`r.code = $${params.length}`);
    }
    if (statusFilter) {
      params.push(statusFilter);
      where.push(`u.status = $${params.length}`);
    }

    const scope = scopedUserPredicate(req, 'u', params);
    if (scope) where.push(scope);

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await req.db.query(
      `SELECT u.id, u.email, u.full_name, u.status, u.last_login_at, u.created_at,
              r.id AS role_id, r.code AS role_code, r.name AS role_name,
              COALESCE((
                SELECT JSONB_AGG(JSONB_BUILD_OBJECT(
                  'departmentId', department_scope.id,
                  'departmentName', department_scope.name,
                  'departmentCode', department_scope.code
                )) FROM (
                  SELECT d.id, d.name, d.code
                  FROM department_assignments da JOIN departments d ON d.id = da.department_id
                  WHERE da.user_id = u.id AND da.is_active = TRUE
                  UNION
                  SELECT d.id, d.name, d.code
                  FROM volunteers scoped_volunteer JOIN departments d ON d.id = scoped_volunteer.department_id
                  WHERE scoped_volunteer.user_id = u.id
                ) department_scope
              ), '[]'::jsonb) AS departments
       FROM users u
       JOIN roles r ON r.id = u.role_id
       ${whereSql}
       ORDER BY r.hierarchy_rank ASC, u.full_name ASC`,
      params,
    );

    const rolesRes = await req.db.query(`SELECT id, code, name, description FROM roles ORDER BY hierarchy_rank ASC`);
    res.json({ success: true, data: { users: rows.rows, roles: rolesRes.rows } });
  }),
);

usersRouter.post(
  '/',
  requirePermission(PERMISSIONS.USERS_MANAGE),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        email: z.string().trim().email(),
        fullName: z.string().trim().min(2).max(150),
        password: z.string().min(8).max(128),
        roleCode: z.enum(['SUPER_ADMIN', 'DEPARTMENT_ADMIN', 'DEPARTMENT_LEADER', 'JOINT_SECRETARY']),
        departmentId: z.string().uuid().optional().nullable(),
      })
      .parse(req.body);

    const created = await req.db.withTransaction(async (tx) => {
      const roleRes = await tx.query<{ id: string }>(
        `SELECT id FROM roles WHERE code = $1 LIMIT 1`,
        [input.roleCode],
      );
      if (!roleRes.rows[0]) throw new AppError(400, 'INVALID_ROLE', 'Unknown role code.');

      if (input.roleCode !== 'SUPER_ADMIN' && !input.departmentId) {
        throw new AppError(400, 'DEPARTMENT_REQUIRED', 'Department assignment is required for department roles.');
      }

      if (input.departmentId) {
        const department = await tx.query<{ id: string }>(
          `SELECT id FROM departments WHERE id = $1 AND status = 'ACTIVE' FOR SHARE`,
          [input.departmentId],
        );
        if (!department.rows[0]) throw new AppError(400, 'DEPARTMENT_INACTIVE', 'Select an active department for this account.');
      }

      const passwordHash = await hashPassword(input.password);
      const userRes = await tx.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, full_name, role_id, status)
         VALUES ($1, $2, $3, $4, 'ACTIVE')
         RETURNING id`,
        [input.email.toLowerCase(), passwordHash, input.fullName, roleRes.rows[0].id],
      );
      const userId = userRes.rows[0].id;

      if (input.departmentId) {
        await tx.query(
          `INSERT INTO department_assignments (user_id, department_id, role_id, is_active, assigned_by)
           VALUES ($1, $2, $3, TRUE, $4)`,
          [userId, input.departmentId, roleRes.rows[0].id, req.authUser!.id],
        );
      }

      await recordAuditLog(tx, {
        actorUserId: req.authUser!.id,
        action: 'USER_CREATED',
        entityType: 'user',
        entityId: userId,
        metadata: { email: input.email.toLowerCase(), roleCode: input.roleCode, departmentId: input.departmentId },
        req,
      });

      return userId;
    });

    res.status(201).json({ success: true, data: { id: created } });
  }),
);

usersRouter.patch(
  '/:id',
  requirePermission(PERMISSIONS.USERS_MANAGE),
  asyncHandler(async (req, res) => {
    const userId = z.string().uuid().parse(req.params.id);
    const input = z
      .object({
        fullName: z.string().trim().min(2).max(150).optional(),
        status: z.enum(['ACTIVE', 'SUSPENDED', 'DEACTIVATED']).optional(),
        roleCode: z
          .enum(['SUPER_ADMIN', 'DEPARTMENT_ADMIN', 'DEPARTMENT_LEADER', 'JOINT_SECRETARY', 'VOLUNTEER'])
          .optional(),
        departmentId: z.string().uuid().nullable().optional(),
        invalidateSessions: z.boolean().optional(),
      })
      .parse(req.body);

    if (userId === req.authUser!.id && input.status && input.status !== 'ACTIVE') {
      throw new AppError(400, 'SELF_LOCKOUT', 'Super Admin cannot suspend or deactivate their own active session.');
    }

    await req.db.withTransaction(async (tx) => {
      const updates: string[] = [];
      const params: unknown[] = [];

      if (input.fullName) {
        params.push(input.fullName);
        updates.push(`full_name = $${params.length}`);
      }
      if (input.status) {
        params.push(input.status);
        updates.push(`status = $${params.length}`);
        if (input.status !== 'ACTIVE') {
          updates.push(`token_version = token_version + 1`);
        }
      }
      if (input.invalidateSessions) {
        updates.push(`token_version = token_version + 1`);
      }

      let newRoleId: string | null = null;
      if (input.roleCode) {
        const r = await tx.query<{ id: string }>(`SELECT id FROM roles WHERE code = $1`, [input.roleCode]);
        if (!r.rows[0]) throw new AppError(400, 'INVALID_ROLE', 'Invalid role code.');
        newRoleId = r.rows[0].id;
        params.push(newRoleId);
        updates.push(`role_id = $${params.length}`);
        updates.push(`token_version = token_version + 1`);
      }

      if (updates.length > 0) {
        params.push(userId);
        const upd = await tx.query(
          `UPDATE users SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${params.length} RETURNING id`,
          params,
        );
        if (!upd.rows[0]) throw new AppError(404, 'NOT_FOUND', 'User not found.');
      }

      if (input.departmentId !== undefined) {
        if (input.departmentId) {
          const department = await tx.query<{ id: string }>(
            `SELECT id FROM departments WHERE id = $1 AND status = 'ACTIVE' FOR SHARE`,
            [input.departmentId],
          );
          if (!department.rows[0]) throw new AppError(400, 'DEPARTMENT_INACTIVE', 'Select an active department for this account.');
        }
        await tx.query(
          `UPDATE department_assignments SET is_active = FALSE, revoked_at = NOW() WHERE user_id = $1 AND is_active = TRUE`,
          [userId],
        );
        if (input.departmentId) {
          const effectiveRole =
            newRoleId ??
            (await tx.query<{ role_id: string }>(`SELECT role_id FROM users WHERE id = $1`, [userId])).rows[0]
              .role_id;
          await tx.query(
            `INSERT INTO department_assignments (user_id, department_id, role_id, is_active, assigned_by)
             VALUES ($1, $2, $3, TRUE, $4)
             ON CONFLICT (user_id, department_id, role_id)
             DO UPDATE SET is_active = TRUE, revoked_at = NULL, assigned_by = EXCLUDED.assigned_by`,
            [userId, input.departmentId, effectiveRole, req.authUser!.id],
          );
        }
      }

      if (input.roleCode && input.roleCode !== 'VOLUNTEER') {
        const volunteer = await tx.query<{ id: string }>(
          'SELECT id FROM volunteers WHERE user_id = $1 FOR UPDATE',
          [userId],
        );
        if (volunteer.rows[0]) {
          const applications = await tx.query<{ id: string }>(
            'SELECT id FROM volunteer_applications WHERE volunteer_id = $1 LIMIT 1',
            [volunteer.rows[0].id],
          );
          if (applications.rows[0]) {
            throw new AppError(
              409,
              'VOLUNTEER_PROFILE_HAS_HISTORY',
              'This volunteer profile is linked to a retained application and cannot be removed by changing roles.',
            );
          }
          await tx.query('DELETE FROM volunteers WHERE id = $1', [volunteer.rows[0].id]);
        }
      }

      await recordAuditLog(tx, {
        actorUserId: req.authUser!.id,
        action: 'USER_UPDATED',
        entityType: 'user',
        entityId: userId,
        metadata: input,
        req,
      });
    });

    res.json({ success: true, message: 'User account updated.' });
  }),
);

usersRouter.get(
  '/:id/deletion-impact',
  asyncHandler(async (req, res) => {
    assertCanReviewUsers(req);
    const userId = z.string().uuid().parse(req.params.id);
    const params: unknown[] = [userId];
    const scope = scopedUserPredicate(req, 'u', params);
    const account = await req.db.query<{
      id: string;
      email: string;
      full_name: string;
      status: string;
      role_code: string;
      volunteer_id: string | null;
      departments: Array<{ departmentId: string; departmentName: string }>;
    }>(
      `SELECT u.id, u.email, u.full_name, u.status, r.code AS role_code, v.id AS volunteer_id,
              COALESCE(assignment_departments.items, '[]'::jsonb) ||
                CASE WHEN v.id IS NULL THEN '[]'::jsonb ELSE
                  JSONB_BUILD_ARRAY(JSONB_BUILD_OBJECT('departmentId', vd.id, 'departmentName', vd.name)) END AS departments
       FROM users u
       JOIN roles r ON r.id = u.role_id
       LEFT JOIN volunteers v ON v.user_id = u.id
       LEFT JOIN departments vd ON vd.id = v.department_id
       LEFT JOIN LATERAL (
         SELECT JSONB_AGG(DISTINCT JSONB_BUILD_OBJECT('departmentId', d.id, 'departmentName', d.name)) AS items
         FROM department_assignments da JOIN departments d ON d.id = da.department_id
         WHERE da.user_id = u.id AND da.is_active = TRUE
       ) assignment_departments ON TRUE
       WHERE u.id = $1 ${scope ? `AND ${scope}` : ''}`,
      params,
    );
    const target = account.rows[0];
    if (!target) throw new AppError(404, 'USER_NOT_FOUND', 'User account not found.');
    const counts = await req.db.query<Record<string, number>>(
      `SELECT
         (SELECT COUNT(*)::int FROM volunteer_applications WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1) OR (volunteer_id IS NULL AND LOWER(email) = LOWER($2))) AS applications,
         (SELECT COUNT(*)::int FROM academic_enrollments WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS "academicEnrollments",
         (SELECT COUNT(*)::int FROM attendance_records WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS attendance,
         (SELECT COUNT(*)::int FROM attendance_audit_logs WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS "attendanceAudit",
         (SELECT COUNT(*)::int FROM event_participants WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS "eventParticipation",
         (SELECT COUNT(*)::int FROM volunteer_activities WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS activities,
         (SELECT COUNT(*)::int FROM eligibility_records WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS eligibility,
         (SELECT COUNT(*)::int FROM department_assignments WHERE user_id = $1) AS "departmentAssignments",
         (SELECT COUNT(*)::int FROM event_coordinators WHERE user_id = $1) AS "eventCoordinatorAssignments",
         (SELECT COUNT(*)::int FROM uploaded_files f WHERE f.entity_type <> 'event_documentation'
            AND (f.uploaded_by = $1 OR EXISTS (SELECT 1 FROM certificates c JOIN volunteers v ON v.id = c.volunteer_id WHERE c.file_id = f.id AND v.user_id = $1))
            AND NOT EXISTS (SELECT 1 FROM certificates c JOIN volunteers v ON v.id = c.volunteer_id WHERE c.file_id = f.id AND v.user_id IS DISTINCT FROM $1)) AS "uploadedFiles",
         (SELECT COUNT(*)::int FROM audit_logs WHERE actor_user_id = $1) AS "auditEntries",
         (SELECT COUNT(*)::int FROM notifications WHERE user_id = $1) AS notifications,
         (SELECT COUNT(*)::int FROM announcement_reads WHERE user_id = $1) AS "announcementReadReceipts"`,
      [userId, target.email],
    );
    res.json({
      success: true,
      data: {
        account: {
          id: target.id,
          fullName: target.full_name,
          roleCode: target.role_code,
          status: target.status,
          hasVolunteerProfile: Boolean(target.volunteer_id),
          departments: target.departments,
        },
        counts: counts.rows[0],
      },
    });
  }),
);

usersRouter.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const userId = z.string().uuid().parse(req.params.id);
    const actorToken = extractBearerOrCookieToken(req);
    if (!actorToken) throw new AppError(401, 'UNAUTHORIZED', 'Authentication required.');
    let actorTokenVersion: number;
    try {
      actorTokenVersion = verifyAccessToken(actorToken).tv;
    } catch {
      throw new AppError(401, 'INVALID_TOKEN', 'Session token is invalid or expired.');
    }

    if (userId === req.authUser!.id) {
      throw new AppError(400, 'SELF_DELETE_BLOCKED', 'You cannot permanently delete your own account.');
    }
    assertCanDeleteUsers(req);
    const requestedOperationId = req.header('Idempotency-Key');
    if (requestedOperationId && !z.string().uuid().safeParse(requestedOperationId).success) {
      throw new AppError(400, 'INVALID_OPERATION_ID', 'Idempotency-Key must be a UUID.');
    }
    const prior = requestedOperationId
      ? await req.db.query<{ id: string; target_user_id: string; requested_by: string; status: string }>(
        'SELECT id, target_user_id, requested_by, status FROM account_deletion_jobs WHERE id = $1', [requestedOperationId],
      )
      : await req.db.query<{ id: string; target_user_id: string; requested_by: string; status: string }>(
        `SELECT id, target_user_id, requested_by, status FROM account_deletion_jobs
         WHERE target_user_id = $1 ORDER BY created_at DESC LIMIT 1`, [userId],
      );
    const priorJob = prior.rows[0];
    if (priorJob) {
      if (priorJob.target_user_id !== userId) throw new AppError(409, 'OPERATION_ID_CONFLICT', 'This operation ID belongs to another account deletion.');
      if (requestedOperationId && priorJob.id !== requestedOperationId) {
        throw new AppError(409, 'OPERATION_ID_CONFLICT', 'A different deletion operation already exists for this account. Retry with its returned operation ID.');
      }
      if (priorJob.status === 'COMPLETED') {
        if (priorJob.requested_by !== req.authUser!.id && req.authUser!.role !== ROLES.SUPER_ADMIN) {
          throw new AppError(403, 'FORBIDDEN', 'Only the initiating administrator or a Super Admin can read this deletion result.');
        }
        res.json({ success: true, data: { id: userId, operationId: priorJob.id, deleted: true, alreadyCompleted: true }, message: 'Account and exclusively owned records were already permanently deleted.' });
        return;
      }
    }

    let operationId: string;
    try {
      operationId = await req.db.withTransaction(async (tx) => {
        // Serialize deletions before locking account rows so two concurrent
        // requests cannot both pass the last-active-Super-Admin check.
        const guard = await tx.query<{ key: string }>(
          `SELECT key FROM system_settings WHERE key = 'institution_name' FOR UPDATE`,
        );
        if (!guard.rows[0]) throw new AppError(503, 'DELETION_GUARD_UNAVAILABLE', 'Account deletion is temporarily unavailable.');
        const actor = await tx.query<{ id: string; status: string; token_version: number; role_code: string; role_id: string }>(
          `SELECT u.id, u.status, u.token_version, r.code AS role_code, r.id AS role_id
           FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1 FOR UPDATE OF u`,
          [req.authUser!.id],
        );
        if (!actor.rows[0]) throw new AppError(401, 'UNAUTHORIZED', 'Account no longer exists.');
        if (actor.rows[0].status !== 'ACTIVE') throw new AppError(403, 'ACCOUNT_INACTIVE', 'The initiating account is no longer active.');
        if (actor.rows[0].token_version !== actorTokenVersion) {
          throw new AppError(401, 'SESSION_REVOKED', 'Session has been invalidated. Please log in again.');
        }
        const actorPermissions = await tx.query<{ code: string }>(
          `SELECT p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = $1`,
          [actor.rows[0].role_id],
        );
        const actorPermissionSet = new Set(actorPermissions.rows.map((permission) => permission.code));
        const isUniversityAdmin = actor.rows[0].role_code === ROLES.SUPER_ADMIN;
        if (!isUniversityAdmin && (actor.rows[0].role_code !== ROLES.DEPARTMENT_ADMIN
          || !actorPermissionSet.has(PERMISSIONS.USERS_DELETE_ASSIGNED))) {
          throw new AppError(403, 'FORBIDDEN', 'You are not authorised to delete user accounts.');
        }
        const actorScope = await tx.query<{ department_id: string }>(
          `WITH authorized_departments AS (
             SELECT da.department_id
             FROM department_assignments da JOIN departments d ON d.id = da.department_id
             WHERE da.user_id = $1 AND da.is_active = TRUE AND d.status = 'ACTIVE'
             UNION
             SELECT shared.department_id
             FROM department_assignments da
             JOIN department_access_group_members assigned
               ON assigned.department_id = da.department_id AND assigned.role_id = da.role_id
             JOIN department_access_group_members shared ON shared.group_code = assigned.group_code AND shared.role_id = da.role_id
             JOIN departments d ON d.id = shared.department_id AND d.status = 'ACTIVE'
             WHERE da.user_id = $1 AND da.is_active = TRUE
           ) SELECT department_id FROM authorized_departments`,
          [actor.rows[0].id],
        );
        const authorizedDepartmentIds = actorScope.rows.map((row) => row.department_id);
        const targetRes = await tx.query<{
          id: string;
          email: string;
          full_name: string;
          status: string;
          role_code: string;
        }>(
          `SELECT u.id, u.email, u.full_name, u.status, r.code AS role_code
           FROM users u JOIN roles r ON r.id = u.role_id
           WHERE u.id = $1 FOR UPDATE OF u`,
          [userId],
        );
        const target = targetRes.rows[0];
        if (!target) throw new AppError(404, 'USER_NOT_FOUND', 'User account not found.');

        if (!isUniversityAdmin) {
          const targetScope = await tx.query<{ department_id: string }>(
            `SELECT department_id FROM department_assignments
             WHERE user_id = $1 AND is_active = TRUE
             UNION
             SELECT department_id FROM volunteers WHERE user_id = $1`,
            [target.id],
          );
          const allowedDepartments = new Set(authorizedDepartmentIds);
          if (targetScope.rows.length === 0 || targetScope.rows.some((row) => !allowedDepartments.has(row.department_id))) {
            throw new AppError(403, 'USER_OUTSIDE_DEPARTMENT_SCOPE', 'You may delete accounts only within your assigned department scope.');
          }
        }

        if (target.role_code === 'SUPER_ADMIN' && target.status === 'ACTIVE') {
          const activeAdmins = await tx.query<{ id: string }>(
            `SELECT u.id
             FROM users u JOIN roles r ON r.id = u.role_id
             WHERE r.code = 'SUPER_ADMIN' AND u.status = 'ACTIVE'
             ORDER BY u.id
             FOR UPDATE OF u`,
          );
          if (activeAdmins.rows.length <= 1) {
            throw new AppError(
              409,
              'LAST_ACTIVE_SUPER_ADMIN',
              'The last active Super Admin cannot be permanently deleted. Create or activate another Super Admin first.',
            );
          }
        }

        const deletionVolunteer = await tx.query<{ id: string }>(
          'SELECT id FROM volunteers WHERE user_id = $1 FOR UPDATE', [target.id],
        );
        await assertNoUnknownRestrictiveReferences(tx, target.id, deletionVolunteer.rows[0]?.id ?? null);

        const existingJob = await tx.query<{ id: string }>(
          "SELECT id FROM account_deletion_jobs WHERE target_user_id = $1 AND status = 'CLEANUP_PENDING' FOR UPDATE", [target.id],
        );
        if (existingJob.rows[0] && requestedOperationId && existingJob.rows[0].id !== requestedOperationId) {
          throw new AppError(409, 'OPERATION_ID_CONFLICT', 'A different deletion operation already exists for this account. Retry with its returned operation ID.');
        }
        const jobWasExisting = Boolean(existingJob.rows[0]);
        const jobId = existingJob.rows[0]?.id ?? (await tx.query<{ id: string }>(
          `INSERT INTO account_deletion_jobs (id, target_user_id, requested_by)
           VALUES (COALESCE($3::uuid, gen_random_uuid()), $1, $2) RETURNING id`,
          [target.id, req.authUser!.id, requestedOperationId ?? null],
        )).rows[0].id;

        // Keep shared event documentation and certificate files still used by
        // another volunteer or not assigned to a volunteer.
        await tx.query(
          `INSERT INTO account_deletion_file_manifest
             (job_id, file_id, storage_provider, storage_key, storage_path, disposition, state, preserve_reason)
           SELECT $2::uuid, f.id, f.storage_provider, f.storage_key, f.storage_path,
                  CASE WHEN f.entity_type = 'event_documentation' AND f.storage_status = 'READY' THEN 'PRESERVE'
                       WHEN EXISTS (
                         SELECT 1 FROM certificates c
                         LEFT JOIN volunteers certificate_owner ON certificate_owner.id = c.volunteer_id
                         WHERE c.file_id = f.id AND certificate_owner.user_id IS DISTINCT FROM $1
                       ) THEN 'PRESERVE'
                       ELSE 'DELETE' END,
                  CASE WHEN (f.entity_type = 'event_documentation' AND f.storage_status = 'READY')
                         OR EXISTS (
                           SELECT 1 FROM certificates c
                           LEFT JOIN volunteers certificate_owner ON certificate_owner.id = c.volunteer_id
                           WHERE c.file_id = f.id AND certificate_owner.user_id IS DISTINCT FROM $1
                         )
                       THEN 'PRESERVED' ELSE 'PENDING' END,
                  CASE WHEN f.entity_type = 'event_documentation' AND f.storage_status = 'READY' THEN 'SHARED_EVENT_DOCUMENT'
                       WHEN EXISTS (
                         SELECT 1 FROM certificates c
                         LEFT JOIN volunteers certificate_owner ON certificate_owner.id = c.volunteer_id
                         WHERE c.file_id = f.id AND certificate_owner.user_id IS DISTINCT FROM $1
                       ) THEN 'SHARED_CERTIFICATE_REFERENCE'
                       ELSE NULL END
           FROM uploaded_files f WHERE f.uploaded_by = $1
           ON CONFLICT (job_id, file_id) DO NOTHING`, [target.id, jobId],
        );

        // The job is durable before external cleanup begins. Authentication and
        // refresh are blocked by status and token_version while it is pending.
        await tx.query("UPDATE users SET status = 'SUSPENDED', token_version = token_version + $2, updated_at = NOW() WHERE id = $1", [target.id, jobWasExisting ? 0 : 1]);
        await recordAuditLog(tx, {
          actorUserId: req.authUser!.id, action: 'USER_DELETION_CLEANUP_STARTED', entityType: 'user', entityId: target.id,
          metadata: { operationId: jobId, roleCode: target.role_code, authorizedDepartmentIds }, req,
        });
        return jobId;
      });
    } catch (err) {
      const databaseError = err as { code?: string; constraint?: string };
      const failureCode = err instanceof AppError ? err.code :
        databaseError.code === '23503' || databaseError.code === '23001' ? 'RETAINED_HISTORY_CONSTRAINT' : 'EXECUTION_FAILED';
      await recordAuditLog(req.db, {
        actorUserId: null,
        action: 'USER_PERMANENT_DELETION_FAILED',
        entityType: 'user',
        entityId: userId,
        metadata: {
          outcome: 'FAILED',
          failureCategory: failureCode,
          initiatingRole: req.authUser!.role,
          initiatingAdminId: req.authUser!.id,
        },
        req,
      });
      if (databaseError.code === '42P01' || databaseError.code === '42703') {
        throw new AppError(
          503,
          'DATABASE_MIGRATIONS_PENDING',
          'Account deletion requires migrations 019, 020, 021, 023 and 024. Confirm the targeted release migration plan before retrying.',
        );
      }
      if (databaseError.code === '23503' || databaseError.code === '23001') {
        throw new AppError(
          409,
          'USER_DELETION_BLOCKED',
          'Permanent deletion was rolled back because a restrictive foreign key still references the account; review the constraint before retrying.',
        );
      }
      throw err;
    }

    const manifest = await req.db.query<{ file_id: string }>(
      `SELECT file_id FROM account_deletion_file_manifest
       WHERE job_id = $1 AND disposition = 'DELETE' AND state = 'PENDING' ORDER BY file_id`, [operationId],
    );
    let activeFileId: string | null = null;
    try {
      for (const manifestFile of manifest.rows) {
        activeFileId = manifestFile.file_id;
        const claimedFile = await req.db.withTransaction(async (tx) => {
          // A durable in-flight marker is committed before external deletion.
          // A restarted process can distinguish a previously verified object
          // from a legacy path that was already missing on the first attempt.
          await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [manifestFile.file_id]);
          const result = await tx.query<{
            storage_provider: 'local' | 'neon' | null; storage_key: string | null; storage_path: string;
            storage_status: string | null;
            state: string; attempt_count: number; last_error: string | null; last_attempt_at: Date | string | null;
          }>(
            `SELECT f.storage_provider, f.storage_key, f.storage_path, f.storage_status,
                    m.state, m.attempt_count, m.last_error, m.last_attempt_at
             FROM account_deletion_file_manifest m JOIN uploaded_files f ON f.id = m.file_id
             WHERE m.job_id = $1 AND m.file_id = $2 AND m.disposition = 'DELETE' FOR UPDATE OF m`,
            [operationId, manifestFile.file_id],
          );
          const file = result.rows[0];
          if (!file) throw new AppError(409, 'DELETION_MANIFEST_INCONSISTENT', 'A deletion manifest entry disappeared before storage cleanup.');
          if (file.state !== 'PENDING') return null;
          const recoveringUncertainDelete = file.last_error === 'DELETE_IN_FLIGHT' || file.last_error === 'STORAGE_DELETE_FAILED';
          if (file.last_error === 'DELETE_IN_FLIGHT' && file.last_attempt_at
            && Date.now() - new Date(file.last_attempt_at).getTime() < 5 * 60 * 1000) {
            throw new AppError(503, 'DELETION_CLEANUP_IN_PROGRESS', 'Storage cleanup for this account is already running. Retry after the current attempt finishes.');
          }
          if (file.storage_provider) {
            if (file.storage_provider !== req.storageService.provider || !file.storage_key) throw new StorageUnavailableError();
            await req.storageService.assertAvailable();
            if (!recoveringUncertainDelete) {
              try {
                await req.storageService.get(file.storage_key);
              } catch (error) {
                // The upload route can commit metadata before it acquires its
                // write lock. If deletion wins that race, the suspended owner
                // makes the upload fail before bytes are written. Once that
                // row is marked FAILED, a confirmed absent object is complete.
                if (!(error instanceof StorageObjectNotFoundError) || file.storage_status !== 'FAILED') throw error;
                await tx.query(
                  `UPDATE account_deletion_file_manifest
                   SET state = 'DELETED', last_error = NULL, updated_at = NOW()
                   WHERE job_id = $1 AND file_id = $2`, [operationId, manifestFile.file_id],
                );
                return null;
              }
            }
          } else {
            // A legacy path has no recorded provider. It is safe only when the
            // local guard resolves it or an earlier committed cleanup intent
            // proves that a crash may have occurred after removing the bytes.
            if (req.storageService.provider !== 'local' || file.storage_key) throw new StorageUnavailableError();
            if (!recoveringUncertainDelete) {
              try {
                await req.storageService.getLegacy(file.storage_path);
              } catch (error) {
                if (!(error instanceof StorageObjectNotFoundError) || file.storage_status !== 'FAILED') throw error;
                await tx.query(
                  `UPDATE account_deletion_file_manifest
                   SET state = 'DELETED', last_error = NULL, updated_at = NOW()
                   WHERE job_id = $1 AND file_id = $2`, [operationId, manifestFile.file_id],
                );
                return null;
              }
            }
          }
          await tx.query(
            `UPDATE account_deletion_file_manifest
             SET attempt_count = attempt_count + 1, last_attempt_at = NOW(), last_error = 'DELETE_IN_FLIGHT', updated_at = NOW()
             WHERE job_id = $1 AND file_id = $2`, [operationId, manifestFile.file_id],
          );
          return { storage_provider: file.storage_provider, storage_key: file.storage_key, storage_path: file.storage_path,
            allowMissing: recoveringUncertainDelete };
        });
        if (claimedFile) {
          if (claimedFile.storage_provider) {
            await req.storageService.delete(claimedFile.storage_key!);
          } else {
            await req.storageService.deleteLegacy(claimedFile.storage_path, claimedFile.allowMissing);
          }
          await req.db.withTransaction(async (tx) => {
            await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [manifestFile.file_id]);
          await tx.query(
            `UPDATE account_deletion_file_manifest SET state = 'DELETED', last_error = NULL, updated_at = NOW()
             WHERE job_id = $1 AND file_id = $2`, [operationId, manifestFile.file_id],
          );
          });
        }
        activeFileId = null;
      }
    } catch (error) {
      if (error instanceof AppError && error.code === 'DELETION_CLEANUP_IN_PROGRESS') throw error;
      if (activeFileId) await req.db.query(
        `UPDATE account_deletion_file_manifest
         SET last_error = $3, updated_at = NOW()
         WHERE job_id = $1 AND file_id = $2 AND state = 'PENDING'`,
        [operationId, activeFileId, error instanceof StorageUnavailableError ? 'STORAGE_PROVIDER_UNAVAILABLE'
          : error instanceof StorageObjectNotFoundError ? 'LEGACY_FILE_NOT_FOUND' : 'STORAGE_DELETE_FAILED'],
      ).catch(() => undefined);
      await req.db.query('UPDATE account_deletion_jobs SET status = \'CLEANUP_PENDING\' WHERE id = $1', [operationId]).catch(() => undefined);
      throw new AppError(503, 'USER_DELETION_PENDING', error instanceof StorageUnavailableError
        ? 'Deletion is safely paused because the recorded storage provider is unavailable or does not match this deployment. Retry after restoring the matching provider.'
        : 'Deletion is safely paused because file cleanup failed. Retry after resolving the storage error.', { operationId });
    }

    try {
      const finalized = await req.db.withTransaction(async (tx) => {
      const job = await tx.query<{ status: string }>('SELECT status FROM account_deletion_jobs WHERE id = $1 FOR UPDATE', [operationId]);
      if (!job.rows[0]) throw new AppError(404, 'DELETION_JOB_NOT_FOUND', 'Deletion job no longer exists.');
      if (job.rows[0].status === 'COMPLETED') return true;
      const target = await tx.query<{ id: string; role_code: string; email: string }>(
        `SELECT u.id, u.email, r.code AS role_code FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1 FOR UPDATE OF u`, [userId],
      );
      if (!target.rows[0]) {
        await tx.query("UPDATE account_deletion_jobs SET status = 'COMPLETED', completed_at = COALESCE(completed_at, NOW()) WHERE id = $1", [operationId]);
        return true;
      }
      const lateFiles = await tx.query<{ disposition: string }>(
        `INSERT INTO account_deletion_file_manifest
           (job_id, file_id, storage_provider, storage_key, storage_path, disposition, state, preserve_reason)
         SELECT $2::uuid, f.id, f.storage_provider, f.storage_key, f.storage_path,
                CASE WHEN f.entity_type = 'event_documentation' AND f.storage_status = 'READY' THEN 'PRESERVE'
                     WHEN EXISTS (
                       SELECT 1 FROM certificates c
                       LEFT JOIN volunteers certificate_owner ON certificate_owner.id = c.volunteer_id
                       WHERE c.file_id = f.id AND certificate_owner.user_id IS DISTINCT FROM $1
                     ) THEN 'PRESERVE'
                     ELSE 'DELETE' END,
                CASE WHEN (f.entity_type = 'event_documentation' AND f.storage_status = 'READY')
                       OR EXISTS (
                         SELECT 1 FROM certificates c
                         LEFT JOIN volunteers certificate_owner ON certificate_owner.id = c.volunteer_id
                         WHERE c.file_id = f.id AND certificate_owner.user_id IS DISTINCT FROM $1
                       )
                     THEN 'PRESERVED' ELSE 'PENDING' END,
                CASE WHEN f.entity_type = 'event_documentation' AND f.storage_status = 'READY' THEN 'SHARED_EVENT_DOCUMENT'
                     WHEN EXISTS (
                       SELECT 1 FROM certificates c
                       LEFT JOIN volunteers certificate_owner ON certificate_owner.id = c.volunteer_id
                       WHERE c.file_id = f.id AND certificate_owner.user_id IS DISTINCT FROM $1
                     ) THEN 'SHARED_CERTIFICATE_REFERENCE'
                     ELSE NULL END
         FROM uploaded_files f
         WHERE f.uploaded_by = $1 AND NOT EXISTS (
           SELECT 1 FROM account_deletion_file_manifest existing WHERE existing.job_id = $2::uuid AND existing.file_id = f.id
         )
         ON CONFLICT (job_id, file_id) DO NOTHING RETURNING disposition`, [userId, operationId],
      );
      if (lateFiles.rows.some((file) => file.disposition === 'DELETE')) return false;
      const pending = await tx.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM account_deletion_file_manifest WHERE job_id = $1 AND disposition = 'DELETE' AND state <> 'DELETED'", [operationId],
      );
      if ((pending.rows[0]?.count ?? 0) !== 0) return false;
      const volunteer = await tx.query<{ id: string }>('SELECT id FROM volunteers WHERE user_id = $1 FOR UPDATE', [userId]);
      if (volunteer.rows[0]) {
        const id = volunteer.rows[0].id;
        await tx.query(
          `DELETE FROM volunteer_applications
           WHERE volunteer_id = $1 OR (volunteer_id IS NULL AND LOWER(email) = LOWER($2))`,
          [id, target.rows[0].email],
        );
        await tx.query('DELETE FROM department_correction_requests WHERE volunteer_id = $1', [id]);
        await tx.query('DELETE FROM volunteer_activities WHERE volunteer_id = $1', [id]);
        await tx.query('DELETE FROM attendance_audit_logs WHERE volunteer_id = $1', [id]);
        await tx.query('DELETE FROM attendance_records WHERE volunteer_id = $1', [id]);
        await tx.query('DELETE FROM event_participants WHERE volunteer_id = $1', [id]);
        await tx.query('DELETE FROM eligibility_records WHERE volunteer_id = $1', [id]);
        await tx.query('DELETE FROM academic_enrollments WHERE volunteer_id = $1', [id]);
        await tx.query('DELETE FROM certificates WHERE volunteer_id = $1', [id]);
        await tx.query('DELETE FROM volunteer_department_migration_notices WHERE volunteer_id = $1', [id]);
        await tx.query('DELETE FROM audit_logs WHERE entity_type = \'volunteer\' AND entity_id = $1', [id]);
        await tx.query('DELETE FROM volunteers WHERE id = $1', [id]);
      } else {
        await tx.query(
          'DELETE FROM volunteer_applications WHERE volunteer_id IS NULL AND LOWER(email) = LOWER($1)',
          [target.rows[0].email],
        );
      }
      await tx.query('DELETE FROM volunteer_application_history WHERE actor_user_id = $1', [userId]);
      await tx.query('DELETE FROM audit_logs WHERE entity_type = \'user\' AND entity_id = $1', [userId]);
      await tx.query('DELETE FROM audit_logs WHERE actor_user_id = $1', [userId]);
      await tx.query('UPDATE department_convenors SET user_id = NULL WHERE user_id = $1', [userId]);
      await tx.query('DELETE FROM department_assignments WHERE user_id = $1', [userId]);
      // Coordinator links are account-owned assignments. The event itself and
      // its shared documents remain; the deleted account's assignment does not.
      await tx.query('DELETE FROM event_coordinators WHERE user_id = $1', [userId]);
      await tx.query('DELETE FROM uploaded_files WHERE id IN (SELECT file_id FROM account_deletion_file_manifest WHERE job_id = $1 AND disposition = \'DELETE\')', [operationId]);
      await tx.query('DELETE FROM notifications WHERE user_id = $1', [userId]);
      await tx.query('DELETE FROM announcement_reads WHERE user_id = $1', [userId]);
      await recordAuditLog(tx, {
        actorUserId: req.authUser!.id, action: 'USER_PERMANENTLY_DELETED', entityType: 'user', entityId: userId,
        metadata: { outcome: 'SUCCESS', operationId, roleCode: target.rows[0].role_code, volunteerProfileDeleted: Boolean(volunteer.rows[0]) }, req,
      });
      await tx.query('DELETE FROM users WHERE id = $1', [userId]);
      await tx.query("UPDATE account_deletion_jobs SET status = 'COMPLETED', completed_at = NOW() WHERE id = $1", [operationId]);
      return true;
      });
      if (!finalized) throw new AppError(503, 'USER_DELETION_PENDING',
        'Additional account-owned files were added during cleanup. The durable manifest has been extended; retry this operation to finish safely.', { operationId });
    } catch (error) {
      const databaseError = error as { code?: string; constraint?: string };
      if (databaseError.code === '23503' || databaseError.code === '23001') {
        throw new AppError(409, 'USER_DELETION_PENDING',
          'File cleanup completed, but a retained institutional reference prevented final account removal. The account remains inaccessible and the deletion job can be retried after the constraint is reviewed.',
          { operationId, constraint: databaseError.constraint });
      }
      throw error;
    }
    res.json({ success: true, data: { id: userId, operationId, deleted: true, alreadyCompleted: false }, message: 'Account and exclusively owned records permanently deleted.' });
  }),
);
