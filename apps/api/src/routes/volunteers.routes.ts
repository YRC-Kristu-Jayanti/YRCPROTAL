import { Router } from 'express';
import * as XLSX from 'xlsx';
import { z } from 'zod';
import { mobileNumberSchema, PERMISSIONS, ROLES } from '@yrc/shared';
import {
  assertDepartmentAccess,
  isSuperAdmin,
  requireAnyPermission,
  requirePermission,
  requireAuth,
} from '../middleware/auth.js';
import { memoryUpload, verifyMagicBytes } from '../middleware/upload.js';
import { initializeVolunteerSemesterEligibility, resolveCurrentBatchSemester } from '../services/academic.service.js';
import { snapshotVolunteerSemesterEligibility } from '../services/eligibility.service.js';
import { recordAuditLog } from '../utils/audit.js';
import { generateQrToken, hashPassword } from '../utils/crypto.js';
import { AppError, asyncHandler } from '../utils/errors.js';
import { lockRegistrationDetails, normalizeMobileNumber } from '../utils/registration-lock.js';

export const volunteersRouter = Router();

function receivingLeaderScopeSql(departmentParameter: string): string { return `
  SELECT DISTINCT leader.id
  FROM users leader JOIN roles leader_role ON leader_role.id = leader.role_id AND leader_role.code = 'DEPARTMENT_LEADER'
  JOIN department_assignments da ON da.user_id = leader.id AND da.is_active = TRUE
  JOIN roles assignment_role ON assignment_role.id = da.role_id AND assignment_role.code = 'DEPARTMENT_LEADER'
  WHERE leader.status = 'ACTIVE' AND da.department_id = ${departmentParameter}
  UNION
  SELECT DISTINCT leader.id
  FROM users leader JOIN roles leader_role ON leader_role.id = leader.role_id AND leader_role.code = 'DEPARTMENT_LEADER'
  JOIN department_assignments da ON da.user_id = leader.id AND da.is_active = TRUE
  JOIN roles assignment_role ON assignment_role.id = da.role_id AND assignment_role.code = 'DEPARTMENT_LEADER'
  JOIN department_access_group_members assigned ON assigned.department_id = da.department_id AND assigned.role_id = da.role_id
  JOIN department_access_group_members receiving ON receiving.group_code = assigned.group_code AND receiving.role_id = da.role_id
  WHERE leader.status = 'ACTIVE' AND receiving.department_id = ${departmentParameter}`; }

volunteersRouter.use(requireAuth);

// Volunteers may ask to move to a different department. The request does not
// change their current scope until a leader of the receiving department approves.
volunteersRouter.post('/department-corrections', asyncHandler(async (req, res) => {
  if (req.authUser!.role !== ROLES.VOLUNTEER || !req.authUser!.volunteerId) {
    throw new AppError(403, 'FORBIDDEN', 'Only volunteers can request a department correction.');
  }
  const input = z.object({ requestedDepartmentId: z.string().uuid() }).parse(req.body);
  const result = await req.db.withTransaction(async (tx) => {
    // Lock the destination first, matching approval/deactivation order. This
    // prevents volunteer->department / department->volunteer deadlocks.
    const target = await tx.query<{ id: string }>(
      "SELECT id FROM departments WHERE id = $1 AND status = 'ACTIVE' FOR UPDATE",
      [input.requestedDepartmentId],
    );
    if (!target.rows[0]) throw new AppError(400, 'INVALID_DEPARTMENT', 'Select an active department.');
    const volunteer = await tx.query<{ department_id: string }>(
      'SELECT department_id FROM volunteers WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [req.authUser!.volunteerId, req.authUser!.id],
    );
    if (!volunteer.rows[0]) throw new AppError(404, 'VOLUNTEER_NOT_FOUND', 'Volunteer profile not found.');
    if (volunteer.rows[0].department_id === input.requestedDepartmentId) {
      throw new AppError(400, 'SAME_DEPARTMENT', 'Your profile is already assigned to that department.');
    }
    const pending = await tx.query<{ id: string }>(
      "SELECT id FROM department_correction_requests WHERE volunteer_id = $1 AND status = 'PENDING'",
      [req.authUser!.volunteerId],
    );
    if (pending.rows[0]) throw new AppError(409, 'DEPARTMENT_CORRECTION_PENDING', 'You already have a department correction request awaiting review.');
    const created = await tx.query<{ id: string }>(
      'INSERT INTO department_correction_requests (volunteer_id, current_department_id, requested_department_id) VALUES ($1, $2, $3) RETURNING id',
      [req.authUser!.volunteerId, volunteer.rows[0].department_id, input.requestedDepartmentId],
    );
    const notifiedLeaders = await tx.query<{ id: string }>(
      `INSERT INTO notifications (user_id, title, message, type, link)
       SELECT leaders.id, 'Department correction request', 'A volunteer requested to join your department.', 'INFO', '/volunteers'
       FROM (${receivingLeaderScopeSql('$1')}) leaders RETURNING id`,
      [input.requestedDepartmentId],
    );
    if (!notifiedLeaders.rows.length) {
      throw new AppError(409, 'NO_RECEIVING_LEADER', 'The receiving department has no active Department Leader to review this request.');
    }
    return created.rows[0].id;
  });
  res.status(201).json({ success: true, data: { id: result }, message: 'Department correction request submitted.' });
}));

volunteersRouter.get('/department-corrections/mine', asyncHandler(async (req, res) => {
  if (req.authUser!.role !== ROLES.VOLUNTEER || !req.authUser!.volunteerId) {
    throw new AppError(403, 'FORBIDDEN', 'Only volunteers can view their department correction requests.');
  }
  const rows = await req.db.query(
    `SELECT r.id, r.status, r.submitted_at, r.decided_at, r.decision_message,
            requested.id AS requested_department_id, requested.name AS requested_department_name
     FROM department_correction_requests r JOIN departments requested ON requested.id = r.requested_department_id
     WHERE r.volunteer_id = $1 ORDER BY r.submitted_at DESC`,
    [req.authUser!.volunteerId],
  );
  res.json({ success: true, data: rows.rows });
}));

