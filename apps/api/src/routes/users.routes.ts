import { Router, type Request } from 'express';
import { z } from 'zod';
import { PERMISSIONS, ROLES } from '@yrc/shared';
import { extractBearerOrCookieToken, requireAuth, requirePermission } from '../middleware/auth.js';
import { recordAuditLog } from '../utils/audit.js';
import { hashPassword, verifyAccessToken, verifyPassword } from '../utils/crypto.js';
import { AppError, asyncHandler } from '../utils/errors.js';

export const usersRouter = Router();

usersRouter.use(requireAuth);

function hasPermission(req: Request, permission: string): boolean {
  return req.authUser?.permissions.includes(permission) ?? false;
}

function assertCanReviewUsers(req: Request): void {
  const user = req.authUser!;
  if (hasPermission(req, PERMISSIONS.USERS_MANAGE)) return;
  if (user.role === ROLES.DEPARTMENT_ADMIN && hasPermission(req, PERMISSIONS.DEPARTMENTS_MANAGE_ASSIGNED)) return;
  throw new AppError(403, 'FORBIDDEN', 'You are not authorised to manage user accounts.');
}

function scopedUserPredicate(req: Request, userAlias: string, params: unknown[]): string | undefined {
  const user = req.authUser!;
  if (hasPermission(req, PERMISSIONS.USERS_MANAGE)) return undefined;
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
      full_name: string;
      status: string;
      role_code: string;
      volunteer_id: string | null;
      departments: Array<{ departmentId: string; departmentName: string }>;
    }>(
      `SELECT u.id, u.full_name, u.status, r.code AS role_code, v.id AS volunteer_id,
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
         (SELECT COUNT(*)::int FROM volunteer_applications WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS applications,
         (SELECT COUNT(*)::int FROM academic_enrollments WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS "academicEnrollments",
         (SELECT COUNT(*)::int FROM attendance_records WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS attendance,
         (SELECT COUNT(*)::int FROM attendance_audit_logs WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS "attendanceAudit",
         (SELECT COUNT(*)::int FROM event_participants WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS "eventParticipation",
         (SELECT COUNT(*)::int FROM volunteer_activities WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS activities,
         (SELECT COUNT(*)::int FROM eligibility_records WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS eligibility,
         (SELECT COUNT(*)::int FROM certificates WHERE volunteer_id IN (SELECT id FROM volunteers WHERE user_id = $1)) AS certificates,
         (SELECT COUNT(*)::int FROM department_assignments WHERE user_id = $1) AS "departmentAssignments",
         (SELECT COUNT(*)::int FROM event_coordinators WHERE user_id = $1) AS "eventCoordinatorAssignments",
         (SELECT COUNT(*)::int FROM uploaded_files WHERE uploaded_by = $1) AS "uploadedFiles",
         (SELECT COUNT(*)::int FROM audit_logs WHERE actor_user_id = $1) AS "auditEntries",
         (SELECT COUNT(*)::int FROM notifications WHERE user_id = $1) AS notifications,
         (SELECT COUNT(*)::int FROM announcement_reads WHERE user_id = $1) AS "announcementReadReceipts"`,
      [userId],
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
    const parsedReason = z.object({
      reason: z.string().trim().min(10).max(1000),
      currentPassword: z.string().min(1).max(128),
    }).safeParse(req.body);
    if (!parsedReason.success) {
      const reasonIssue = parsedReason.error.issues.some((issue) => issue.path[0] === 'reason');
      const failureCategory = reasonIssue ? 'DELETION_REASON_REQUIRED' : 'PASSWORD_REVERIFICATION_REQUIRED';
      await recordAuditLog(req.db, {
        actorUserId: req.authUser!.id,
        action: 'USER_PERMANENT_DELETION_FAILED',
        entityType: 'user',
        entityId: userId,
        metadata: { outcome: 'FAILED', failureCategory, initiatingRole: req.authUser!.role },
        req,
      });
      if (!reasonIssue) {
        throw new AppError(400, 'PASSWORD_REVERIFICATION_REQUIRED', 'Enter your current password to verify this deletion.');
      }
      throw new AppError(400, 'DELETION_REASON_REQUIRED', 'Enter a deletion reason of at least 10 characters.');
    }
    const { reason, currentPassword } = parsedReason.data;
    const actorToken = extractBearerOrCookieToken(req);
    if (!actorToken) throw new AppError(401, 'UNAUTHORIZED', 'Authentication required.');
    let actorTokenVersion: number;
    try {
      actorTokenVersion = verifyAccessToken(actorToken).tv;
    } catch {
      throw new AppError(401, 'INVALID_TOKEN', 'Session token is invalid or expired.');
    }

    try {
      if (userId === req.authUser!.id) {
        throw new AppError(400, 'SELF_DELETE_BLOCKED', 'You cannot permanently delete your own account.');
      }
      assertCanReviewUsers(req);
      await req.db.withTransaction(async (tx) => {
        // Serialize deletions before locking account rows so two concurrent
        // requests cannot both pass the last-active-Super-Admin check.
        const guard = await tx.query<{ key: string }>(
          `SELECT key FROM system_settings WHERE key = 'institution_name' FOR UPDATE`,
        );
        if (!guard.rows[0]) throw new AppError(503, 'DELETION_GUARD_UNAVAILABLE', 'Account deletion is temporarily unavailable.');
        const actor = await tx.query<{ id: string; status: string; token_version: number; password_hash: string; role_code: string; role_id: string }>(
          `SELECT u.id, u.status, u.token_version, u.password_hash, r.code AS role_code, r.id AS role_id
           FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1 FOR UPDATE OF u`,
          [req.authUser!.id],
        );
        if (!actor.rows[0]) throw new AppError(401, 'UNAUTHORIZED', 'Account no longer exists.');
        if (actor.rows[0].status !== 'ACTIVE') throw new AppError(403, 'ACCOUNT_INACTIVE', 'The initiating account is no longer active.');
        if (actor.rows[0].token_version !== actorTokenVersion) {
          throw new AppError(401, 'SESSION_REVOKED', 'Session has been invalidated. Please log in again.');
        }
        if (!(await verifyPassword(currentPassword, actor.rows[0].password_hash))) {
          throw new AppError(401, 'PASSWORD_REVERIFICATION_FAILED', 'Current password is incorrect.');
        }
        const actorPermissions = await tx.query<{ code: string }>(
          `SELECT p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = $1`,
          [actor.rows[0].role_id],
        );
        const actorPermissionSet = new Set(actorPermissions.rows.map((permission) => permission.code));
        const isUniversityAdmin = actor.rows[0].role_code === ROLES.SUPER_ADMIN;
        if (!isUniversityAdmin && (actor.rows[0].role_code !== ROLES.DEPARTMENT_ADMIN
          || !actorPermissionSet.has(PERMISSIONS.DEPARTMENTS_MANAGE_ASSIGNED))) {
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

        // A role change does not erase the underlying volunteer profile. Keep the
        // profile as the stable parent for institutional history, but redact PII.
        const volunteer = await tx.query<{ id: string }>(
          'SELECT id FROM volunteers WHERE user_id = $1 FOR UPDATE',
          [target.id],
        );
        const volunteerId = volunteer.rows[0]?.id;

        if (volunteerId) {
          await tx.query(
            `UPDATE volunteer_applications
             SET full_name = 'Former Applicant ' || LEFT(id::text, 8),
                 date_of_birth = NULL,
                 gender = NULL,
                 registration_number = 'REDACTED-' || id::text,
                 email = 'redacted+' || id::text || '@invalid.example',
                 mobile_number = NULL,
                 blood_group = NULL,
                 blood_connect_contact_consent = FALSE,
                 password_hash = NULL,
                 rejection_reason = 'Identity redacted following permanent account deletion.',
                 identity_redacted_at = NOW(),
                 updated_at = NOW()
             WHERE volunteer_id = $1`,
            [volunteerId],
          );
          await tx.query(
            `UPDATE volunteer_application_history
             SET note = 'Identity redacted following permanent account deletion.'
             WHERE application_id IN (
               SELECT id FROM volunteer_applications WHERE volunteer_id = $1
             )`,
            [volunteerId],
          );
          await tx.query(
            `UPDATE volunteers
             SET user_id = NULL,
                 full_name = 'Former Volunteer ' || LEFT(id::text, 8),
                 registration_number = 'REDACTED-' || id::text,
                 email = 'redacted+' || id::text || '@invalid.example',
                 mobile_number = NULL,
                 gender = NULL,
                 blood_group = NULL,
                 blood_connect_contact_consent = FALSE,
                 qr_token = 'REDACTED-' || gen_random_uuid()::text,
                 account_status = 'INACTIVE',
                 deactivated_at = COALESCE(deactivated_at, NOW()),
                 identity_redacted_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1 AND user_id = $2`,
            [volunteerId, target.id],
          );
        }

        await tx.query(
          `UPDATE department_assignments
           SET is_active = FALSE, revoked_at = COALESCE(revoked_at, NOW())
           WHERE user_id = $1 AND is_active = TRUE`,
          [target.id],
        );

        // These rows are contact cards, not account-owned history. Preserve
        // every field except the optional user link so coordinators can be removed.
        await tx.query('UPDATE department_convenors SET user_id = NULL WHERE user_id = $1', [target.id]);

        // These two tables are explicitly account-owned; institutional records
        // above remain attached to their retained volunteer parent.
        await tx.query('DELETE FROM announcement_reads WHERE user_id = $1', [target.id]);
        await tx.query('DELETE FROM notifications WHERE user_id = $1', [target.id]);

        await recordAuditLog(tx, {
          actorUserId: req.authUser!.id,
          action: 'USER_PERMANENTLY_DELETED',
          entityType: 'user',
          entityId: target.id,
          metadata: {
            outcome: 'SUCCESS',
            roleCode: target.role_code,
            authorizedDepartmentIds,
            hadVolunteerProfile: Boolean(volunteerId),
            identityRedacted: Boolean(volunteerId),
            reason,
          },
          req,
        });

        await tx.query('DELETE FROM users WHERE id = $1', [target.id]);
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
          reason,
        },
        req,
      });
      if (databaseError.code === '42P01' || databaseError.code === '42703') {
        throw new AppError(
          503,
          'DATABASE_MIGRATIONS_PENDING',
          'Account deletion requires the current database schema. Apply all pending migrations, including 019_preserve_history_on_account_deletion.sql, then retry.',
        );
      }
      if (databaseError.code === '23503' || databaseError.code === '23001') {
        throw new AppError(
          409,
          'USER_HAS_RETAINED_RECORDS',
          'Permanent deletion was blocked because an institutional record must be retained. No changes were saved. Contact an administrator to review the account’s records.',
        );
      }
      throw err;
    }

    const verification = await req.db.query<{ exists: boolean }>('SELECT EXISTS (SELECT 1 FROM users WHERE id = $1) AS exists', [userId]);
    if (verification.rows[0]?.exists) {
      throw new AppError(500, 'DELETION_VERIFICATION_FAILED', 'The account deletion could not be verified. Contact an administrator before retrying.');
    }
    res.json({ success: true, data: { id: userId, deleted: true }, message: 'User account permanently deleted.' });
  }),
);
