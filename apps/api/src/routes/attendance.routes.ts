import { Router } from 'express';
import { z } from 'zod';
import {
  PERMISSIONS,
  ROLES,
  correctAttendanceSchema,
  markManualAttendanceSchema,
  markQrAttendanceSchema,
} from '@yrc/shared';
import type { DbClient } from '../db/client.js';
import {
  assertDepartmentAccess,
  isSuperAdmin,
  requireAnyPermission,
  requireAuth,
  requirePermission,
} from '../middleware/auth.js';
import { recalculateVolunteerEligibility } from '../services/eligibility.service.js';
import { recordAuditLog } from '../utils/audit.js';
import { AppError, asyncHandler } from '../utils/errors.js';

export const attendanceRouter = Router();

attendanceRouter.use(requireAuth);

async function markAttendanceCore(
  tx: DbClient,
  params: {
    eventId: string;
    volunteerId: string;
    method: 'QR' | 'MANUAL';
    status: 'PRESENT' | 'EXCUSED';
    actorUserId: string;
    actorDepartmentIds: string[];
    actorIsSuperAdmin: boolean;
    notes?: string;
    deviceInfo?: string;
  },
) {
  const volRes = await tx.query<{
    id: string;
    full_name: string;
    registration_number: string;
    department_id: string;
    batch_id: string;
    account_status: string;
  }>(
    `SELECT id, full_name, registration_number, department_id, batch_id, account_status
     FROM volunteers WHERE id = $1 FOR UPDATE`,
    [params.volunteerId],
  );
  const vol = volRes.rows[0];
  if (!vol) throw new AppError(404, 'VOLUNTEER_NOT_FOUND', 'Volunteer record not found.');
  if (vol.account_status !== 'ACTIVE') {
    throw new AppError(403, 'VOLUNTEER_INACTIVE', 'Volunteer account is inactive or suspended.');
  }

  // Department coordinators can only mark attendance for volunteers in their department (unless Super Admin)
  if (!params.actorIsSuperAdmin && !params.actorDepartmentIds.includes(vol.department_id)) {
    throw new AppError(
      403,
      'DEPARTMENT_ISOLATION_VIOLATION',
      'Cannot mark attendance for a volunteer from another department.',
    );
  }

  const evRes = await tx.query<{
    id: string;
    title: string;
    status: string;
    credits_weight: number;
  }>(`SELECT id, title, status, credits_weight FROM events WHERE id = $1`, [params.eventId]);
  const event = evRes.rows[0];
  if (!event) throw new AppError(404, 'EVENT_NOT_FOUND', 'Event not found.');
  if (!['PUBLISHED', 'COMPLETED'].includes(event.status)) {
    throw new AppError(400, 'EVENT_NOT_ACTIVE', 'Attendance can only be recorded for published or completed events.');
  }

  // Check event department eligibility
  const deptRestrict = await tx.query<{ department_id: string }>(
    `SELECT department_id FROM event_departments WHERE event_id = $1`,
    [params.eventId],
  );
  if (
    deptRestrict.rows.length > 0 &&
    !deptRestrict.rows.some((d) => d.department_id === vol.department_id)
  ) {
    throw new AppError(
      403,
      'VOLUNTEER_DEPARTMENT_INELIGIBLE',
      'Volunteer department is not eligible for this event.',
    );
  }

  // Resolve batch-relative semester mapping for this volunteer's batch!
  const registeredMapping = await tx.query<{ batch_semester_id: string; semester_id: string }>(
    `SELECT ep.batch_semester_id, bs.semester_id
     FROM event_participants ep
     JOIN batch_semesters bs ON bs.id = ep.batch_semester_id
     WHERE ep.event_id = $1 AND ep.volunteer_id = $2 AND ep.batch_semester_id IS NOT NULL`,
    [params.eventId, vol.id],
  );
  const mappingRes = registeredMapping.rows[0] ? registeredMapping : await tx.query<{ batch_semester_id: string; semester_id: string }>(
    `SELECT batch_semester_id, semester_id
     FROM event_batch_semesters
     WHERE event_id = $1 AND batch_id = $2
     LIMIT 1`,
    [params.eventId, vol.batch_id],
  );
  if (!mappingRes.rows[0]) {
    throw new AppError(
      400,
      'BATCH_NOT_MAPPED',
      `This event is not mapped to the volunteer's academic batch.`,
    );
  }
  const resolvedBatchSemesterId = mappingRes.rows[0].batch_semester_id;

  // Prevent duplicate attendance entries
  const dupCheck = await tx.query<{ id: string }>(
    `SELECT id FROM attendance_records WHERE event_id = $1 AND volunteer_id = $2 LIMIT 1`,
    [params.eventId, vol.id],
  );
  if (dupCheck.rows[0]) {
    throw new AppError(
      409,
      'DUPLICATE_ATTENDANCE',
      `Attendance already recorded for ${vol.full_name} (${vol.registration_number}) in this event.`,
    );
  }

  // Ensure volunteer is listed as participant (auto-register on verified walk-in QR scan)
  const participant = await tx.query<{ batch_semester_id: string | null }>(
    `INSERT INTO event_participants (event_id, volunteer_id, batch_semester_id, registration_status)
     VALUES ($1, $2, $3, 'REGISTERED')
     ON CONFLICT (event_id, volunteer_id) DO UPDATE
       SET batch_semester_id = COALESCE(event_participants.batch_semester_id, EXCLUDED.batch_semester_id),
           registration_status = 'REGISTERED'
     RETURNING batch_semester_id`,
    [params.eventId, vol.id, resolvedBatchSemesterId],
  );
  const batchSemesterId = participant.rows[0]?.batch_semester_id;
  if (!batchSemesterId) {
    throw new AppError(409, 'PARTICIPANT_SEMESTER_UNAVAILABLE', 'Unable to resolve the participant semester for this event.');
  }

  const attRes = await tx.query<{ id: string; marked_at: Date }>(
    `INSERT INTO attendance_records (
       event_id, volunteer_id, batch_semester_id, method, status, marked_by, notes, device_info
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, marked_at`,
    [
      params.eventId,
      vol.id,
      batchSemesterId,
      params.method,
      params.status,
      params.actorUserId,
      params.notes ?? null,
      params.deviceInfo ?? null,
    ],
  );

  await tx.query(
    `INSERT INTO attendance_audit_logs (
       attendance_record_id, event_id, volunteer_id, action, previous_status, new_status, reason, performed_by
     ) VALUES ($1, $2, $3, $4, NULL, $5, $6, $7)`,
    [
      attRes.rows[0].id,
      params.eventId,
      vol.id,
      params.method === 'QR' ? 'MARKED_QR' : 'MARKED_MANUAL',
      params.status,
      params.notes ?? `${params.method} attendance verified`,
      params.actorUserId,
    ],
  );

  await tx.query(
    `INSERT INTO volunteer_activities (
       volunteer_id, event_id, batch_semester_id, attendance_id, status, credits_earned
     ) VALUES ($1, $2, $3, $4, 'APPROVED', $5)`,
    [vol.id, params.eventId, batchSemesterId, attRes.rows[0].id, event.credits_weight],
  );

  const eligibility = await recalculateVolunteerEligibility(tx, vol.id, batchSemesterId);

  return {
    attendanceId: attRes.rows[0].id,
    markedAt: attRes.rows[0].marked_at,
    volunteer: vol,
    eventTitle: event.title,
    batchSemesterId,
    eligibilityStatus: eligibility.status,
  };
}

