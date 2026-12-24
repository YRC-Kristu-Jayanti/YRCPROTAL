import { Router } from 'express';
import { z } from 'zod';
import { PERMISSIONS, ROLES, createDepartmentSchema } from '@yrc/shared';
import {
  assertDepartmentAccess,
  isSuperAdmin,
  requireAnyPermission,
  requireAuth,
  requirePermission,
} from '../middleware/auth.js';
import { recordAuditLog } from '../utils/audit.js';
import { hashPassword } from '../utils/crypto.js';
import { AppError, asyncHandler } from '../utils/errors.js';

export const departmentsRouter = Router();

departmentsRouter.use(requireAuth);

// List departments (Super Admin sees all detailed performance; Dept roles see their assigned depts + public directory names)
departmentsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const user = req.authUser!;
    const superAdmin = isSuperAdmin(user);

    const rows = await req.db.query(
      `SELECT d.id, d.code, d.name, d.description, d.status, d.created_at,
              COUNT(DISTINCT v.id) FILTER (WHERE v.account_status = 'ACTIVE')::int AS active_volunteers,
              COUNT(DISTINCT v.id)::int AS total_volunteers,
              COUNT(DISTINCT ar.id) FILTER (WHERE ar.status IN ('PRESENT', 'EXCUSED'))::int AS total_attendances,
              COUNT(DISTINCT er.id) FILTER (WHERE er.is_snapshot = FALSE AND er.status = 'ELIGIBLE')::int AS eligible_count
       FROM departments d
       LEFT JOIN volunteers v ON v.department_id = d.id
       LEFT JOIN attendance_records ar ON ar.volunteer_id = v.id
       LEFT JOIN eligibility_records er ON er.volunteer_id = v.id AND er.is_snapshot = FALSE
       GROUP BY d.id
       ORDER BY d.name ASC`,
    );

    const data = rows.rows.map((row) => {
      const canViewPrivateStats = superAdmin || user.departmentIds.includes(row.id);
      if (canViewPrivateStats) return { ...row, isAssignedScope: user.departmentIds.includes(row.id) };
      return {
        id: row.id,
        code: row.code,
        name: row.name,
        description: row.description,
        status: row.status,
        isAssignedScope: false,
      };
    });

    res.json({ success: true, data });
  }),
);

// Create department (Super Admin only)
departmentsRouter.post(
  '/',
  requirePermission(PERMISSIONS.DEPARTMENTS_CREATE_EDIT),
  asyncHandler(async (req, res) => {
    const input = createDepartmentSchema.parse(req.body);
    const created = await req.db.query(
      `INSERT INTO departments (code, name, description, status, created_by)
       VALUES ($1, $2, $3, 'ACTIVE', $4)
       RETURNING *`,
      [input.code.toUpperCase(), input.name, input.description ?? null, req.authUser!.id],
    );

    await recordAuditLog(req.db, {
      actorUserId: req.authUser!.id,
      action: 'DEPARTMENT_CREATED',
      entityType: 'department',
      entityId: created.rows[0].id,
      metadata: input,
      req,
    });

    res.status(201).json({ success: true, data: created.rows[0] });
  }),
);

