import { Router } from 'express';
import { z } from 'zod';
import { PERMISSIONS } from '@yrc/shared';
import {
  isSuperAdmin,
  requireAuth,
  requirePermission,
} from '../middleware/auth.js';
import { recordAuditLog } from '../utils/audit.js';
import { AppError, asyncHandler } from '../utils/errors.js';

export const settingsRouter = Router();

settingsRouter.use(requireAuth);

// Get institutional settings (Super Admin manages; others can read non-sensitive public institutional settings)
settingsRouter.get(
  '/',
  requirePermission(PERMISSIONS.SETTINGS_MANAGE),
  asyncHandler(async (req, res) => {
    const rows = await req.db.query(`SELECT * FROM system_settings ORDER BY key ASC`);
    res.json({ success: true, data: rows.rows });
  }),
);

// Update setting (never allows changing permanent institution name)
settingsRouter.patch(
  '/:key',
  requirePermission(PERMISSIONS.SETTINGS_MANAGE),
  asyncHandler(async (req, res) => {
    const key = String(req.params.key);
    if (key === 'institution_name' || key === 'institution_short_name') {
      throw new AppError(
        403,
        'INSTITUTION_LOCKED',
        'University name must permanently remain Kristu Jayanti University (KJU), Bengaluru.',
      );
    }
    if (key.toLowerCase().includes('maintenance')) {
      throw new AppError(
        403,
        'MAINTENANCE_SETTING_PROTECTED',
        'Maintenance Mode must be managed exclusively through the dedicated Super Admin Maintenance endpoints.',
      );
    }

    const { value } = z.object({ value: z.unknown() }).parse(req.body);
    const updated = await req.db.query(
      `INSERT INTO system_settings (key, value_json, updated_by, updated_at)
       VALUES ($1, $2::jsonb, $3, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_by = EXCLUDED.updated_by, updated_at = NOW()
       RETURNING *`,
      [key, JSON.stringify(value), req.authUser!.id],
    );

    await recordAuditLog(req.db, {
      actorUserId: req.authUser!.id,
      action: 'SYSTEM_SETTING_UPDATED',
      entityType: 'system_setting',
      entityId: key,
      metadata: { value },
      req,
    });

    res.json({ success: true, data: updated.rows[0] });
  }),
);

// System & Attendance Audit Logs
settingsRouter.get(
  '/audit-logs',
  requirePermission(PERMISSIONS.AUDIT_LOGS_VIEW),
  asyncHandler(async (req, res) => {
    const user = req.authUser!;
    const limit = Math.min(Number(req.query.limit ?? 100), 250);

    if (isSuperAdmin(user)) {
      const [sysLogs, attLogs] = await Promise.all([
        req.db.query(
          `SELECT al.*, u.full_name AS actor_name, u.email AS actor_email
           FROM audit_logs al
           LEFT JOIN users u ON u.id = al.actor_user_id
           ORDER BY al.created_at DESC LIMIT $1`,
          [limit],
        ),
        req.db.query(
          `SELECT aal.*, v.full_name AS volunteer_name, v.registration_number,
                  e.title AS event_title, u.full_name AS performed_by_name
           FROM attendance_audit_logs aal
           JOIN volunteers v ON v.id = aal.volunteer_id
           JOIN events e ON e.id = aal.event_id
           LEFT JOIN users u ON u.id = aal.performed_by
           ORDER BY aal.performed_at DESC LIMIT $1`,
          [limit],
        ),
      ]);
      return res.json({ success: true, data: { systemLogs: sysLogs.rows, attendanceLogs: attLogs.rows } });
    }

    // Department Admins only see attendance audit logs for their own department
    const attLogs = await req.db.query(
      `SELECT aal.*, v.full_name AS volunteer_name, v.registration_number,
              e.title AS event_title, u.full_name AS performed_by_name
       FROM attendance_audit_logs aal
       JOIN volunteers v ON v.id = aal.volunteer_id
       JOIN events e ON e.id = aal.event_id
       LEFT JOIN users u ON u.id = aal.performed_by
       WHERE v.department_id = ANY($1::uuid[])
       ORDER BY aal.performed_at DESC LIMIT $2`,
      [user.departmentIds, limit],
    );
    res.json({ success: true, data: { systemLogs: [], attendanceLogs: attLogs.rows } });
  }),
);

// Structured JSON Backup Snapshot for Super Admin
settingsRouter.get(
  '/backup-export',
  requirePermission(PERMISSIONS.SETTINGS_MANAGE),
  asyncHandler(async (req, res) => {
    const [departments, batches, batchSemesters, events, volunteers, attendance, eligibility] =
      await Promise.all([
        req.db.query(`SELECT * FROM departments ORDER BY name`),
        req.db.query(`SELECT * FROM academic_batches ORDER BY start_year`),
        req.db.query(`SELECT * FROM batch_semesters`),
        req.db.query(`SELECT * FROM events ORDER BY event_date DESC`),
        req.db.query(`SELECT id, full_name, registration_number, department_id, course, batch_id, current_semester_id, email, mobile_number, account_status, registered_at FROM volunteers`),
        req.db.query(`SELECT * FROM attendance_records`),
        req.db.query(`SELECT * FROM eligibility_records`),
      ]);

    await recordAuditLog(req.db, {
      actorUserId: req.authUser!.id,
      action: 'DATABASE_BACKUP_EXPORTED',
      entityType: 'system',
      req,
    });

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="kju-yrc-backup-${new Date().toISOString().slice(0, 10)}.json"`);
    res.send(
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          institution: 'Kristu Jayanti University (KJU), Bengaluru',
          data: {
            departments: departments.rows,
            batches: batches.rows,
            batchSemesters: batchSemesters.rows,
            events: events.rows,
            volunteers: volunteers.rows,
            attendance: attendance.rows,
            eligibility: eligibility.rows,
          },
        },
        null,
        2,
      ),
    );
  }),
);