// QR Attendance Scanning endpoint (supports QR token OR university registration number fallback)
attendanceRouter.post(
  '/scan-qr',
  requirePermission(PERMISSIONS.ATTENDANCE_SCAN_QR),
  asyncHandler(async (req, res) => {
    const input = markQrAttendanceSchema.parse(req.body);
    const tokenOrReg = input.qrTokenOrRegNo.trim();

    const result = await req.db.withTransaction(async (tx) => {
      const volLookup = await tx.query<{ id: string }>(
        `SELECT id FROM volunteers
         WHERE qr_token = $1 OR UPPER(registration_number) = UPPER($1)
         LIMIT 1`,
        [tokenOrReg],
      );
      if (!volLookup.rows[0]) {
        throw new AppError(404, 'VOLUNTEER_NOT_FOUND', 'No KJU YRC volunteer matches this QR code or registration number.');
      }

      const marked = await markAttendanceCore(tx, {
        eventId: input.eventId,
        volunteerId: volLookup.rows[0].id,
        method: 'QR',
        status: 'PRESENT',
        actorUserId: req.authUser!.id,
        actorDepartmentIds: req.authUser!.departmentIds,
        actorIsSuperAdmin: isSuperAdmin(req.authUser!),
        deviceInfo: input.deviceInfo,
      });

      await recordAuditLog(tx, {
        actorUserId: req.authUser!.id,
        action: 'ATTENDANCE_QR_SCANNED',
        entityType: 'attendance_record',
        entityId: marked.attendanceId,
        metadata: { eventId: input.eventId, volunteerId: marked.volunteer.id },
        req,
      });

      return marked;
    });

    res.status(201).json({ success: true, data: result });
  }),
);

// Manual Attendance endpoint (for authorized coordinators)
attendanceRouter.post(
  '/manual',
  requirePermission(PERMISSIONS.ATTENDANCE_MANUAL_MARK),
  asyncHandler(async (req, res) => {
    const input = markManualAttendanceSchema.parse(req.body);

    const result = await req.db.withTransaction(async (tx) => {
      const marked = await markAttendanceCore(tx, {
        eventId: input.eventId,
        volunteerId: input.volunteerId,
        method: 'MANUAL',
        status: input.status,
        actorUserId: req.authUser!.id,
        actorDepartmentIds: req.authUser!.departmentIds,
        actorIsSuperAdmin: isSuperAdmin(req.authUser!),
        notes: input.notes ?? 'Manual coordinator attendance entry',
      });

      await recordAuditLog(tx, {
        actorUserId: req.authUser!.id,
        action: 'ATTENDANCE_MANUAL_MARKED',
        entityType: 'attendance_record',
        entityId: marked.attendanceId,
        metadata: { eventId: input.eventId, volunteerId: input.volunteerId, status: input.status },
        req,
      });

      return marked;
    });

    res.status(201).json({ success: true, data: result });
  }),
);

