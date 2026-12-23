import { Router } from 'express';
import path from 'node:path';
import { z } from 'zod';
import { PERMISSIONS, ROLES, createEventSchema } from '@yrc/shared';
import {
  assertDepartmentAccess,
  isSuperAdmin,
  requireAnyPermission,
  requireAuth,
  requirePermission,
} from '../middleware/auth.js';
import { randomUUID } from 'node:crypto';
import { memoryUpload, verifyUploadedFile } from '../middleware/upload.js';
import { recordAuditLog } from '../utils/audit.js';
import { AppError, asyncHandler } from '../utils/errors.js';
import type { DbClient } from '../db/client.js';
import { StorageUnavailableError } from '../services/storage.service.js';

export const eventsRouter = Router();

type SemesterApplicability = 'ODD' | 'EVEN' | 'ALL';

async function resolveApplicableBatchSemesters(
  db: DbClient,
  applicability: SemesterApplicability,
  departmentScope: string[] | null,
) {
  const result = await db.query<{
    batch_id: string; batch_code: string; batch_name: string; batch_semester_id: string;
    semester_id: string; semester_number: number; semester_label: string;
  }>(
    `SELECT ab.id AS batch_id, ab.batch_code, ab.name AS batch_name,
            bs.id AS batch_semester_id, s.id AS semester_id,
            s.semester_number, s.label AS semester_label
     FROM academic_batches ab
     JOIN batch_semesters bs ON bs.batch_id = ab.id AND bs.is_current = TRUE
     JOIN semesters s ON s.id = bs.semester_id
     WHERE ab.status = 'ACTIVE' AND s.semester_number BETWEEN 1 AND 6
       AND ($1::text = 'ALL'
         OR ($1::text = 'ODD' AND s.semester_number IN (1, 3, 5))
         OR ($1::text = 'EVEN' AND s.semester_number IN (2, 4, 6)))
       AND ($2::uuid[] IS NULL OR EXISTS (
         SELECT 1 FROM volunteers v WHERE v.batch_id = ab.id AND v.department_id = ANY($2::uuid[])
       ))
     ORDER BY ab.start_year DESC, ab.batch_code DESC`,
    [applicability, departmentScope],
  );
  return result.rows;
}

eventsRouter.use(requireAuth);

// List event categories (dynamic, not hardcoded)
eventsRouter.get(
  '/categories',
  asyncHandler(async (req, res) => {
    const rows = await req.db.query(
      `SELECT * FROM event_categories ORDER BY is_active DESC, name ASC`,
    );
    res.json({ success: true, data: rows.rows });
  }),
);

// Add event category
eventsRouter.post(
  '/categories',
  requirePermission(PERMISSIONS.EVENTS_MANAGE_CATEGORIES),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        name: z.string().trim().min(2).max(120),
        description: z.string().trim().max(500).optional(),
      })
      .parse(req.body);

    const slug = input.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');

    const created = await req.db.query(
      `INSERT INTO event_categories (name, slug, description, is_active, created_by)
       VALUES ($1, $2, $3, TRUE, $4) RETURNING *`,
      [input.name, slug, input.description ?? null, req.authUser!.id],
    );

    await recordAuditLog(req.db, {
      actorUserId: req.authUser!.id,
      action: 'EVENT_CATEGORY_CREATED',
      entityType: 'event_category',
      entityId: created.rows[0].id,
      metadata: input,
      req,
    });

    res.status(201).json({ success: true, data: created.rows[0] });
  }),
);

// Preview the batches selected by the same rule used when event mappings are created.
eventsRouter.get(
  '/semester-applicability',
  requireAnyPermission([PERMISSIONS.EVENTS_CREATE_UNIVERSITY, PERMISSIONS.EVENTS_CREATE_DEPARTMENT]),
  asyncHandler(async (req, res) => {
    const input = z.object({
      applicability: z.enum(['ODD', 'EVEN', 'ALL']),
      departmentId: z.string().uuid().optional(),
    }).parse(req.query);
    const user = req.authUser!;
    let scope: string[] | null = null;
    if (!isSuperAdmin(user)) {
      const departmentId = input.departmentId ?? user.departmentIds[0];
      if (!departmentId) {
        throw new AppError(403, 'FORBIDDEN', 'Department administrators must create events within their assigned department.');
      }
      assertDepartmentAccess(user, departmentId);
      scope = [departmentId];
    }
    const batches = await resolveApplicableBatchSemesters(req.db, input.applicability, scope);
    res.json({ success: true, data: batches });
  }),
);