// Edit department (Super Admin only)
departmentsRouter.patch(
  '/:id',
  requirePermission(PERMISSIONS.DEPARTMENTS_CREATE_EDIT),
  asyncHandler(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const input = z
      .object({
        name: z.string().trim().min(2).max(150).optional(),
        description: z.string().trim().max(500).optional(),
        status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
      })
      .parse(req.body);

    const updates: string[] = [];
    const params: unknown[] = [];
    if (input.name) {
      params.push(input.name);
      updates.push(`name = $${params.length}`);
    }
    if (input.description !== undefined) {
      params.push(input.description);
      updates.push(`description = $${params.length}`);
    }
    if (input.status) {
      params.push(input.status);
      updates.push(`status = $${params.length}`);
    }
    if (updates.length === 0) throw new AppError(400, 'NO_CHANGES', 'No fields supplied.');

    params.push(id);
    const updated = await req.db.withTransaction(async (tx) => {
      const result = await tx.query(
        `UPDATE departments SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${params.length} RETURNING *`,
        params,
      );
      if (!result.rows[0]) throw new AppError(404, 'NOT_FOUND', 'Department not found.');
      if (input.status === 'INACTIVE') {
        const cancelled = await tx.query<{ id: string; user_id: string | null }>(
          `UPDATE department_correction_requests r
           SET status = 'REJECTED', decided_at = NOW(), decision_message = 'The receiving department was deactivated.'
           FROM volunteers v
           WHERE r.volunteer_id = v.id AND r.status = 'PENDING' AND r.requested_department_id = $1
           RETURNING r.id, v.user_id`, [id],
        );
        for (const request of cancelled.rows) {
          if (request.user_id) await tx.query(
            `INSERT INTO notifications (user_id, title, message, type)
             VALUES ($1, 'Department correction closed', 'The receiving department was deactivated. You may submit a new request to an active department.', 'INFO')`,
            [request.user_id],
          );
        }
      }
      await recordAuditLog(tx, {
        actorUserId: req.authUser!.id,
        action: 'DEPARTMENT_UPDATED',
        entityType: 'department',
        entityId: id,
        metadata: input,
        req,
      });
      return result.rows[0];
    });

    res.json({ success: true, data: updated });
  }),
);

// Detailed department view: leadership assignments, stats, and activity history
departmentsRouter.get(
  '/:id',
  requireAnyPermission([
    PERMISSIONS.DEPARTMENTS_VIEW_ALL,
    PERMISSIONS.DEPARTMENTS_MANAGE_ASSIGNED,
    PERMISSIONS.VOLUNTEERS_VIEW_DEPT,
  ]),
  asyncHandler(async (req, res) => {
    const deptId = z.string().uuid().parse(req.params.id);
    assertDepartmentAccess(req.authUser!, deptId);

    const deptRes = await req.db.query(`SELECT * FROM departments WHERE id = $1`, [deptId]);
    if (!deptRes.rows[0]) throw new AppError(404, 'NOT_FOUND', 'Department not found.');

    const assignmentsRes = await req.db.query(
      `SELECT da.id, da.is_active, da.assigned_at,
              u.id AS user_id, u.full_name, u.email, u.status AS user_status,
              r.code AS role_code, r.name AS role_name
       FROM department_assignments da
       LEFT JOIN users u ON u.id = da.user_id
       JOIN roles r ON r.id = da.role_id
       WHERE da.department_id = $1 AND (da.is_active = TRUE OR da.user_id IS NULL)
       ORDER BY r.hierarchy_rank ASC, u.full_name ASC NULLS LAST`,
      [deptId],
    );

    const volunteersRes = await req.db.query(
      `SELECT v.id, v.full_name, v.registration_number, v.course, v.email,
              v.mobile_number, v.gender, v.account_status, v.registered_at,
              ab.batch_code, ab.name AS batch_name, s.label AS semester_label
       FROM volunteers v
       LEFT JOIN academic_batches ab ON ab.id = v.batch_id
       LEFT JOIN semesters s ON s.id = v.current_semester_id
       WHERE v.department_id = $1 AND v.identity_redacted_at IS NULL
       ORDER BY v.full_name ASC`,
      [deptId],
    );

    const eventsRes = await req.db.query(
      `SELECT DISTINCT e.id, e.title, e.event_date, e.location, e.status, ec.name AS category_name,
              COUNT(ar.id) FILTER (WHERE ar.status IN ('PRESENT', 'EXCUSED'))::int AS dept_attendance_count
       FROM events e
       JOIN event_categories ec ON ec.id = e.category_id
       LEFT JOIN event_departments ed ON ed.event_id = e.id
       LEFT JOIN attendance_records ar ON ar.event_id = e.id
       LEFT JOIN volunteers v ON v.id = ar.volunteer_id AND v.department_id = $1
       WHERE e.department_id = $1 OR ed.department_id = $1 OR e.department_id IS NULL
       GROUP BY e.id, ec.name
       ORDER BY e.event_date DESC
       LIMIT 25`,
      [deptId],
    );

    res.json({
      success: true,
      data: {
        department: deptRes.rows[0],
        assignments: assignmentsRes.rows,
        volunteers: volunteersRes.rows,
        activityHistory: eventsRes.rows,
      },
    });
  }),
);