// Correct / Revoke attendance with mandatory audit reason & automatic eligibility recalculation
attendanceRouter.patch(
  '/:id',
  requirePermission(PERMISSIONS.ATTENDANCE_CORRECT_AUDIT),
  asyncHandler(async (req, res) => {
    const attendanceId = z.string().uuid().parse(req.params.id);
    const input = correctAttendanceSchema.parse(req.body);

    const updated = await req.db.withTransaction(async (tx) => {
      const existing = await tx.query<{
        id: string;
        event_id: string;
        volunteer_id: string;
        batch_semester_id: string;
        status: string;
        department_id: string;
      }>(
        `SELECT ar.id, ar.event_id, ar.volunteer_id, ar.batch_semester_id, ar.status, v.department_id
         FROM attendance_records ar
         JOIN volunteers v ON v.id = ar.volunteer_id
         WHERE ar.id = $1`,
        [attendanceId],
      );

      if (!existing.rows[0]) throw new AppError(404, 'NOT_FOUND', 'Attendance record not found.');
      const rec = existing.rows[0];
      assertDepartmentAccess(req.authUser!, rec.department_id);

      await tx.query(`UPDATE attendance_records SET status = $1 WHERE id = $2`, [
        input.status,
        attendanceId,
      ]);

      await tx.query(
        `INSERT INTO attendance_audit_logs (
           attendance_record_id, event_id, volunteer_id, action, previous_status, new_status, reason, performed_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          attendanceId,
          rec.event_id,
          rec.volunteer_id,
          input.status === 'REVOKED' ? 'REVOKED' : 'CORRECTED',
          rec.status,
          input.status,
          input.reason,
          req.authUser!.id,
        ],
      );

      const activityStatus = input.status === 'REVOKED' ? 'REVOKED' : 'APPROVED';
      await tx.query(
        `UPDATE volunteer_activities SET status = $1 WHERE attendance_id = $2`,
        [activityStatus, attendanceId],
      );

      const eligibility = await recalculateVolunteerEligibility(
        tx,
        rec.volunteer_id,
        rec.batch_semester_id,
      );

      await recordAuditLog(tx, {
        actorUserId: req.authUser!.id,
        action: 'ATTENDANCE_CORRECTED',
        entityType: 'attendance_record',
        entityId: attendanceId,
        metadata: { previousStatus: rec.status, newStatus: input.status, reason: input.reason },
        req,
      });

      return { id: attendanceId, status: input.status, eligibilityStatus: eligibility.status };
    });

    res.json({ success: true, data: updated });
  }),
);

// Query attendance records (role-scoped: volunteers see only their own, dept roles see their dept, Super Admin sees all)
attendanceRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const user = req.authUser!;
    const eventId = (req.query.eventId as string | undefined)?.trim() ?? '';
    const departmentId = (req.query.departmentId as string | undefined)?.trim() ?? '';
    const volunteerId = (req.query.volunteerId as string | undefined)?.trim() ?? '';

    const params: unknown[] = [];
    const where: string[] = [];

    if (user.role === ROLES.VOLUNTEER) {
      if (!user.volunteerId) return res.json({ success: true, data: [] });
      params.push(user.volunteerId);
      where.push(`ar.volunteer_id = $${params.length}`);
    } else if (!isSuperAdmin(user)) {
      if (user.departmentIds.length === 0) return res.json({ success: true, data: [] });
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

    if (eventId) {
      params.push(eventId);
      where.push(`ar.event_id = $${params.length}`);
    }
    if (volunteerId && user.role !== ROLES.VOLUNTEER) {
      params.push(volunteerId);
      where.push(`ar.volunteer_id = $${params.length}`);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await req.db.query(
      `SELECT ar.id, ar.event_id, ar.volunteer_id, ar.batch_semester_id, ar.method, ar.status, ar.marked_at, ar.notes,
              e.title AS event_title, e.event_date, ec.name AS category_name,
              v.full_name AS volunteer_name, v.registration_number, v.department_id,
              d.name AS department_name, ab.batch_code, s.label AS semester_label,
              marker.full_name AS marked_by_name
       FROM attendance_records ar
       JOIN events e ON e.id = ar.event_id
       JOIN event_categories ec ON ec.id = e.category_id
       JOIN volunteers v ON v.id = ar.volunteer_id
       JOIN departments d ON d.id = v.department_id
       JOIN batch_semesters bs ON bs.id = ar.batch_semester_id
       JOIN academic_batches ab ON ab.id = bs.batch_id
       JOIN semesters s ON s.id = bs.semester_id
       LEFT JOIN users marker ON marker.id = ar.marked_by
       ${whereSql}
       ORDER BY ar.marked_at DESC`,
      params,
    );

    res.json({ success: true, data: rows.rows });
  }),
);