// List events with batch-semester mappings & participation stats
eventsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const user = req.authUser!;
    const statusFilter = (req.query.status as string | undefined)?.trim() ?? '';
    const categoryId = (req.query.categoryId as string | undefined)?.trim() ?? '';
    const batchId = (req.query.batchId as string | undefined)?.trim() ?? '';

    const params: unknown[] = [];
    const where: string[] = [];

    if (user.role === ROLES.VOLUNTEER) {
      where.push(`e.status IN ('PUBLISHED', 'COMPLETED')`);
      params.push(user.volunteerId);
      where.push(`(
        EXISTS (
          SELECT 1 FROM event_batch_semesters visible_mapping
          JOIN volunteers event_volunteer ON event_volunteer.id = $${params.length}
          WHERE visible_mapping.event_id = e.id
            AND (
              visible_mapping.batch_id = event_volunteer.batch_id
              OR EXISTS (
                SELECT 1 FROM academic_enrollments historical_enrollment
                WHERE historical_enrollment.volunteer_id = event_volunteer.id
                  AND historical_enrollment.batch_semester_id = visible_mapping.batch_semester_id
              )
            )
        ) OR EXISTS (
          SELECT 1 FROM event_participants registered_participant
          WHERE registered_participant.event_id = e.id
            AND registered_participant.volunteer_id = $${params.length}
        )
      )`);
    }

    if (statusFilter) {
      params.push(statusFilter);
      where.push(`e.status = $${params.length}`);
    }
    if (categoryId) {
      params.push(categoryId);
      where.push(`e.category_id = $${params.length}`);
    }
    if (batchId) {
      params.push(batchId);
      where.push(`EXISTS (SELECT 1 FROM event_batch_semesters ebs2 WHERE ebs2.event_id = e.id AND ebs2.batch_id = $${params.length})`);
    }

    // Department isolation for Dept Admin / Leader / JS
    if (!isSuperAdmin(user) && user.role !== ROLES.VOLUNTEER) {
      if (user.departmentIds.length > 0) {
        params.push(user.departmentIds);
        where.push(
          `(e.department_id IS NULL OR e.department_id = ANY($${params.length}::uuid[]) OR EXISTS (SELECT 1 FROM event_departments ed WHERE ed.event_id = e.id AND ed.department_id = ANY($${params.length}::uuid[])))`,
        );
      } else {
        where.push(`e.department_id IS NULL`);
      }
    }

    let participantDepartmentScope: string | null = null;
    if (!isSuperAdmin(user) && user.role !== ROLES.VOLUNTEER) {
      if (user.departmentIds.length > 0) {
        params.push(user.departmentIds);
        participantDepartmentScope = `ANY($${params.length}::uuid[])`;
      } else {
        participantDepartmentScope = 'EMPTY';
      }
    }

    const registeredDepartmentFilter = participantDepartmentScope === 'EMPTY'
      ? 'AND FALSE'
      : participantDepartmentScope
        ? `AND epv.department_id = ${participantDepartmentScope}`
        : '';
    const attendanceDepartmentFilter = participantDepartmentScope === 'EMPTY'
      ? 'AND FALSE'
      : participantDepartmentScope
        ? `AND arv.department_id = ${participantDepartmentScope}`
        : '';
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const eventsRes = await req.db.query(
      `SELECT e.*, ec.name AS category_name, ec.slug AS category_slug,
              d.name AS owner_department_name,
              COUNT(DISTINCT ep.id) FILTER (
                WHERE ep.registration_status = 'REGISTERED' ${registeredDepartmentFilter}
              )::int AS registered_count,
              COUNT(DISTINCT ar.id) FILTER (
                WHERE ar.status IN ('PRESENT', 'EXCUSED') ${attendanceDepartmentFilter}
              )::int AS attendance_count,
              COALESCE(
                JSON_AGG(
                  DISTINCT JSONB_BUILD_OBJECT(
                    'batchId', ab.id,
                    'batchCode', ab.batch_code,
                    'batchName', ab.name,
                    'semesterId', s.id,
                    'semesterNumber', s.semester_number,
                    'semesterLabel', s.label,
                    'batchSemesterId', ebs.batch_semester_id
                  )
                ) FILTER (WHERE ebs.id IS NOT NULL),
                '[]'::json
              ) AS batch_semester_mappings
       FROM events e
       JOIN event_categories ec ON ec.id = e.category_id
       LEFT JOIN departments d ON d.id = e.department_id
       LEFT JOIN event_participants ep ON ep.event_id = e.id
       LEFT JOIN volunteers epv ON epv.id = ep.volunteer_id
       LEFT JOIN attendance_records ar ON ar.event_id = e.id
       LEFT JOIN volunteers arv ON arv.id = ar.volunteer_id
       LEFT JOIN event_batch_semesters ebs ON ebs.event_id = e.id
       LEFT JOIN academic_batches ab ON ab.id = ebs.batch_id
       LEFT JOIN semesters s ON s.id = ebs.semester_id
       ${whereSql}
       GROUP BY e.id, ec.name, ec.slug, d.name
       ORDER BY e.event_date DESC`,
      params,
    );

    res.json({ success: true, data: eventsRes.rows });
  }),
);