// Assign department admin / leader / joint secretary to a department
departmentsRouter.post(
  '/:id/assignments',
  requireAnyPermission([PERMISSIONS.DEPARTMENTS_CREATE_EDIT, PERMISSIONS.DEPARTMENTS_MANAGE_ASSIGNED]),
  asyncHandler(async (req, res) => {
    const deptId = z.string().uuid().parse(req.params.id);
    assertDepartmentAccess(req.authUser!, deptId);

    const input = z
      .object({
        email: z.string().trim().email(),
        fullName: z.string().trim().min(2).max(150).optional(),
        password: z.string().min(8).max(128).optional(),
        roleCode: z.enum(['DEPARTMENT_ADMIN', 'DEPARTMENT_LEADER', 'JOINT_SECRETARY']),
        accountMode: z.enum(['create', 'existing']).default('create'),
      })
      .parse(req.body);

    // Department Admin cannot assign another Department Admin (only Super Admin can)
    if (!isSuperAdmin(req.authUser!) && input.roleCode === ROLES.DEPARTMENT_ADMIN) {
      throw new AppError(403, 'FORBIDDEN', 'Only Super Admin can assign Department Administrators.');
    }

    const result = await req.db.withTransaction(async (tx) => {
      const activeDepartment = await tx.query<{ id: string }>(
        `SELECT id FROM departments WHERE id = $1 AND status = 'ACTIVE' FOR SHARE`,
        [deptId],
      );
      if (!activeDepartment.rows[0]) {
        throw new AppError(409, 'DEPARTMENT_INACTIVE', 'Assignments can only be made to an active department.');
      }
      const roleRes = await tx.query<{ id: string }>(`SELECT id FROM roles WHERE code = $1`, [
        input.roleCode,
      ]);
      const roleId = roleRes.rows[0].id;

      let userRes = await tx.query<{ id: string }>(
        `SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
        [input.email],
      );
      let userId = userRes.rows[0]?.id;

      if (input.accountMode === 'create' && userId) {
        throw new AppError(409, 'EMAIL_ALREADY_EXISTS', 'An account already uses this email. Choose the existing volunteer option.');
      }
      if (input.accountMode === 'existing' && !userId) {
        throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'No account uses this email. Choose create leader account to add a new account.');
      }
      if (!userId) {
        if (!input.fullName || !input.password) {
          throw new AppError(
            400,
            'USER_DETAILS_REQUIRED',
            'User does not exist yet; provide fullName and password to create their account.',
          );
        }
        const passwordHash = await hashPassword(input.password);
        const createdUser = await tx.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, full_name, role_id, status)
           VALUES ($1, $2, $3, $4, 'ACTIVE') RETURNING id`,
          [input.email.toLowerCase(), passwordHash, input.fullName, roleId],
        );
        userId = createdUser.rows[0].id;
      } else {
        // Update user's primary role if elevating/changing to assigned leadership role (never demote a Super Admin)
        await tx.query(
          `UPDATE users u SET role_id = $1, token_version = token_version + 1, updated_at = NOW()
           FROM roles r WHERE u.id = $2 AND u.role_id = r.id AND r.code <> 'SUPER_ADMIN'`,
          [roleId, userId],
        );
      }

      const assignment = await tx.query(
        `INSERT INTO department_assignments (user_id, department_id, role_id, is_active, assigned_by)
         VALUES ($1, $2, $3, TRUE, $4)
         ON CONFLICT (user_id, department_id, role_id)
         DO UPDATE SET is_active = TRUE, revoked_at = NULL, assigned_by = EXCLUDED.assigned_by
         RETURNING id`,
        [userId, deptId, roleId, req.authUser!.id],
      );

      await recordAuditLog(tx, {
        actorUserId: req.authUser!.id,
        action: 'DEPARTMENT_ROLE_ASSIGNED',
        entityType: 'department_assignment',
        entityId: assignment.rows[0].id,
        metadata: { departmentId: deptId, userId, roleCode: input.roleCode },
        req,
      });

      return assignment.rows[0].id;
    });

    res.status(201).json({ success: true, data: { assignmentId: result } });
  }),
);