volunteersRouter.get('/department-corrections/inbox', asyncHandler(async (req, res) => {
  const oversight = isSuperAdmin(req.authUser!);
  if (!oversight && (req.authUser!.role !== ROLES.DEPARTMENT_LEADER
    || !req.authUser!.permissions.includes(PERMISSIONS.VOLUNTEERS_REVIEW_DEPARTMENT_CORRECTIONS))) {
    throw new AppError(403, 'FORBIDDEN', 'Only receiving department leaders may review these requests.');
  }
  const rows = await req.db.query(
    `SELECT r.id, r.submitted_at, r.decision_message,
            v.id AS volunteer_id, v.full_name, v.registration_number, v.department_id AS current_department_id,
            current.name AS current_department_name,
            target.id AS requested_department_id, target.name AS requested_department_name
     FROM department_correction_requests r
     JOIN volunteers v ON v.id = r.volunteer_id
     JOIN departments current ON current.id = v.department_id
     JOIN departments target ON target.id = r.requested_department_id
     WHERE r.status = 'PENDING' AND ($2::boolean OR EXISTS (
       SELECT 1 FROM users leader
       JOIN roles leader_role ON leader_role.id = leader.role_id AND leader_role.code = 'DEPARTMENT_LEADER'
       JOIN department_assignments da ON da.user_id = leader.id AND da.is_active = TRUE
       JOIN roles assignment_role ON assignment_role.id = da.role_id AND assignment_role.code = 'DEPARTMENT_LEADER'
       WHERE leader.id = $1 AND leader.status = 'ACTIVE' AND da.department_id = r.requested_department_id
       UNION
       SELECT 1 FROM users leader
       JOIN roles leader_role ON leader_role.id = leader.role_id AND leader_role.code = 'DEPARTMENT_LEADER'
       JOIN department_assignments da ON da.user_id = leader.id AND da.is_active = TRUE
       JOIN roles assignment_role ON assignment_role.id = da.role_id AND assignment_role.code = 'DEPARTMENT_LEADER'
       JOIN department_access_group_members assigned ON assigned.department_id = da.department_id AND assigned.role_id = da.role_id
       JOIN department_access_group_members receiving ON receiving.group_code = assigned.group_code AND receiving.role_id = da.role_id
       WHERE leader.id = $1 AND leader.status = 'ACTIVE' AND receiving.department_id = r.requested_department_id
     ))
     ORDER BY r.submitted_at ASC`,
    [req.authUser!.id, oversight],
  );
  res.json({ success: true, data: rows.rows });
}));

volunteersRouter.post('/department-corrections/:id/decision', asyncHandler(async (req, res) => {
  if (req.authUser!.role !== ROLES.DEPARTMENT_LEADER
    || !req.authUser!.permissions.includes(PERMISSIONS.VOLUNTEERS_REVIEW_DEPARTMENT_CORRECTIONS)) {
    throw new AppError(403, 'FORBIDDEN', 'Only department leaders can review these requests.');
  }
  const requestId = z.string().uuid().parse(req.params.id);
  const input = z.object({ decision: z.enum(['APPROVED', 'REJECTED']), message: z.string().trim().max(500).optional() }).parse(req.body);
  await req.db.withTransaction(async (tx) => {
    const targetPreview = await tx.query<{ requested_department_id: string }>(
      'SELECT requested_department_id FROM department_correction_requests WHERE id = $1', [requestId],
    );
    if (!targetPreview.rows[0]) throw new AppError(404, 'REQUEST_NOT_FOUND', 'Department correction request not found.');
    // Lock the receiving department before the request row. Deactivation uses
    // the same lock order, avoiding a request/department deadlock.
    const receivingDepartment = await tx.query<{ id: string; status: string }>(
      'SELECT id, status FROM departments WHERE id = $1 FOR UPDATE', [targetPreview.rows[0].requested_department_id],
    );
    if (!receivingDepartment.rows[0] || receivingDepartment.rows[0].status !== 'ACTIVE') {
      throw new AppError(409, 'RECEIVING_DEPARTMENT_INACTIVE', 'The receiving department is no longer active; this request cannot be approved.');
    }
    const request = await tx.query<{ volunteer_id: string; current_department_id: string; actual_department_id: string; requested_department_id: string; status: string; user_id: string | null }>(
      `SELECT r.volunteer_id, r.current_department_id, v.department_id AS actual_department_id, r.requested_department_id, r.status, v.user_id
       FROM department_correction_requests r JOIN volunteers v ON v.id = r.volunteer_id
       WHERE r.id = $1 FOR UPDATE OF r, v`, [requestId],
    );
    const row = request.rows[0];
    if (!row) throw new AppError(404, 'REQUEST_NOT_FOUND', 'Department correction request not found.');
    if (row.status !== 'PENDING') throw new AppError(409, 'REQUEST_ALREADY_DECIDED', 'This request has already been decided.');
    if (row.current_department_id !== row.actual_department_id) throw new AppError(409, 'DEPARTMENT_CHANGED', 'The volunteer department changed after this request was submitted.');
    if (row.requested_department_id !== receivingDepartment.rows[0].id) throw new AppError(409, 'REQUEST_CHANGED', 'The receiving department changed during review. Reload the request and try again.');
    if (row.user_id === req.authUser!.id) throw new AppError(403, 'SELF_APPROVAL_BLOCKED', 'You cannot decide your own department correction request.');
    const directLeader = await tx.query<{ id: string }>(
      `SELECT da.id FROM department_assignments da
       JOIN roles assignment_role ON assignment_role.id = da.role_id AND assignment_role.code = 'DEPARTMENT_LEADER'
       JOIN users leader ON leader.id = da.user_id AND leader.status = 'ACTIVE'
       JOIN roles leader_role ON leader_role.id = leader.role_id AND leader_role.code = 'DEPARTMENT_LEADER'
       WHERE da.user_id = $1 AND da.department_id = $2 AND da.is_active = TRUE
       FOR UPDATE OF da, leader`, [req.authUser!.id, row.requested_department_id],
    );
    const sharedLeader = directLeader.rows[0] ? directLeader : await tx.query<{ id: string }>(
      `SELECT da.id FROM department_assignments da
       JOIN roles assignment_role ON assignment_role.id = da.role_id AND assignment_role.code = 'DEPARTMENT_LEADER'
       JOIN users leader ON leader.id = da.user_id AND leader.status = 'ACTIVE'
       JOIN roles leader_role ON leader_role.id = leader.role_id AND leader_role.code = 'DEPARTMENT_LEADER'
       JOIN department_access_group_members assigned ON assigned.department_id = da.department_id AND assigned.role_id = da.role_id
       JOIN department_access_group_members receiving ON receiving.group_code = assigned.group_code AND receiving.role_id = da.role_id
       WHERE da.user_id = $1 AND receiving.department_id = $2 AND da.is_active = TRUE
       FOR UPDATE OF da, leader`, [req.authUser!.id, row.requested_department_id],
    );
    if (!sharedLeader.rows[0]) throw new AppError(403, 'FORBIDDEN', 'Only an active leader assigned to the receiving department may decide this request.');
    if (input.decision === 'APPROVED') {
      await tx.query('UPDATE volunteers SET department_id = $1, updated_at = NOW() WHERE id = $2', [row.requested_department_id, row.volunteer_id]);
    }
    await tx.query(
      `UPDATE department_correction_requests
       SET status = $1, decided_at = NOW(), decided_by = $2, decision_message = $3 WHERE id = $4`,
      [input.decision, req.authUser!.id, input.message ?? null, requestId],
    );
    if (row.user_id) {
      await tx.query(
        'INSERT INTO notifications (user_id, title, message, type) VALUES ($1, $2, $3, $4)',
        [row.user_id, `Department correction ${input.decision.toLowerCase()}`, input.message?.trim() || `Your request to change departments was ${input.decision.toLowerCase()}.`, 'INFO'],
      );
    }
    await recordAuditLog(tx, {
      actorUserId: req.authUser!.id, action: `DEPARTMENT_CORRECTION_${input.decision}`,
      entityType: 'department_correction_request', entityId: requestId,
      metadata: { volunteerId: row.volunteer_id, requestedDepartmentId: row.requested_department_id, message: input.message ?? null }, req,
    });
  });
  res.json({ success: true, message: `Department correction request ${input.decision.toLowerCase()}.` });
}));

