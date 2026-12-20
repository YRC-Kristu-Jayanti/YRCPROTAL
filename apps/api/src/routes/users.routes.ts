import { Router } from 'express';
import { z } from 'zod';
import { PERMISSIONS } from '@yrc/shared';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { recordAuditLog } from '../utils/audit.js';
import { hashPassword } from '../utils/crypto.js';
import { AppError, asyncHandler } from '../utils/errors.js';

export const usersRouter = Router();

const retainedRecordForeignKeyConstraints = new Set([
  'academic_enrollments_volunteer_id_fkey',
  'event_participants_volunteer_id_fkey',
  'attendance_records_volunteer_id_fkey',
  'attendance_records_marked_by_fkey',
  'attendance_audit_logs_volunteer_id_fkey',
  'attendance_audit_logs_performed_by_fkey',
  'certificates_volunteer_id_fkey',
  'volunteer_activities_volunteer_id_fkey',
  'eligibility_records_volunteer_id_fkey',
]);

export function isRetainedRecordForeignKeyViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const databaseError = error as { code?: string; constraint?: string };
  return (databaseError.code === '23503' || databaseError.code === '23001')
    && typeof databaseError.constraint === 'string'
    && retainedRecordForeignKeyConstraints.has(databaseError.constraint);
}

usersRouter.use(requireAuth, requirePermission(PERMISSIONS.USERS_MANAGE));

usersRouter.get(
  '/',
  asyncHandler(async (req, res) => {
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

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await req.db.query(
      `SELECT u.id, u.email, u.full_name, u.status, u.last_login_at, u.created_at,
              r.id AS role_id, r.code AS role_code, r.name AS role_name,
              COALESCE(
                JSON_AGG(
                  DISTINCT JSONB_BUILD_OBJECT('departmentId', d.id, 'departmentName', d.name, 'departmentCode', d.code)
                ) FILTER (WHERE da.id IS NOT NULL AND da.is_active = TRUE),
                '[]'::json
              ) AS departments
       FROM users u
       JOIN roles r ON r.id = u.role_id
       LEFT JOIN department_assignments da ON da.user_id = u.id AND da.is_active = TRUE
       LEFT JOIN departments d ON d.id = da.department_id
       ${whereSql}
       GROUP BY u.id, r.id
       ORDER BY r.hierarchy_rank ASC, u.full_name ASC`,
      params,
    );

    const rolesRes = await req.db.query(`SELECT id, code, name, description FROM roles ORDER BY hierarchy_rank ASC`);
    res.json({ success: true, data: { users: rows.rows, roles: rolesRes.rows } });
  }),
);

usersRouter.post(
  '/',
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

usersRouter.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const userId = z.string().uuid().parse(req.params.id);
    if (userId === req.authUser!.id) {
      throw new AppError(400, 'SELF_DELETE_BLOCKED', 'You cannot permanently delete your own account.');
    }

    try {
      await req.db.withTransaction(async (tx) => {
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

        // A role change does not erase the underlying volunteer profile. Lock it
        // by account id regardless of the account's current role; RESTRICT foreign
        // keys on historical records decide whether that profile can be removed.
        const volunteer = await tx.query<{ id: string }>(
          'SELECT id FROM volunteers WHERE user_id = $1 FOR UPDATE',
          [target.id],
        );
        const volunteerId = volunteer.rows[0]?.id;

        // These rows are contact cards, not account-owned history. Preserve
        // every field except the optional user link so coordinators can be removed.
        await tx.query('UPDATE department_convenors SET user_id = NULL WHERE user_id = $1', [target.id]);

        await recordAuditLog(tx, {
          actorUserId: req.authUser!.id,
          action: 'USER_PERMANENTLY_DELETED',
          entityType: 'user',
          entityId: target.id,
          metadata: { roleCode: target.role_code, hadVolunteerProfile: Boolean(volunteerId) },
          req,
        });

        if (volunteerId) {
          await tx.query('DELETE FROM volunteers WHERE id = $1', [volunteerId]);
        }

        await tx.query('DELETE FROM users WHERE id = $1', [target.id]);
      });
    } catch (err) {
      const databaseError = err as { code?: string; constraint?: string };
      if (databaseError.code === '42P01' || databaseError.code === '42703') {
        throw new AppError(
          503,
          'DATABASE_MIGRATIONS_PENDING',
          'Account deletion requires the current database schema. Apply all pending migrations, including 018_link_contacts_to_coordinator_accounts.sql, then retry.',
        );
      }
      if (isRetainedRecordForeignKeyViolation(databaseError)) {
        // The delete transaction has rolled back in full. Keep the volunteer
        // and all institutional records, but block account access and invalidate
        // existing sessions in a separate atomic transaction. The path ID is
        // only used here after a PostgreSQL retained-record constraint failed.
        await req.db.withTransaction(async (tx) => {
          const target = await tx.query<{ id: string }>(
            'SELECT id FROM users WHERE id = $1 FOR UPDATE',
            [userId],
          );
          if (!target.rows[0]) throw new AppError(404, 'USER_NOT_FOUND', 'User account not found.');

          const volunteer = await tx.query<{ id: string }>(
            'SELECT id FROM volunteers WHERE user_id = $1 FOR UPDATE',
            [target.rows[0].id],
          );
          const volunteerId = volunteer.rows[0]?.id ?? null;

          await tx.query(
            `UPDATE users SET status = 'SUSPENDED', token_version = token_version + 1, updated_at = NOW()
             WHERE id = $1`,
            [target.rows[0].id],
          );
          if (volunteerId) {
            await tx.query(
              `UPDATE volunteers SET account_status = 'SUSPENDED', deactivated_at = COALESCE(deactivated_at, NOW()), updated_at = NOW()
               WHERE id = $1`,
              [volunteerId],
            );
          }
          await recordAuditLog(tx, {
            actorUserId: req.authUser!.id,
            action: 'USER_SUSPENDED_FOR_RETAINED_RECORDS',
            entityType: 'user',
            entityId: target.rows[0].id,
            metadata: { volunteerId, constraint: databaseError.constraint },
            req,
          });
        });
        throw new AppError(
          409,
          'USER_HAS_RETAINED_RECORDS',
          'This account is linked to institutional history that must be retained. No historical records were deleted and the account was suspended.',
        );
      }
      throw err;
    }

    res.json({ success: true, message: 'User account permanently deleted.' });
  }),
);