// Create event with batch-relative semester mappings
eventsRouter.post(
  '/',
  requireAnyPermission([PERMISSIONS.EVENTS_CREATE_UNIVERSITY, PERMISSIONS.EVENTS_CREATE_DEPARTMENT]),
  asyncHandler(async (req, res) => {
    const input = createEventSchema.parse(req.body);
    const user = req.authUser!;

    // Only Super Admin can create university-wide events (departmentId = null)
    if (!isSuperAdmin(user)) {
      if (!input.departmentId) {
        if (user.departmentIds.length === 0) {
          throw new AppError(403, 'FORBIDDEN', 'Department administrators must create events within their assigned department.');
        }
        input.departmentId = user.departmentIds[0];
      } else {
        assertDepartmentAccess(user, input.departmentId);
      }
    }

    const eventId = await req.db.withTransaction(async (tx) => {
      const departmentIds = Array.from(new Set([
        ...(input.departmentId ? [input.departmentId] : []),
        ...input.participatingDepartmentIds,
      ]));
      if (departmentIds.length > 0) {
        const activeDepartments = await tx.query<{ id: string }>(
          `SELECT id FROM departments WHERE id = ANY($1::uuid[]) AND status = 'ACTIVE' FOR SHARE`,
          [departmentIds],
        );
        if (activeDepartments.rows.length !== departmentIds.length) {
          throw new AppError(400, 'DEPARTMENT_INACTIVE', 'Events can target active departments only.');
        }
      }
      const evRes = await tx.query<{ id: string }>(
        `INSERT INTO events (
           title, description, category_id, department_id, event_date, end_date,
           location, status, is_compulsory, max_participants, credits_weight, semester_applicability,
           semester_applicability_locked_at, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
                   CASE WHEN $8::varchar = 'PUBLISHED' THEN NOW() ELSE NULL END, $13)
         RETURNING id`,
        [
          input.title,
          input.description,
          input.categoryId,
          input.departmentId ?? null,
          input.eventDate,
          input.endDate ?? null,
          input.location,
          input.status,
          input.isCompulsory,
          input.maxParticipants ?? null,
          input.creditsWeight,
          input.semesterApplicability,
          user.id,
        ],
      );
      const id = evRes.rows[0].id;

      const deptIds = new Set(input.participatingDepartmentIds);
      if (input.departmentId) deptIds.add(input.departmentId);
      for (const dId of deptIds) {
        await tx.query(`INSERT INTO event_departments (event_id, department_id) VALUES ($1, $2)`, [id, dId]);
      }

      for (const cUserId of input.coordinatorUserIds) {
        await tx.query(
          `INSERT INTO event_coordinators (event_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [id, cUserId],
        );
      }

      const scope = isSuperAdmin(user) ? null : Array.from(deptIds);
      const mappings = await resolveApplicableBatchSemesters(tx, input.semesterApplicability, scope);
      if (mappings.length === 0) {
        throw new AppError(409, 'NO_APPLICABLE_BATCHES', 'No active batches currently match this semester applicability.');
      }
      for (const mapping of mappings) {
        await tx.query(
          `INSERT INTO event_batch_semesters (event_id, batch_id, semester_id, batch_semester_id)
           VALUES ($1, $2, $3, $4)`,
          [id, mapping.batch_id, mapping.semester_id, mapping.batch_semester_id],
        );
      }

      await recordAuditLog(tx, {
        actorUserId: user.id,
        action: 'EVENT_CREATED',
        entityType: 'event',
        entityId: id,
        metadata: { title: input.title, semesterApplicability: input.semesterApplicability, mappingsCount: mappings.length },
        req,
      });

      return id;
    });

    res.status(201).json({ success: true, data: { id: eventId } });
  }),
);

// Event details
eventsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const eventId = z.string().uuid().parse(req.params.id);
    const evRes = await req.db.query(
      `SELECT e.*, ec.name AS category_name, d.name AS owner_department_name
       FROM events e
       JOIN event_categories ec ON ec.id = e.category_id
       LEFT JOIN departments d ON d.id = e.department_id
       WHERE e.id = $1`,
      [eventId],
    );
    const event = evRes.rows[0];
    if (!event) throw new AppError(404, 'NOT_FOUND', 'Event not found.');

    const user = req.authUser!;
    if (!isSuperAdmin(user) && user.role !== ROLES.VOLUNTEER && event.department_id !== null) {
      const eventDepartments = await req.db.query<{ department_id: string }>(
        `SELECT department_id FROM event_departments WHERE event_id = $1`,
        [eventId],
      );
      const eventDepartmentIds = new Set(eventDepartments.rows.map((row) => row.department_id));
      eventDepartmentIds.add(event.department_id);
      if (!user.departmentIds.some((departmentId) => eventDepartmentIds.has(departmentId))) {
        throw new AppError(403, 'DEPARTMENT_ISOLATION_VIOLATION', 'Access denied: event belongs to another department.');
      }
    }

    const attendanceScopeParams: unknown[] = [eventId];
    let attendanceScope = '';
    if (!isSuperAdmin(user) && user.role !== ROLES.VOLUNTEER) {
      if (user.departmentIds.length > 0) {
        attendanceScopeParams.push(user.departmentIds);
        attendanceScope = `AND EXISTS (
          SELECT 1 FROM volunteers v
          WHERE v.id = ar.volunteer_id AND v.department_id = ANY($2::uuid[])
        )`;
      } else {
        attendanceScope = 'AND FALSE';
      }
    }

    const [mappings, departments, coordinators, participants, docs, attendanceSummary] = await Promise.all([
      req.db.query(
        `SELECT ebs.id, ebs.batch_id, ebs.semester_id, ebs.batch_semester_id,
                ab.batch_code, ab.name AS batch_name, s.semester_number, s.label AS semester_label
         FROM event_batch_semesters ebs
         JOIN academic_batches ab ON ab.id = ebs.batch_id
         JOIN semesters s ON s.id = ebs.semester_id
         WHERE ebs.event_id = $1
         ORDER BY ab.start_year DESC`,
        [eventId],
      ),
      req.db.query(
        `SELECT d.id, d.code, d.name FROM event_departments ed JOIN departments d ON d.id = ed.department_id WHERE ed.event_id = $1 AND d.status = 'ACTIVE'`,
        [eventId],
      ),
      req.db.query(
        `SELECT ec.id AS assignment_id, u.id, u.full_name, u.email
         FROM event_coordinators ec LEFT JOIN users u ON u.id = ec.user_id WHERE ec.event_id = $1`,
        [eventId],
      ),
      req.db.query(
        `SELECT ep.id, ep.registration_status, ep.registered_at, ep.batch_semester_id,
                v.id AS volunteer_id, v.full_name, v.registration_number,
                d.id AS department_id, d.name AS department_name,
                COALESCE(participation_batch.batch_code, ab.batch_code) AS batch_code,
                participation_semester.semester_number, participation_semester.label AS semester_label,
                ar.status AS attendance_status, ar.method AS attendance_method
         FROM event_participants ep
         JOIN volunteers v ON v.id = ep.volunteer_id
         JOIN departments d ON d.id = v.department_id
         JOIN academic_batches ab ON ab.id = v.batch_id
         LEFT JOIN batch_semesters participation_slot ON participation_slot.id = ep.batch_semester_id
         LEFT JOIN academic_batches participation_batch ON participation_batch.id = participation_slot.batch_id
         LEFT JOIN semesters participation_semester ON participation_semester.id = participation_slot.semester_id
         LEFT JOIN attendance_records ar ON ar.event_id = ep.event_id AND ar.volunteer_id = ep.volunteer_id
         WHERE ep.event_id = $1
         ORDER BY v.full_name ASC`,
        [eventId],
      ),
      req.db.query(
        `SELECT id, original_name, mime_type, size_bytes, created_at
         FROM uploaded_files WHERE entity_type = 'event_documentation' AND entity_id = $1
           AND (storage_status IS NULL OR storage_status = 'READY')
         ORDER BY created_at DESC`,
        [eventId],
      ),
      req.db.query(
        `SELECT COUNT(*) FILTER (WHERE status IN ('PRESENT', 'EXCUSED'))::int AS present_count,
                COUNT(*) FILTER (WHERE method = 'QR' AND status = 'PRESENT')::int AS qr_count,
                COUNT(*) FILTER (WHERE method = 'MANUAL' AND status IN ('PRESENT', 'EXCUSED'))::int AS manual_count
         FROM attendance_records ar WHERE ar.event_id = $1 ${attendanceScope}`,
        attendanceScopeParams,
      ),
    ]);

    const scopedParticipants =
      isSuperAdmin(user) || user.role === ROLES.VOLUNTEER
        ? user.role === ROLES.VOLUNTEER
          ? participants.rows.filter((p) => p.volunteer_id === user.volunteerId)
          : participants.rows
        : participants.rows.filter((p) => user.departmentIds.includes(p.department_id));

    res.json({
      success: true,
      data: {
        event,
        batchSemesterMappings: mappings.rows,
        participatingDepartments: departments.rows,
        coordinators: coordinators.rows,
        participants: scopedParticipants,
        documentation: docs.rows,
        stats: attendanceSummary.rows[0],
      },
    });
  }),
);

// Update event or publish/unpublish
eventsRouter.patch(
  '/:id',
  requireAnyPermission([PERMISSIONS.EVENTS_CREATE_UNIVERSITY, PERMISSIONS.EVENTS_CREATE_DEPARTMENT]),
  asyncHandler(async (req, res) => {
    const eventId = z.string().uuid().parse(req.params.id);
    const existing = await req.db.query<{ department_id: string | null }>(
      `SELECT department_id FROM events WHERE id = $1`,
      [eventId],
    );
    if (!existing.rows[0]) throw new AppError(404, 'NOT_FOUND', 'Event not found.');
    if (!isSuperAdmin(req.authUser!)) {
      if (!existing.rows[0].department_id) {
        throw new AppError(403, 'FORBIDDEN', 'Only Super Admin can edit university-wide events.');
      }
      assertDepartmentAccess(req.authUser!, existing.rows[0].department_id);
    }

    const input = z
      .object({
        title: z.string().trim().min(3).max(200).optional(),
        description: z.string().trim().min(10).max(4000).optional(),
        location: z.string().trim().min(2).max(200).optional(),
        eventDate: z.string().optional(),
        status: z.enum(['DRAFT', 'PUBLISHED', 'COMPLETED', 'CANCELLED']).optional(),
        isCompulsory: z.boolean().optional(),
      })
      .parse(req.body);

    const updates: string[] = [];
    const params: unknown[] = [];
    if (input.title) {
      params.push(input.title);
      updates.push(`title = $${params.length}`);
    }
    if (input.description) {
      params.push(input.description);
      updates.push(`description = $${params.length}`);
    }
    if (input.location) {
      params.push(input.location);
      updates.push(`location = $${params.length}`);
    }
    if (input.eventDate) {
      params.push(input.eventDate);
      updates.push(`event_date = $${params.length}`);
    }
    if (input.status) {
      params.push(input.status);
      updates.push(`status = $${params.length}`);
      if (input.status === 'PUBLISHED') updates.push(`semester_applicability_locked_at = COALESCE(semester_applicability_locked_at, NOW())`);
    }
    if (input.isCompulsory !== undefined) {
      params.push(input.isCompulsory);
      updates.push(`is_compulsory = $${params.length}`);
    }
    if (updates.length === 0) throw new AppError(400, 'NO_CHANGES', 'No fields supplied.');

    params.push(eventId);
    const updatedEvent = await req.db.withTransaction(async (tx) => {
      const lockedEvent = await tx.query<{
        department_id: string | null;
        status: string;
        semester_applicability: string;
        semester_applicability_locked_at: Date | null;
      }>(
        `SELECT department_id, status, semester_applicability, semester_applicability_locked_at
         FROM events WHERE id = $1 FOR UPDATE`,
        [eventId],
      );
      if (!lockedEvent.rows[0]) throw new AppError(404, 'NOT_FOUND', 'Event not found.');
      if (!isSuperAdmin(req.authUser!)) {
        if (!lockedEvent.rows[0].department_id) {
          throw new AppError(403, 'FORBIDDEN', 'Only Super Admin can edit university-wide events.');
        }
        assertDepartmentAccess(req.authUser!, lockedEvent.rows[0].department_id);
      }
      const updated = await tx.query(
        `UPDATE events SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${params.length} RETURNING *`,
        params,
      );
      if (input.status === 'PUBLISHED' && lockedEvent.rows[0].status === 'DRAFT' && !lockedEvent.rows[0].semester_applicability_locked_at && lockedEvent.rows[0].semester_applicability !== 'CUSTOM') {
        const participation = await tx.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM event_participants WHERE event_id = $1`,
          [eventId],
        );
        const attendance = await tx.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM attendance_records WHERE event_id = $1`,
          [eventId],
        );
        if (Number(participation.rows[0].count) === 0 && Number(attendance.rows[0].count) === 0) {
          const eventDepartments = await tx.query<{ department_id: string }>(
            `SELECT department_id FROM event_departments WHERE event_id = $1
             UNION
             SELECT department_id FROM events WHERE id = $1 AND department_id IS NOT NULL`,
            [eventId],
          );
          const scope = isSuperAdmin(req.authUser!)
            ? null
            : eventDepartments.rows.map((row) => row.department_id);
          const mappings = await resolveApplicableBatchSemesters(tx, lockedEvent.rows[0].semester_applicability as SemesterApplicability, scope);
          if (mappings.length === 0) throw new AppError(409, 'NO_APPLICABLE_BATCHES', 'No active batches currently match this semester applicability.');
          await tx.query(`DELETE FROM event_batch_semesters WHERE event_id = $1`, [eventId]);
          for (const mapping of mappings) {
            await tx.query(
              `INSERT INTO event_batch_semesters (event_id, batch_id, semester_id, batch_semester_id)
               VALUES ($1, $2, $3, $4)`,
              [eventId, mapping.batch_id, mapping.semester_id, mapping.batch_semester_id],
            );
          }
        }
      }
      return updated.rows[0];
    });

    await recordAuditLog(req.db, {
      actorUserId: req.authUser!.id,
      action: 'EVENT_UPDATED',
      entityType: 'event',
      entityId: eventId,
      metadata: input,
      req,
    });

    res.json({ success: true, data: updatedEvent });
  }),
);

// Volunteer self-registration for an eligible published event
eventsRouter.post(
  '/:id/register',
  requirePermission(PERMISSIONS.EVENTS_REGISTER_SELF),
  asyncHandler(async (req, res) => {
    const eventId = z.string().uuid().parse(req.params.id);
    const volunteerId = req.authUser!.volunteerId;
    if (!volunteerId) throw new AppError(403, 'FORBIDDEN', 'Only registered volunteers can join events.');

    await req.db.withTransaction(async (tx) => {
      const volRes = await tx.query<{ department_id: string; batch_id: string; account_status: string }>(
        `SELECT department_id, batch_id, account_status FROM volunteers WHERE id = $1 FOR UPDATE`,
        [volunteerId],
      );
      const vol = volRes.rows[0];
      if (!vol || vol.account_status !== 'ACTIVE') {
        throw new AppError(403, 'ACCOUNT_INACTIVE', 'Volunteer account must be active.');
      }

      const evRes = await tx.query<{ status: string; max_participants: number | null; semester_applicability: string }>(
        `SELECT status, max_participants, semester_applicability FROM events WHERE id = $1`,
        [eventId],
      );
      if (!evRes.rows[0] || evRes.rows[0].status !== 'PUBLISHED') {
        throw new AppError(400, 'EVENT_NOT_OPEN', 'Event is not open for registration.');
      }

      const existingParticipant = await tx.query<{ batch_semester_id: string | null }>(
        `SELECT batch_semester_id FROM event_participants WHERE event_id = $1 AND volunteer_id = $2`,
        [eventId, volunteerId],
      );
      let batchSemesterId = existingParticipant.rows[0]?.batch_semester_id ?? null;
      if (!batchSemesterId) {
        const isCustomApplicability = evRes.rows[0].semester_applicability === 'CUSTOM';
        const mappingCheck = isCustomApplicability
          ? await tx.query<{ batch_semester_id: string; semester_id: string }>(
              `SELECT batch_semester_id, semester_id
               FROM event_batch_semesters WHERE event_id = $1 AND batch_id = $2`,
              [eventId, vol.batch_id],
            )
          : await tx.query<{ batch_semester_id: string; semester_id: string }>(
              `SELECT bs.id AS batch_semester_id, bs.semester_id
               FROM academic_batches ab
               JOIN batch_semesters bs ON bs.batch_id = ab.id AND bs.is_current = TRUE
               JOIN semesters s ON s.id = bs.semester_id
               WHERE ab.id = $1 AND ab.status = 'ACTIVE'
                 AND (($2::text = 'ALL' AND s.semester_number BETWEEN 1 AND 6)
                   OR ($2::text = 'ODD' AND s.semester_number IN (1, 3, 5))
                   OR ($2::text = 'EVEN' AND s.semester_number IN (2, 4, 6)))`,
              [vol.batch_id, evRes.rows[0].semester_applicability],
            );
        if (!mappingCheck.rows[0]) {
          throw new AppError(403, 'BATCH_INELIGIBLE', 'Your academic batch is not mapped for this event.');
        }
        batchSemesterId = mappingCheck.rows[0].batch_semester_id;
        if (!isCustomApplicability) {
          await tx.query(
            `INSERT INTO event_batch_semesters (event_id, batch_id, semester_id, batch_semester_id)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (event_id, batch_id) DO UPDATE
               SET semester_id = EXCLUDED.semester_id,
                   batch_semester_id = EXCLUDED.batch_semester_id`,
            [eventId, vol.batch_id, mappingCheck.rows[0].semester_id, batchSemesterId],
          );
        }
      }

      const deptRestriction = await tx.query(
        `SELECT department_id FROM event_departments WHERE event_id = $1`,
        [eventId],
      );
      if (
        deptRestriction.rows.length > 0 &&
        !deptRestriction.rows.some((d) => d.department_id === vol.department_id)
      ) {
        throw new AppError(403, 'DEPARTMENT_INELIGIBLE', 'This event is restricted to specific departments.');
      }

      if (evRes.rows[0].max_participants) {
        const cnt = await tx.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM event_participants WHERE event_id = $1 AND registration_status = 'REGISTERED'`,
          [eventId],
        );
        if (Number(cnt.rows[0].count) >= evRes.rows[0].max_participants) {
          throw new AppError(400, 'EVENT_FULL', 'Maximum participant capacity reached.');
        }
      }

      await tx.query(
        `INSERT INTO event_participants (event_id, volunteer_id, batch_semester_id, registration_status)
         VALUES ($1, $2, $3, 'REGISTERED')
         ON CONFLICT (event_id, volunteer_id) DO UPDATE
           SET registration_status = 'REGISTERED',
               batch_semester_id = COALESCE(event_participants.batch_semester_id, EXCLUDED.batch_semester_id)`,
        [eventId, volunteerId, batchSemesterId],
      );
    });

    res.status(201).json({ success: true, message: 'Successfully registered for event.' });
  }),
);