// List/search volunteers (strictly scoped by department unless Super Admin)
volunteersRouter.get(
  '/',
  requireAnyPermission([PERMISSIONS.VOLUNTEERS_VIEW_ALL, PERMISSIONS.VOLUNTEERS_VIEW_DEPT]),
  asyncHandler(async (req, res) => {
    const user = req.authUser!;
    const search = (req.query.search as string | undefined)?.trim() ?? '';
    const departmentId = (req.query.departmentId as string | undefined)?.trim() ?? '';
    const batchId = (req.query.batchId as string | undefined)?.trim() ?? '';
    const semesterId = (req.query.semesterId as string | undefined)?.trim() ?? '';
    const status = (req.query.status as string | undefined)?.trim() ?? '';

    const params: unknown[] = [];
    const where: string[] = ['v.identity_redacted_at IS NULL'];

    if (!isSuperAdmin(user)) {
      if (user.departmentIds.length === 0) {
        return res.json({ success: true, data: [] });
      }
      if (departmentId) {
        assertDepartmentAccess(user, departmentId);
        params.push(departmentId);
        where.push(`v.department_id = $${params.length}`);
      } else {
        params.push(user.departmentIds);
        where.push(`v.department_id = ANY($${params.length}::uuid[])`);
      }
    } else if (departmentId) {
      params.push(departmentId);
      where.push(`v.department_id = $${params.length}`);
    }

    if (search) {
      params.push(`%${search}%`);
      where.push(
        `(v.full_name ILIKE $${params.length} OR v.registration_number ILIKE $${params.length} OR v.email ILIKE $${params.length})`,
      );
    }
    if (batchId) {
      params.push(batchId);
      where.push(`v.batch_id = $${params.length}`);
    }
    if (semesterId) {
      params.push(semesterId);
      where.push(`v.current_semester_id = $${params.length}`);
    }
    if (status) {
      params.push(status);
      where.push(`v.account_status = $${params.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await req.db.query(
      `SELECT v.id, v.user_id, v.full_name, v.registration_number, v.course,
      v.email, v.mobile_number, v.gender, v.blood_group, v.qr_token, v.account_status, v.registered_at,
              d.id AS department_id, d.code AS department_code, d.name AS department_name,
              ab.id AS batch_id, ab.batch_code, ab.name AS batch_name,
              s.id AS semester_id, s.semester_number, s.label AS semester_label,
              er.status AS eligibility_status,
              COALESCE(er.activities_completed, 0)::int AS activities_completed
       FROM volunteers v
       JOIN departments d ON d.id = v.department_id
       JOIN academic_batches ab ON ab.id = v.batch_id
       JOIN semesters s ON s.id = v.current_semester_id
       LEFT JOIN batch_semesters bs ON bs.batch_id = v.batch_id AND bs.semester_id = v.current_semester_id
       LEFT JOIN eligibility_records er ON er.volunteer_id = v.id AND er.batch_semester_id = bs.id AND er.is_snapshot = FALSE
       ${whereSql}
       ORDER BY v.full_name ASC`,
      params,
    );

    res.json({ success: true, data: rows.rows });
  }),
);


 // Blood Connect contact access is restricted by a dedicated permission and role allowlist.
volunteersRouter.get(
  '/blood-connect',
  requirePermission(PERMISSIONS.BLOOD_CONNECT_VIEW),
  asyncHandler(async (req, res) => {
    const user = req.authUser!;
    if (![ROLES.SUPER_ADMIN, ROLES.DEPARTMENT_ADMIN, ROLES.DEPARTMENT_LEADER, ROLES.JOINT_SECRETARY].includes(user.role as typeof ROLES.SUPER_ADMIN)) {
      throw new AppError(403, 'FORBIDDEN', 'Blood Connect is available to authorized YRC coordinators only.');
    }
    const params: unknown[] = [];
    const where: string[] = ["v.account_status = 'ACTIVE'"];
    const search = String(req.query.search ?? '').trim();
    if (search) {
      params.push(`%${search}%`);
      where.push(`(v.full_name ILIKE $${params.length} OR v.registration_number ILIKE $${params.length} OR v.mobile_number ILIKE $${params.length} OR v.department_id IN (SELECT id FROM departments WHERE name ILIKE $${params.length}))`);
    }
    const bloodGroup = String(req.query.bloodGroup ?? '').trim();
    if (bloodGroup && bloodGroup !== 'ALL') {
      if (bloodGroup === 'UNKNOWN') where.push("(v.blood_group IS NULL OR v.blood_group = 'UNKNOWN')");
      else {
        params.push(bloodGroup);
        where.push(`v.blood_group = $${params.length}`);
      }
    }
    const departmentId = String(req.query.departmentId ?? '').trim();
    if (departmentId) { params.push(departmentId); where.push(`v.department_id = $${params.length}`); }
    const batchId = String(req.query.batchId ?? '').trim();
    if (batchId) {
      params.push(batchId);
      where.push(`v.batch_id = $${params.length}`);
    }
    const result = await req.db.query(
      `SELECT v.id, v.full_name, v.registration_number, v.mobile_number,
              v.blood_group, d.name AS department_name, d.code AS department_code,
              ab.name AS batch_name, s.label AS semester_label
       FROM volunteers v
       JOIN departments d ON d.id = v.department_id
       JOIN academic_batches ab ON ab.id = v.batch_id
       JOIN semesters s ON s.id = v.current_semester_id
       WHERE ${where.join(' AND ')}
       ORDER BY v.full_name ASC`,
      params,
    );
    await recordAuditLog(req.db, { actorUserId: user.id, action: 'BLOOD_CONNECT_DIRECTORY_ACCESSED', entityType: 'blood_connect_directory', metadata: { resultCount: result.rows.length, bloodGroup: bloodGroup || 'ALL' }, req });
    res.json({ success: true, data: result.rows });
  }),
);

// Registration management is scoped to the reviewing administrator's departments.
volunteersRouter.get(
  '/registrations',
  requireAnyPermission([PERMISSIONS.VOLUNTEERS_REVIEW_REGISTRATIONS]),
  asyncHandler(async (req, res) => {
    const user = req.authUser!;
    if (!isSuperAdmin(user) && user.departmentIds.length === 0) {
      return res.json({ success: true, data: [] });
    }

    const params: unknown[] = [];
    const where: string[] = [];
    if (!isSuperAdmin(user)) {
      params.push(user.departmentIds);
      where.push(`a.department_id = ANY($${params.length}::uuid[])`);
    }
    const status = String(req.query.status ?? '').trim();
    if (['PENDING_APPROVAL', 'APPROVED', 'REJECTED'].includes(status)) {
      params.push(status);
      where.push(`a.status = $${params.length}`);
    }
    const search = String(req.query.search ?? '').trim();
    if (search) {
      params.push(`%${search}%`);
      where.push(`(a.full_name ILIKE $${params.length} OR a.registration_number ILIKE $${params.length} OR a.email ILIKE $${params.length})`);
    }
    const departmentId = String(req.query.departmentId ?? '').trim();
    if (departmentId && isSuperAdmin(user)) {
      params.push(z.string().uuid().parse(departmentId));
      where.push(`a.department_id = $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const pending = await req.db.query(
      `SELECT a.id, a.full_name, a.date_of_birth, a.gender, a.registration_number,
              a.department_id, a.course, a.batch_id, a.batch_semester_id, a.email,
              a.mobile_number, a.blood_group, a.blood_connect_contact_consent, a.terms_accepted_at, a.status, a.rejection_reason,
              a.volunteer_id, a.reviewed_by, a.reviewed_at, a.submitted_at, a.updated_at,
              d.name AS department_name, ab.name AS batch_name,
              ab.batch_code, s.label AS semester_label,
              COALESCE((
                SELECT JSON_AGG(JSON_BUILD_OBJECT(
                  'action', h.action, 'note', h.note, 'created_at', h.created_at,
                  'actor_name', reviewer.full_name
                ) ORDER BY h.created_at ASC)
                FROM volunteer_application_history h
                LEFT JOIN users reviewer ON reviewer.id = h.actor_user_id
                WHERE h.application_id = a.id
              ), '[]'::json) AS history
       FROM volunteer_applications a
       JOIN departments d ON d.id = a.department_id
       JOIN academic_batches ab ON ab.id = a.batch_id
       JOIN batch_semesters bs ON bs.id = a.batch_semester_id
       JOIN semesters s ON s.id = bs.semester_id
       ${whereSql}
       ORDER BY a.submitted_at DESC`,
      params,
    );
    res.json({ success: true, data: pending.rows });
  }),
);

volunteersRouter.post(
  '/registrations/:id/decision',
  requireAnyPermission([PERMISSIONS.VOLUNTEERS_REVIEW_REGISTRATIONS]),
  asyncHandler(async (req, res) => {
    const applicationId = z.string().uuid().parse(req.params.id);
    const input = z.object({
      action: z.enum(['approve', 'reject', 'reconsider']),
      reason: z.string().trim().max(500).optional(),
      emailOwnershipVerified: z.boolean().optional(),
    }).parse(req.body);
    if (input.action === 'reject' && (!input.reason || input.reason.length < 3)) {
      throw new AppError(400, 'REJECTION_REASON_REQUIRED', 'Enter a reason for rejection.');
    }

    await req.db.withTransaction(async (tx) => {
      const applicationRes = await tx.query<{
        id: string; status: string; department_id: string; full_name: string;
        registration_number: string; course: string; batch_id: string; batch_semester_id: string;
        email: string; mobile_number: string | null; gender: string | null; blood_group: string | null; blood_connect_contact_consent: boolean; password_hash: string | null;
      }>(
        `SELECT * FROM volunteer_applications WHERE id = $1 FOR UPDATE`,
        [applicationId],
      );
      const application = applicationRes.rows[0];
      if (!application) throw new AppError(404, 'NOT_FOUND', 'Registration request not found.');
      assertDepartmentAccess(req.authUser!, application.department_id);

      if (input.action === 'reconsider') {
        if (!application.password_hash || !application.mobile_number) {
          throw new AppError(409, 'APPLICATION_CREDENTIAL_MISSING', 'This application no longer has credentials and cannot be reopened for account approval.');
        }
        if (application.status !== 'REJECTED') {
          throw new AppError(409, 'APPLICATION_NOT_REJECTED', 'Only rejected applications can be reconsidered.');
        }
        await lockRegistrationDetails(
          tx,
          application.registration_number,
          application.email,
          application.mobile_number,
        );
        const duplicate = await tx.query(
          `SELECT 1 WHERE
             EXISTS (
               SELECT 1 FROM volunteer_applications a
               WHERE a.id <> $1 AND a.status IN ('PENDING_APPROVAL', 'APPROVED')
                 AND (
                   UPPER(a.registration_number) = UPPER($2)
                   OR LOWER(a.email) = LOWER($3)
                   OR a.mobile_number = $4
                 )
             )
             OR EXISTS (
               SELECT 1 FROM volunteers v LEFT JOIN users u ON u.id = v.user_id
               WHERE UPPER(v.registration_number) = UPPER($2)
                  OR LOWER(v.email) = LOWER($3)
                  OR regexp_replace(v.mobile_number, '[^0-9+]', '', 'g') = $4
                  OR LOWER(u.email) = LOWER($3)
             )
           LIMIT 1`,
          [
            applicationId,
            application.registration_number,
            application.email,
            application.mobile_number,
          ],
        );
        if (duplicate.rows[0]) {
          throw new AppError(
            409,
            'REGISTRATION_DETAILS_IN_USE',
            'Another application or volunteer account already uses these registration details.',
          );
        }
        await tx.query(
          `UPDATE volunteer_applications SET status = 'PENDING_APPROVAL', rejection_reason = '',
             reviewed_by = NULL, reviewed_at = NULL, updated_at = NOW() WHERE id = $1`,
          [applicationId],
        );
        await tx.query(
          `INSERT INTO volunteer_application_history (application_id, actor_user_id, action, note)
           VALUES ($1, $2, 'RECONSIDERED', $3)`,
          [applicationId, req.authUser!.id, input.reason ?? 'Application reopened for review'],
        );
        await recordAuditLog(tx, {
          actorUserId: req.authUser!.id,
          action: 'VOLUNTEER_APPLICATION_RECONSIDERED',
          entityType: 'volunteer_application',
          entityId: applicationId,
          metadata: { departmentId: application.department_id },
          req,
        });
        return;
      }

      if (application.status !== 'PENDING_APPROVAL') {
        throw new AppError(409, 'APPLICATION_ALREADY_REVIEWED', 'Only pending applications awaiting review can be decided.');
      }

      if (input.action === 'reject') {
        await tx.query(
          `UPDATE volunteer_applications SET status = 'REJECTED', rejection_reason = $1,
             reviewed_by = $2, reviewed_at = NOW(), updated_at = NOW() WHERE id = $3`,
          [input.reason, req.authUser!.id, applicationId],
        );
      } else {
        if (!application.password_hash || !application.mobile_number) {
          throw new AppError(409, 'APPLICATION_CREDENTIAL_MISSING', 'This application has no password credential and cannot be approved.');
        }
        await lockRegistrationDetails(
          tx,
          application.registration_number,
          application.email,
          application.mobile_number,
        );
        const lockedBatch = await tx.query<{ id: string }>(
          `SELECT id FROM academic_batches WHERE id = $1 FOR UPDATE`,
          [application.batch_id],
        );
        if (!lockedBatch.rows[0]) {
          throw new AppError(409, 'BATCH_SEMESTER_UNAVAILABLE', 'The selected academic batch is no longer available.');
        }
        const duplicate = await tx.query(
          `SELECT 1 WHERE
             EXISTS (
               SELECT 1 FROM volunteers v
               WHERE UPPER(v.registration_number) = UPPER($1) OR LOWER(v.email) = LOWER($2)
                  OR regexp_replace(v.mobile_number, '[^0-9+]', '', 'g') = $3
             )
             OR EXISTS (SELECT 1 FROM users u WHERE LOWER(u.email) = LOWER($2))
           LIMIT 1`,
          [application.registration_number, application.email, application.mobile_number],
        );
        if (duplicate.rows[0]) {
          throw new AppError(409, 'VOLUNTEER_ALREADY_EXISTS', 'A volunteer account already uses this registration number or contact detail.');
        }

        const role = await tx.query<{ id: string }>(`SELECT id FROM roles WHERE code = $1`, [ROLES.VOLUNTEER]);
        const user = await tx.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, full_name, role_id, status)
           VALUES ($1, $2, $3, $4, 'ACTIVE') RETURNING id`,
          [application.email, application.password_hash, application.full_name, role.rows[0].id],
        );
        const semester = await tx.query<{ id: string; semester_id: string }>(
          `SELECT bs.id, bs.semester_id
           FROM batch_semesters bs
           JOIN academic_batches ab ON ab.id = bs.batch_id
           WHERE bs.batch_id = $1 AND bs.is_current = TRUE
             AND ab.status IN ('ACTIVE', 'UPCOMING')
           LIMIT 1
           FOR UPDATE OF bs`,
          [application.batch_id],
        );
        if (!semester.rows[0]) {
          throw new AppError(409, 'BATCH_SEMESTER_UNAVAILABLE', 'The selected academic batch has no current semester available.');
        }

        const volunteer = await tx.query<{ id: string }>(
          `INSERT INTO volunteers (
             user_id, full_name, registration_number, department_id, course,
             batch_id, current_semester_id, email, mobile_number, gender, blood_group, blood_connect_contact_consent, qr_token, account_status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'ACTIVE') RETURNING id`,
          [
            user.rows[0].id, application.full_name, application.registration_number,
            application.department_id, application.course, application.batch_id,
            semester.rows[0].semester_id, application.email, application.mobile_number,
            application.gender, application.blood_group, application.blood_connect_contact_consent, generateQrToken(application.registration_number),
          ],
        );
        await tx.query(
          `INSERT INTO academic_enrollments (volunteer_id, batch_id, semester_id, batch_semester_id, status)
           VALUES ($1, $2, $3, $4, 'ENROLLED')`,
          [volunteer.rows[0].id, application.batch_id, semester.rows[0].semester_id, semester.rows[0].id],
        );
        await initializeVolunteerSemesterEligibility(tx, volunteer.rows[0].id, application.batch_id);
        await tx.query(
          `UPDATE volunteer_applications SET status = 'APPROVED', volunteer_id = $1,
             rejection_reason = '', reviewed_by = $2, reviewed_at = NOW(), updated_at = NOW() WHERE id = $3`,
          [volunteer.rows[0].id, req.authUser!.id, applicationId],
        );
      }

      await tx.query(
        `INSERT INTO volunteer_application_history (application_id, actor_user_id, action, note)
         VALUES ($1, $2, $3, $4)`,
        [applicationId, req.authUser!.id, input.action === 'approve' ? 'APPROVED' : 'REJECTED', input.reason ?? ''],
      );
      await recordAuditLog(tx, {
        actorUserId: req.authUser!.id,
        action: `VOLUNTEER_APPLICATION_${input.action.toUpperCase()}`,
        entityType: 'volunteer_application',
        entityId: applicationId,
        metadata: { departmentId: application.department_id },
        req,
      });
    });
    const actionMessage = { approve: 'Application approved and volunteer account activated.', reject: 'Application rejected.', reconsider: 'Application reopened for review.' }[input.action];
    res.json({ success: true, message: actionMessage });
  }),
);

// Individual volunteer registration by authorized admin/secretary
volunteersRouter.post(
  '/',
  requireAnyPermission([PERMISSIONS.VOLUNTEERS_CREATE_EDIT_DEPT]),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        fullName: z.string().trim().min(2).max(150),
        registrationNumber: z.string().trim().min(4).max(50).regex(/^[A-Za-z0-9_-]+$/),
        departmentId: z.string().uuid(),
        course: z.string().trim().min(2).max(120),
        batchId: z.string().uuid().optional(),
        email: z.string().trim().email(),
        mobileNumber: z.string().trim().min(1).max(60),
        gender: z.enum(['FEMALE', 'MALE', 'NON_BINARY', 'PREFER_NOT_TO_SAY']).optional(),
        password: z.string().min(8).max(128).default('KjuYrc@2026'),
      })
      .parse(req.body);

    assertDepartmentAccess(req.authUser!, input.departmentId);
    const regNo = input.registrationNumber.toUpperCase();
    const mobileNumber = normalizeMobileNumber(input.mobileNumber);
    const email = input.email.toLowerCase();

    const volunteerId = await req.db.withTransaction(async (tx) => {
      const activeDepartment = await tx.query<{ id: string }>(
        `SELECT id FROM departments WHERE id = $1 AND status = 'ACTIVE' FOR SHARE`,
        [input.departmentId],
      );
      if (!activeDepartment.rows[0]) {
        throw new AppError(400, 'DEPARTMENT_INACTIVE', 'Select an active department for a new volunteer registration.');
      }
      await lockRegistrationDetails(tx, regNo, email, mobileNumber);
      const duplicate = await tx.query(
        `SELECT 1 WHERE
           EXISTS (
             SELECT 1 FROM volunteers v
             WHERE UPPER(v.registration_number) = $1 OR LOWER(v.email) = $2
                OR regexp_replace(v.mobile_number, '[^0-9+]', '', 'g') = $3
           )
           OR EXISTS (SELECT 1 FROM users u WHERE LOWER(u.email) = $2)
           OR EXISTS (
             SELECT 1 FROM volunteer_applications a
             WHERE a.status <> 'REJECTED'
               AND (UPPER(a.registration_number) = $1 OR LOWER(a.email) = $2 OR a.mobile_number = $3)
           )
         LIMIT 1`,
        [regNo, email, mobileNumber],
      );
      if (duplicate.rows[0]) {
        throw new AppError(409, 'REGISTRATION_DETAILS_IN_USE', 'A volunteer account or application already uses these details.');
      }

      const roleRes = await tx.query<{ id: string }>(`SELECT id FROM roles WHERE code = $1`, [
        ROLES.VOLUNTEER,
      ]);

      const batchCandidate = await resolveCurrentBatchSemester(tx, input.batchId ? '' : regNo, input.batchId);

      if (!batchCandidate) {
        throw new AppError(400, 'INVALID_BATCH_SEMESTER', 'No matching batch semester found.');
      }
      const lockedBatch = await tx.query<{ id: string; status: string }>(
        'SELECT id, status FROM academic_batches WHERE id = $1 FOR UPDATE',
        [batchCandidate.batch_id],
      );
      if (!lockedBatch.rows[0] || !['ACTIVE', 'UPCOMING'].includes(lockedBatch.rows[0].status)) {
        throw new AppError(400, 'INVALID_BATCH_SEMESTER', 'No matching batch semester found.');
      }
      const selectedSemester = await resolveCurrentBatchSemester(tx, '', batchCandidate.batch_id);
      if (!selectedSemester) {
        throw new AppError(400, 'INVALID_BATCH_SEMESTER', 'No matching batch semester found.');
      }
      const resolvedBatchId = selectedSemester.batch_id;

      const passwordHash = await hashPassword(input.password);
      const userRes = await tx.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, full_name, role_id, status)
         VALUES ($1, $2, $3, $4, 'ACTIVE') RETURNING id`,
        [input.email.toLowerCase(), passwordHash, input.fullName, roleRes.rows[0].id],
      );
      const userId = userRes.rows[0].id;
      const qrToken = generateQrToken(regNo);

      const volRes = await tx.query<{ id: string }>(
        `INSERT INTO volunteers (
          user_id, full_name, registration_number, department_id, course,
          batch_id, current_semester_id, email, mobile_number, gender, qr_token, account_status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'ACTIVE') RETURNING id`,
        [
          userId,
          input.fullName,
          regNo,
          input.departmentId,
          input.course,
          resolvedBatchId,
          selectedSemester.semester_id,
          email,
          mobileNumber,
          input.gender ?? null,
          qrToken,
        ],
      );

      await tx.query(
        `INSERT INTO academic_enrollments (volunteer_id, batch_id, semester_id, batch_semester_id, status)
         VALUES ($1, $2, $3, $4, 'ENROLLED')`,
        [volRes.rows[0].id, resolvedBatchId, selectedSemester.semester_id, selectedSemester.batch_semester_id],
      );

      await initializeVolunteerSemesterEligibility(tx, volRes.rows[0].id, resolvedBatchId);

      await recordAuditLog(tx, {
        actorUserId: req.authUser!.id,
        action: 'VOLUNTEER_CREATED',
        entityType: 'volunteer',
        entityId: volRes.rows[0].id,
        metadata: { registrationNumber: regNo, departmentId: input.departmentId },
        req,
      });

      return volRes.rows[0].id;
    });

    res.status(201).json({ success: true, data: { id: volunteerId } });
  }),
);

// Bulk import volunteers via Excel (.xlsx) or CSV
volunteersRouter.post(
  '/bulk-import',
  requireAnyPermission([PERMISSIONS.VOLUNTEERS_CREATE_EDIT_DEPT]),
  memoryUpload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new AppError(400, 'FILE_REQUIRED', 'Please upload a CSV or XLSX file.');
    if (!verifyMagicBytes(req.file.buffer, req.file.mimetype)) {
      throw new AppError(400, 'INVALID_FILE', 'File signature validation failed.');
    }

    let workbook: XLSX.WorkBook;
    try {
      workbook = XLSX.read(req.file.buffer, {
        type: 'buffer',
        cellFormula: false,
        cellHTML: false,
        bookVBA: false,
        sheetRows: 1001,
      });
    } catch {
      throw new AppError(400, 'INVALID_WORKBOOK', 'The uploaded workbook is malformed or could not be safely parsed.');
    }
    const firstSheetName = workbook.SheetNames[0];
    const firstSheet = firstSheetName ? workbook.Sheets[firstSheetName] : undefined;
    if (!firstSheet) throw new AppError(400, 'INVALID_WORKBOOK', 'The uploaded workbook does not contain a readable worksheet.');
    const fullRange = (firstSheet as XLSX.WorkSheet & { '!fullref'?: string })['!fullref'];
    if (fullRange && XLSX.utils.decode_range(fullRange).e.r > 1000) {
      throw new AppError(400, 'TOO_MANY_ROWS', 'Maximum 1000 rows per bulk import.');
    }
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(firstSheet, { defval: '' });

    if (rows.length === 0) throw new AppError(400, 'EMPTY_FILE', 'Uploaded spreadsheet has no rows.');
    if (rows.length > 1000) throw new AppError(400, 'TOO_MANY_ROWS', 'Maximum 1000 rows per bulk import.');

    const [deptsRes, batchesRes, roleRes] = await Promise.all([
      req.db.query<{ id: string; code: string; name: string }>(`SELECT id, code, name FROM departments WHERE status = 'ACTIVE'`),
      req.db.query<{ id: string; batch_code: string }>(
        `SELECT id, batch_code FROM academic_batches WHERE status IN ('ACTIVE', 'UPCOMING')`,
      ),
      req.db.query<{ id: string }>(`SELECT id FROM roles WHERE code = $1`, [ROLES.VOLUNTEER]),
    ]);

    const deptByCodeOrName = new Map<string, string>();
    for (const d of deptsRes.rows) {
      deptByCodeOrName.set(d.code.toUpperCase(), d.id);
      deptByCodeOrName.set(d.name.toUpperCase(), d.id);
    }
    const batchByCode = new Map(batchesRes.rows.map((batch) => [batch.batch_code.toUpperCase(), batch.id]));
    const volunteerRoleId = roleRes.rows[0].id;

    let imported = 0;
    const errors: Array<{ row: number; registrationNumber?: string; reason: string }> = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const fullName = String(r.fullName ?? r.full_name ?? r['Full Name'] ?? '').trim();
      const regNo = String(r.registrationNumber ?? r.registration_number ?? r['Registration Number'] ?? '')
        .trim()
        .toUpperCase();
      const deptKey = String(r.departmentCode ?? r.department ?? r.Department ?? '').trim().toUpperCase();
      const course = String(r.course ?? r.Course ?? '').trim();
      const batchCode = String(r.batchCode ?? r.batch ?? r.Batch ?? '').trim().toUpperCase();
      const email = String(r.email ?? r.Email ?? '').trim().toLowerCase();
      const mobile = String(r.mobileNumber ?? r.mobile_number ?? r.Mobile ?? '').trim();
      const genderRaw = String(r.gender ?? r.Gender ?? '').trim().toUpperCase();
      const gender = ['FEMALE', 'MALE', 'NON_BINARY', 'PREFER_NOT_TO_SAY'].includes(genderRaw)
        ? genderRaw
        : null;

      try {
        const departmentId = deptByCodeOrName.get(deptKey);
        if (!fullName || !regNo || !departmentId || !email || !mobile || !course) {
          errors.push({ row: i + 2, registrationNumber: regNo || undefined, reason: 'Missing or invalid required fields / department.' });
          continue;
        }

        try {
          assertDepartmentAccess(req.authUser!, departmentId);
        } catch {
          errors.push({ row: i + 2, registrationNumber: regNo, reason: 'Department outside your authorized scope.' });
          continue;
        }

        const batchId = batchCode
          ? batchByCode.get(batchCode)
          : (await resolveCurrentBatchSemester(req.db, regNo))?.batch_id;
        if (!batchId) {
          errors.push({ row: i + 2, registrationNumber: regNo, reason: 'Batch could not be matched to an active academic batch.' });
          continue;
        }

        await req.db.withTransaction(async (tx) => {
          const batchRes = await tx.query<{ id: string; status: string }>(
            'SELECT id, status FROM academic_batches WHERE id = $1 FOR UPDATE',
            [batchId],
          );
          const batch = batchRes.rows[0];
          if (!batch || !['ACTIVE', 'UPCOMING'].includes(batch.status)) {
            throw new AppError(400, 'INVALID_BATCH', 'The selected academic batch is not active.');
          }
          const semester = await tx.query<{ bs_id: string; semester_id: string }>(
            `SELECT bs.id AS bs_id, bs.semester_id
             FROM batch_semesters bs
             JOIN semesters s ON s.id = bs.semester_id
             WHERE bs.batch_id = $1 AND bs.is_current = TRUE
               AND s.semester_number BETWEEN 1 AND 6
             FOR UPDATE OF bs`,
            [batchId],
          );
          if (!semester.rows[0]) {
            throw new AppError(409, 'BATCH_SEMESTER_UNAVAILABLE', 'The selected academic batch has no current semester.');
          }

          const passwordHash = await hashPassword(`KjuYrc@${regNo}`);
          const userRes = await tx.query<{ id: string }>(
            `INSERT INTO users (email, password_hash, full_name, role_id, status)
             VALUES ($1, $2, $3, $4, 'ACTIVE') RETURNING id`,
            [email, passwordHash, fullName, volunteerRoleId],
          );
          const qrToken = generateQrToken(regNo);
          const volRes = await tx.query<{ id: string }>(
            `INSERT INTO volunteers (
              user_id, full_name, registration_number, department_id, course,
              batch_id, current_semester_id, email, mobile_number, gender, qr_token, account_status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'ACTIVE') RETURNING id`,
            [userRes.rows[0].id, fullName, regNo, departmentId, course, batchId, semester.rows[0].semester_id, email, mobile, gender, qrToken],
          );
          await tx.query(
            `INSERT INTO academic_enrollments (volunteer_id, batch_id, semester_id, batch_semester_id, status)
             VALUES ($1, $2, $3, $4, 'ENROLLED')`,
            [volRes.rows[0].id, batchId, semester.rows[0].semester_id, semester.rows[0].bs_id],
          );
          await initializeVolunteerSemesterEligibility(tx, volRes.rows[0].id, batchId);
        });
        imported++;
      } catch (err) {
        errors.push({
          row: i + 2,
          registrationNumber: regNo,
          reason: (err as { code?: string })?.code === '23505'
            ? 'Duplicate registration number or email.'
            : err instanceof AppError
              ? err.message
              : 'Batch lookup or database insert failed.',
        });
      }
    }

    await recordAuditLog(req.db, {
      actorUserId: req.authUser!.id,
      action: 'VOLUNTEERS_BULK_IMPORTED',
      entityType: 'volunteer',
      metadata: { totalRows: rows.length, imported, failed: errors.length },
      req,
    });

    res.json({
      success: true,
      data: { totalRows: rows.length, imported, failed: errors.length, errors },
    });
  }),
);