// Revoke a department assignment
departmentsRouter.delete(
  '/:id/assignments/:assignmentId',
  requireAnyPermission([PERMISSIONS.DEPARTMENTS_CREATE_EDIT, PERMISSIONS.DEPARTMENTS_MANAGE_ASSIGNED]),
  asyncHandler(async (req, res) => {
    const deptId = z.string().uuid().parse(req.params.id);
    const assignmentId = z.string().uuid().parse(req.params.assignmentId);
    assertDepartmentAccess(req.authUser!, deptId);

    const existing = await req.db.query<{ role_code: string; user_id: string | null }>(
      `SELECT r.code AS role_code, da.user_id
       FROM department_assignments da JOIN roles r ON r.id = da.role_id
       WHERE da.id = $1 AND da.department_id = $2`,
      [assignmentId, deptId],
    );
    if (!existing.rows[0]) throw new AppError(404, 'NOT_FOUND', 'Assignment not found.');

    if (!isSuperAdmin(req.authUser!) && existing.rows[0].role_code === ROLES.DEPARTMENT_ADMIN) {
      throw new AppError(403, 'FORBIDDEN', 'Only Super Admin can remove Department Administrators.');
    }

    await req.db.withTransaction(async (tx) => {
      await tx.query(
        `UPDATE department_assignments SET is_active = FALSE, revoked_at = NOW() WHERE id = $1`,
        [assignmentId],
      );

      // Account deletion detaches a revoked assignment. It remains an
      // institutional row, but there is no account whose role can be changed.
      if (!existing.rows[0].user_id) {
        await recordAuditLog(tx, {
          actorUserId: req.authUser!.id,
          action: 'DEPARTMENT_ROLE_REVOKED',
          entityType: 'department_assignment',
          entityId: assignmentId,
          metadata: { departmentId: deptId, roleCode: existing.rows[0].role_code, detachedAccount: true },
          req,
        });
        return;
      }

      const account = await tx.query<{ role_id: string; role_code: string; has_volunteer_profile: boolean }>(
        `SELECT u.role_id, r.code AS role_code,
                EXISTS (SELECT 1 FROM volunteers v WHERE v.user_id = u.id) AS has_volunteer_profile
         FROM users u JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1 FOR UPDATE OF u`,
        [existing.rows[0].user_id],
      );
      const currentAccount = account.rows[0];
      let nextRoleId = currentAccount.role_id;
      if (currentAccount.role_code !== ROLES.SUPER_ADMIN) {
        const remainingAssignment = await tx.query<{ role_id: string }>(
          `SELECT da.role_id
           FROM department_assignments da JOIN roles r ON r.id = da.role_id
           WHERE da.user_id = $1 AND da.is_active = TRUE
           ORDER BY r.hierarchy_rank ASC
           LIMIT 1`,
          [existing.rows[0].user_id],
        );
        if (remainingAssignment.rows[0]) {
          nextRoleId = remainingAssignment.rows[0].role_id;
        } else if (currentAccount.has_volunteer_profile) {
          const volunteerRole = await tx.query<{ id: string }>(`SELECT id FROM roles WHERE code = $1`, [ROLES.VOLUNTEER]);
          nextRoleId = volunteerRole.rows[0].id;
        }
      }

      await tx.query(
        `UPDATE users SET role_id = $2, token_version = token_version + 1 WHERE id = $1`,
        [existing.rows[0].user_id, nextRoleId],
      );

      await recordAuditLog(tx, {
        actorUserId: req.authUser!.id,
        action: 'DEPARTMENT_ROLE_REVOKED',
        entityType: 'department_assignment',
        entityId: assignmentId,
        metadata: { departmentId: deptId },
        req,
      });
    });

    res.json({ success: true, message: 'Department assignment revoked.' });
  }),
);
