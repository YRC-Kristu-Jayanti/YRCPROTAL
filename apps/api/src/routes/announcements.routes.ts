import { Router } from 'express';
import { z } from 'zod';
import { PERMISSIONS, ROLES, createAnnouncementSchema } from '@yrc/shared';
import {
  assertDepartmentAccess,
  isSuperAdmin,
  requireAnyPermission,
  requireAuth,
} from '../middleware/auth.js';
import { recordAuditLog } from '../utils/audit.js';
import { AppError, asyncHandler } from '../utils/errors.js';

export const announcementsRouter = Router();

announcementsRouter.use(requireAuth);

// List active & visible announcements for the current user (with read/unread status)
announcementsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const user = req.authUser!;
    const includeExpired = req.query.includeAll === 'true' && user.role !== ROLES.VOLUNTEER;

    let volunteerBatchId: string | null = null;
    if (user.volunteerId) {
      const vRes = await req.db.query<{ batch_id: string }>(
        `SELECT batch_id FROM volunteers WHERE id = $1`,
        [user.volunteerId],
      );
      volunteerBatchId = vRes.rows[0]?.batch_id ?? null;
    }

    const rows = await req.db.query(
      `SELECT a.*, u.full_name AS author_name, r.name AS author_role,
              (ar.user_id IS NOT NULL) AS is_read,
              COALESCE(
                JSON_AGG(
                  DISTINCT JSONB_BUILD_OBJECT(
                    'departmentId', at.department_id,
                    'batchId', at.batch_id,
                    'eventId', at.event_id
                  )
                ) FILTER (WHERE at.id IS NOT NULL AND (at.department_id IS NULL OR target_department.status = 'ACTIVE')),
                '[]'::json
              ) AS targets
       FROM announcements a
       LEFT JOIN users u ON u.id = a.created_by
       LEFT JOIN roles r ON r.id = u.role_id
       LEFT JOIN announcement_targets at ON at.announcement_id = a.id
       LEFT JOIN departments target_department ON target_department.id = at.department_id
       LEFT JOIN announcement_reads ar ON ar.announcement_id = a.id AND ar.user_id = $1
       WHERE ($2::boolean OR (a.is_published = TRUE AND a.scheduled_at <= NOW() AND (a.expires_at IS NULL OR a.expires_at > NOW())))
       GROUP BY a.id, u.full_name, r.name, ar.user_id
       ORDER BY a.scheduled_at DESC, a.created_at DESC`,
      [user.id, includeExpired],
    );

    const visible = rows.rows.filter((a) => {
      if (isSuperAdmin(user)) return true;
      if (a.scope === 'UNIVERSITY') return true;
      const targets = (a.targets as Array<{ departmentId: string | null; batchId: string | null }>) || [];
      if (a.scope === 'DEPARTMENT') {
        return targets.some((t) => t.departmentId && user.departmentIds.includes(t.departmentId));
      }
      if (a.scope === 'BATCH') {
        if (!volunteerBatchId) return true; // coordinators can see batch announcements
        return targets.some((t) => t.batchId === volunteerBatchId);
      }
      return true;
    });

    res.json({ success: true, data: visible });
  }),
);

// Create announcement
announcementsRouter.post(
  '/',
  requireAnyPermission([
    PERMISSIONS.ANNOUNCEMENTS_PUBLISH_UNIVERSITY,
    PERMISSIONS.ANNOUNCEMENTS_PUBLISH_DEPARTMENT,
  ]),
  asyncHandler(async (req, res) => {
    const input = createAnnouncementSchema.parse(req.body);
    const user = req.authUser!;

    if (input.scope === 'UNIVERSITY' && !isSuperAdmin(user)) {
      throw new AppError(403, 'FORBIDDEN', 'Only Super Admin can publish university-wide announcements.');
    }

    if (input.scope === 'DEPARTMENT') {
      if (input.departmentIds.length === 0) {
        if (user.departmentIds.length === 0) {
          throw new AppError(400, 'TARGET_REQUIRED', 'Specify target department.');
        }
        input.departmentIds = [user.departmentIds[0]];
      }
      for (const dId of input.departmentIds) {
        assertDepartmentAccess(user, dId);
      }
      const activeDepartments = await req.db.query<{ id: string }>(
        `SELECT id FROM departments WHERE id = ANY($1::uuid[]) AND status = 'ACTIVE'`,
        [input.departmentIds],
      );
      if (activeDepartments.rows.length !== new Set(input.departmentIds).size) {
        throw new AppError(400, 'DEPARTMENT_INACTIVE', 'Announcements can target active departments only.');
      }
    }

    const annId = await req.db.withTransaction(async (tx) => {
      const aRes = await tx.query<{ id: string }>(
        `INSERT INTO announcements (title, content, scope, scheduled_at, expires_at, is_published, created_by)
         VALUES ($1, $2, $3, COALESCE($4::timestamptz, NOW()), $5::timestamptz, $6, $7)
         RETURNING id`,
        [
          input.title,
          input.content,
          input.scope,
          input.scheduledAt ?? null,
          input.expiresAt ?? null,
          input.isPublished,
          user.id,
        ],
      );
      const id = aRes.rows[0].id;

      for (const dId of input.departmentIds) {
        await tx.query(
          `INSERT INTO announcement_targets (announcement_id, department_id) VALUES ($1, $2)`,
          [id, dId],
        );
      }
      for (const bId of input.batchIds) {
        await tx.query(
          `INSERT INTO announcement_targets (announcement_id, batch_id) VALUES ($1, $2)`,
          [id, bId],
        );
      }
      for (const eId of input.eventIds) {
        await tx.query(
          `INSERT INTO announcement_targets (announcement_id, event_id) VALUES ($1, $2)`,
          [id, eId],
        );
      }

      await recordAuditLog(tx, {
        actorUserId: user.id,
        action: 'ANNOUNCEMENT_CREATED',
        entityType: 'announcement',
        entityId: id,
        metadata: { scope: input.scope, title: input.title },
        req,
      });

      return id;
    });

    res.status(201).json({ success: true, data: { id: annId } });
  }),
);

// Mark announcement read
announcementsRouter.post(
  '/:id/read',
  asyncHandler(async (req, res) => {
    const annId = z.string().uuid().parse(req.params.id);
    await req.db.query(
      `INSERT INTO announcement_reads (announcement_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [annId, req.authUser!.id],
    );
    res.json({ success: true });
  }),
);

// Delete / unpublish announcement
announcementsRouter.delete(
  '/:id',
  requireAnyPermission([
    PERMISSIONS.ANNOUNCEMENTS_PUBLISH_UNIVERSITY,
    PERMISSIONS.ANNOUNCEMENTS_PUBLISH_DEPARTMENT,
  ]),
  asyncHandler(async (req, res) => {
    const annId = z.string().uuid().parse(req.params.id);
    const existing = await req.db.query<{ created_by: string; scope: string }>(
      `SELECT created_by, scope FROM announcements WHERE id = $1`,
      [annId],
    );
    if (!existing.rows[0]) throw new AppError(404, 'NOT_FOUND', 'Announcement not found.');
    if (!isSuperAdmin(req.authUser!) && existing.rows[0].created_by !== req.authUser!.id) {
      throw new AppError(403, 'FORBIDDEN', 'You can only remove announcements you created.');
    }

    await req.db.query(`DELETE FROM announcements WHERE id = $1`, [annId]);
    res.json({ success: true, message: 'Announcement deleted.' });
  }),
);