// Individual volunteer profile + participation history + eligibility
volunteersRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const volunteerId = z.string().uuid().parse(req.params.id);
    const volRes = await req.db.query<{ department_id: string; user_id: string | null }>(
      `SELECT v.*, d.code AS department_code, d.name AS department_name,
              ab.batch_code, ab.name AS batch_name,
              s.semester_number, s.label AS semester_label,
              bs.id AS batch_semester_id
       FROM volunteers v
       JOIN departments d ON d.id = v.department_id
       JOIN academic_batches ab ON ab.id = v.batch_id
       JOIN semesters s ON s.id = v.current_semester_id
       LEFT JOIN batch_semesters bs ON bs.batch_id = v.batch_id AND bs.semester_id = v.current_semester_id
       WHERE v.id = $1`,
      [volunteerId],
    );
    const vol = volRes.rows[0];
    if (!vol) throw new AppError(404, 'NOT_FOUND', 'Volunteer not found.');

    if (req.authUser!.role === ROLES.VOLUNTEER) {
      if (req.authUser!.volunteerId !== volunteerId) {
        throw new AppError(403, 'FORBIDDEN', 'Volunteers can only view their own profile.');
      }
    } else {
      assertDepartmentAccess(req.authUser!, vol.department_id);
    }

    const [enrollments, participation] = await Promise.all([
      req.db.query(
        `SELECT ae.*, s.label AS semester_label, s.semester_number, bs.academic_year,
                er.status AS eligibility_status, er.activities_completed, er.activities_required
         FROM academic_enrollments ae
         JOIN semesters s ON s.id = ae.semester_id
         JOIN batch_semesters bs ON bs.id = ae.batch_semester_id
         LEFT JOIN eligibility_records er ON er.volunteer_id = ae.volunteer_id AND er.batch_semester_id = ae.batch_semester_id AND er.is_snapshot = FALSE
         WHERE ae.volunteer_id = $1
         ORDER BY s.semester_number ASC`,
        [volunteerId],
      ),
      req.db.query(
        `SELECT ar.id, ar.method, ar.status AS attendance_status, ar.marked_at,
                e.id AS event_id, e.title AS event_title, e.event_date, e.location,
                ec.name AS category_name, s.label AS credited_semester_label
         FROM attendance_records ar
         JOIN events e ON e.id = ar.event_id
         JOIN event_categories ec ON ec.id = e.category_id
         JOIN batch_semesters bs ON bs.id = ar.batch_semester_id
         JOIN semesters s ON s.id = bs.semester_id
         WHERE ar.volunteer_id = $1
         ORDER BY e.event_date DESC`,
        [volunteerId],
      ),
    ]);

    res.json({
      success: true,
      data: {
        volunteer: vol,
        enrollments: enrollments.rows,
        participation: participation.rows,
      },
    });
  }),
);