// Upload event documentation
eventsRouter.post(
  '/:id/documentation',
  requireAnyPermission([
    PERMISSIONS.EVENTS_CREATE_UNIVERSITY,
    PERMISSIONS.EVENTS_CREATE_DEPARTMENT,
    PERMISSIONS.EVENTS_COORDINATE,
  ]),
  memoryUpload.single('file'),
  asyncHandler(async (req, res) => {
    const eventId = z.string().uuid().parse(req.params.id);
    if (!req.file) throw new AppError(400, 'FILE_REQUIRED', 'Please attach a PDF or image file.');

    const eventResult = await req.db.query<{ department_id: string | null }>(
      'SELECT department_id FROM events WHERE id = $1', [eventId],
    );
    const event = eventResult.rows[0];
    if (!event) throw new AppError(404, 'NOT_FOUND', 'Event not found.');
    if (!isSuperAdmin(req.authUser!) && event.department_id !== null) {
      const departments = await req.db.query<{ department_id: string }>(
        'SELECT department_id FROM event_departments WHERE event_id = $1', [eventId],
      );
      const allowed = new Set(departments.rows.map((row) => row.department_id));
      allowed.add(event.department_id);
      if (!req.authUser!.departmentIds.some((departmentId) => allowed.has(departmentId))) {
        throw new AppError(403, 'DEPARTMENT_ISOLATION_VIOLATION', 'Access denied: event belongs to another department.');
      }
    }

    const sha256 = verifyUploadedFile(req.file);
    const key = `events/${randomUUID()}`;
    const storedName = `${randomUUID()}${path.extname(req.file.originalname).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12) || '.bin'}`;
    try {
      await req.storageService.assertAvailable();
    } catch (error) {
      if (error instanceof StorageUnavailableError) {
        throw new AppError(503, 'FILE_STORAGE_UNAVAILABLE', 'File storage is not configured or is not private. Contact the system administrator.');
      }
      throw new AppError(503, 'FILE_STORAGE_UNAVAILABLE', 'File storage is unavailable. Contact the system administrator.');
    }
    const fileRow = await req.db.withTransaction(async (tx) => {
      const owner = await tx.query<{ status: string }>(
        'SELECT status FROM users WHERE id = $1 FOR UPDATE', [req.authUser!.id],
      );
      if (!owner.rows[0] || owner.rows[0].status !== 'ACTIVE') {
        throw new AppError(409, 'UPLOAD_ACCOUNT_INVALIDATED', 'Your account became unavailable before the upload could be recorded.');
      }
      const pendingDeletion = await tx.query<{ exists: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM account_deletion_jobs WHERE target_user_id = $1 AND status = 'CLEANUP_PENDING') AS exists`,
        [req.authUser!.id],
      );
      if (pendingDeletion.rows[0]?.exists) {
        throw new AppError(409, 'UPLOAD_ACCOUNT_INVALIDATED', 'Uploads are blocked while account deletion is pending.');
      }
      return tx.query(
        `INSERT INTO uploaded_files (
           original_name, stored_name, mime_type, size_bytes, storage_path, entity_type, entity_id, uploaded_by,
           storage_provider, storage_key, sha256, storage_status
         ) VALUES ($1, $2, $3, $4, $5, 'event_documentation', $6, $7, $8, $9, $10, 'PENDING')
         RETURNING id, original_name, mime_type, size_bytes, created_at`,
        [
          req.file!.originalname, storedName, req.file!.mimetype, req.file!.size,
          `object://${req.storageService.provider}/${key}`, eventId, req.authUser!.id,
          req.storageService.provider, key, sha256,
        ],
      );
    });

    try {
      await req.db.withTransaction(async (tx) => {
        // This lock serializes the metadata row with deletion's manifest claim.
        // Deletion also locks and invalidates the owner before it claims files,
        // so it cannot remove bytes while this write transaction is active.
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [fileRow.rows[0].id]);
        const owner = await tx.query<{ status: string }>(
          'SELECT status FROM users WHERE id = $1 FOR SHARE', [req.authUser!.id],
        );
        const pendingDeletion = await tx.query<{ exists: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM account_deletion_jobs WHERE target_user_id = $1 AND status = 'CLEANUP_PENDING') AS exists`,
          [req.authUser!.id],
        );
        if (!owner.rows[0] || owner.rows[0].status !== 'ACTIVE' || pendingDeletion.rows[0]?.exists) {
          throw new AppError(409, 'UPLOAD_ACCOUNT_INVALIDATED', 'Account deletion began before the file could be stored.');
        }
        await req.storageService.put(key, req.file!.buffer, req.file!.mimetype, sha256);
        const storedBytes = await req.storageService.get(key);
        if (storedBytes.length !== req.file!.size || verifyUploadedFile({ ...req.file!, buffer: storedBytes } as Express.Multer.File) !== sha256) {
          throw new AppError(503, 'FILE_STORAGE_VERIFICATION_FAILED', 'Stored upload did not pass integrity verification.');
        }
        await tx.query('UPDATE uploaded_files SET storage_status = \'READY\' WHERE id = $1', [fileRow.rows[0].id]);
      });
    } catch (error) {
      await req.db.query('UPDATE uploaded_files SET storage_status = \'FAILED\' WHERE id = $1', [fileRow.rows[0].id]).catch(() => undefined);
      if (error instanceof AppError && error.code === 'UPLOAD_ACCOUNT_INVALIDATED') throw error;
      if (error instanceof StorageUnavailableError) {
        throw new AppError(503, 'FILE_STORAGE_UNAVAILABLE', 'File storage is not configured. Contact the system administrator.');
      }
      if (!(error instanceof AppError)) {
        throw new AppError(503, 'FILE_STORAGE_WRITE_FAILED', 'The file could not be stored and verified.');
      }
      throw error;
    }

    res.status(201).json({ success: true, data: { ...fileRow.rows[0], storage_status: 'READY' } });
  }),
);