// Edit volunteer information or assign to batch (never hard-deletes history)
volunteersRouter.patch(
  '/:id',
  requireAnyPermission([PERMISSIONS.VOLUNTEERS_CREATE_EDIT_DEPT]),
  asyncHandler(async (req, res) => {
    const volunteerId = z.string().uuid().parse(req.params.id);
    const existing = await req.db.query<{ department_id: string; user_id: string | null; batch_id: string; current_semester_id: string; identity_redacted_at: string | null }>(
      `SELECT department_id, user_id, batch_id, current_semester_id, identity_redacted_at FROM volunteers WHERE id = $1`,
      [volunteerId],
    );
    if (!existing.rows[0]) throw new AppError(404, 'NOT_FOUND', 'Volunteer not found.');
    assertDepartmentAccess(req.authUser!, existing.rows[0].department_id);
    if (existing.rows[0].identity_redacted_at) {
      throw new AppError(409, 'VOLUNTEER_IDENTITY_REDACTED', 'This retained volunteer record is anonymized and cannot be edited as an active profile.');
    }

    const input = z
      .object({
        fullName: z.string().trim().min(2).max(150).optional(),
        course: z.string().trim().min(2).max(120).optional(),
        mobileNumber: z.string().trim().min(10).max(20).optional(),
        gender: z.enum(['FEMALE', 'MALE', 'NON_BINARY', 'PREFER_NOT_TO_SAY']).nullable().optional(),
        departmentId: z.string().uuid().optional(),
        batchId: z.string().uuid().optional(),
        accountStatus: z.enum(['ACTIVE', 'INACTIVE', 'SUSPENDED']).optional(),
      })
      .parse(req.body);

    if (input.departmentId) {
      assertDepartmentAccess(req.authUser!, input.departmentId);
    }

    await req.db.withTransaction(async (tx) => {
      const requestedBatchIds = Array.from(
        new Set([existing.rows[0].batch_id, input.batchId].filter((id): id is string => Boolean(id))),
      ).sort();
      const lockedBatches = await tx.query<{ id: string }>(
        `SELECT id FROM academic_batches
         WHERE id = ANY($1::uuid[])
         ORDER BY id
         FOR UPDATE`,
        [requestedBatchIds],
      );
      if (lockedBatches.rows.length !== requestedBatchIds.length) {
        throw new AppError(400, 'INVALID_BATCH', 'A source or target academic batch was not found.');
      }

      const refreshedVolunteer = await tx.query<{
        department_id: string;
        user_id: string;
        batch_id: string;
        current_semester_id: string;
      }>(
        `SELECT department_id, user_id, batch_id, current_semester_id
         FROM volunteers WHERE id = $1 FOR UPDATE`,
        [volunteerId],
      );
      const source = refreshedVolunteer.rows[0];
      if (!source) throw new AppError(404, 'NOT_FOUND', 'Volunteer not found.');
      assertDepartmentAccess(req.authUser!, source.department_id);
      if (input.departmentId) {
        const targetDepartment = await tx.query<{ id: string }>(
          `SELECT id FROM departments WHERE id = $1 AND status = 'ACTIVE' FOR SHARE`,
          [input.departmentId],
        );
        if (!targetDepartment.rows[0]) {
          throw new AppError(400, 'DEPARTMENT_INACTIVE', 'Select an active department for a volunteer transfer.');
        }
      }
      if (!requestedBatchIds.includes(source.batch_id)) {
        throw new AppError(409, 'VOLUNTEER_BATCH_CHANGED', 'The volunteer batch changed during this update. Reload and retry.');
      }

      const updates: string[] = [];
      const params: unknown[] = [];

      if (input.fullName) {
        params.push(input.fullName);
        updates.push(`full_name = $${params.length}`);
        await tx.query(`UPDATE users SET full_name = $1, updated_at = NOW() WHERE id = $2`, [
          input.fullName,
          source.user_id,
        ]);
      }
      if (input.course) {
        params.push(input.course);
        updates.push(`course = $${params.length}`);
      }
      if (input.mobileNumber) {
        params.push(input.mobileNumber);
        updates.push(`mobile_number = $${params.length}`);
      }
      if (input.gender !== undefined) {
        params.push(input.gender);
        updates.push(`gender = $${params.length}`);
      }
      if (input.departmentId) {
        params.push(input.departmentId);
        updates.push(`department_id = $${params.length}`);
      }
      if (input.batchId && input.batchId !== source.batch_id) {
        const bsRes = await tx.query<{ id: string; semester_id: string }>(
          `SELECT id, semester_id FROM batch_semesters
           WHERE batch_id = $1 AND is_current = TRUE
           LIMIT 1 FOR UPDATE`,
          [input.batchId],
        );
        if (!bsRes.rows[0]) throw new AppError(400, 'INVALID_BATCH', 'Target batch has no active semester.');
        const previousSlot = await tx.query<{ id: string }>(
          `SELECT id FROM batch_semesters WHERE batch_id = $1 AND semester_id = $2`,
          [source.batch_id, source.current_semester_id],
        );
        if (previousSlot.rows[0]) {
          await snapshotVolunteerSemesterEligibility(tx, volunteerId, previousSlot.rows[0].id, 'Student admission batch corrected');
          await tx.query(
            `UPDATE academic_enrollments
             SET status = 'COMPLETED', completed_at = COALESCE(completed_at, NOW())
             WHERE volunteer_id = $1 AND batch_semester_id = $2 AND status = 'ENROLLED'`,
            [volunteerId, previousSlot.rows[0].id],
          );
        }
        params.push(input.batchId);
        updates.push(`batch_id = $${params.length}`);
        params.push(bsRes.rows[0].semester_id);
        updates.push(`current_semester_id = $${params.length}`);

        await tx.query(
          `INSERT INTO academic_enrollments (volunteer_id, batch_id, semester_id, batch_semester_id, status)
           VALUES ($1, $2, $3, $4, 'ENROLLED')
           ON CONFLICT (volunteer_id, batch_semester_id)
           DO UPDATE SET status = 'ENROLLED', completed_at = NULL`,
          [volunteerId, input.batchId, bsRes.rows[0].semester_id, bsRes.rows[0].id],
        );
        await initializeVolunteerSemesterEligibility(tx, volunteerId, input.batchId);
      }
      if (input.accountStatus) {
        params.push(input.accountStatus);
        updates.push(`account_status = $${params.length}`);
        if (input.accountStatus === 'ACTIVE') {
          updates.push(`deactivated_at = NULL`);
          await tx.query(`UPDATE users SET status = 'ACTIVE', updated_at = NOW() WHERE id = $1`, [
            source.user_id,
          ]);
        } else {
          updates.push(`deactivated_at = NOW()`);
          const userStatus = input.accountStatus === 'SUSPENDED' ? 'SUSPENDED' : 'DEACTIVATED';
          await tx.query(
            `UPDATE users SET status = $1, token_version = token_version + 1, updated_at = NOW() WHERE id = $2`,
            [userStatus, source.user_id],
          );
        }
      }

      if (updates.length > 0) {
        params.push(volunteerId);
        await tx.query(
          `UPDATE volunteers SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${params.length}`,
          params,
        );
      }

      await recordAuditLog(tx, {
        actorUserId: req.authUser!.id,
        action: input.accountStatus ? `VOLUNTEER_STATUS_${input.accountStatus}` : 'VOLUNTEER_UPDATED',
        entityType: 'volunteer',
        entityId: volunteerId,
        metadata: input,
        req,
      });
    });

    res.json({ success: true, message: 'Volunteer updated successfully (historical records preserved).' });
  }),
);
