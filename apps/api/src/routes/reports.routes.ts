import { Router } from 'express';
import { PERMISSIONS } from '@yrc/shared';
import {
  assertDepartmentAccess,
  isSuperAdmin,
  requireAnyPermission,
  requireAuth,
} from '../middleware/auth.js';
import { AppError, asyncHandler } from '../utils/errors.js';

export const reportsRouter = Router();

reportsRouter.use(
  requireAuth,
  requireAnyPermission([PERMISSIONS.REPORTS_EXPORT_UNIVERSITY, PERMISSIONS.REPORTS_EXPORT_DEPARTMENT]),
);

const REPORT_TYPES = new Set([
  'volunteer-directory',
  'department-counts',
  'event-participation',
  'attendance',
  'semester-eligibility',
  'batch-performance',
  'department-performance',
]);

function escapeCsv(val: unknown): string {
  const s = val === null || val === undefined ? '' : String(val);
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

reportsRouter.get(
  '/:type',
  asyncHandler(async (req, res) => {
    const type = String(req.params.type);
    if (!REPORT_TYPES.has(type)) {
      throw new AppError(400, 'INVALID_REPORT_TYPE', `Unsupported report type: ${type}`);
    }

    const user = req.authUser!;
    const superAdmin = isSuperAdmin(user);
    const format = (req.query.format as string | undefined)?.toLowerCase() ?? 'json';
    const requestedDeptId = (req.query.departmentId as string | undefined)?.trim() ?? '';

    if (requestedDeptId) {
      assertDepartmentAccess(user, requestedDeptId);
    }

    // Determine department filter array
    const deptFilterIds = superAdmin
      ? requestedDeptId
        ? [requestedDeptId]
        : null
      : requestedDeptId
        ? [requestedDeptId]
        : user.departmentIds;

    if (!superAdmin && (!deptFilterIds || deptFilterIds.length === 0)) {
      return res.json({ success: true, data: { title: type, columns: [], rows: [] } });
    }

    let columns: string[] = [];
    let rows: Record<string, unknown>[] = [];
    let title = '';

    if (type === 'volunteer-directory') {
      title = 'Kristu Jayanti University (KJU) — YRC Volunteer Directory';
      columns = ['Registration No', 'Full Name', 'Department', 'Course', 'Batch', 'Semester', 'Email', 'Mobile', 'Status'];
      const q = await req.db.query(
        `SELECT v.registration_number AS "Registration No", v.full_name AS "Full Name",
                d.name AS "Department", v.course AS "Course", ab.batch_code AS "Batch",
                s.label AS "Semester", v.email AS "Email", v.mobile_number AS "Mobile",
                v.account_status AS "Status"
         FROM volunteers v
         JOIN departments d ON d.id = v.department_id
         JOIN academic_batches ab ON ab.id = v.batch_id
         JOIN semesters s ON s.id = v.current_semester_id
         ${deptFilterIds ? 'WHERE v.department_id = ANY($1::uuid[])' : ''}
         ORDER BY d.name, v.full_name`,
        deptFilterIds ? [deptFilterIds] : [],
      );
      rows = q.rows;
    } else if (type === 'department-counts') {
      title = 'Kristu Jayanti University (KJU) — Department-wise Volunteer Count';
      columns = ['Code', 'Department', 'Active Volunteers', 'Inactive/Suspended', 'Total Volunteers'];
      const q = await req.db.query(
        `SELECT d.code AS "Code", d.name AS "Department",
                COUNT(v.id) FILTER (WHERE v.account_status = 'ACTIVE')::int AS "Active Volunteers",
                COUNT(v.id) FILTER (WHERE v.account_status <> 'ACTIVE')::int AS "Inactive/Suspended",
                COUNT(v.id)::int AS "Total Volunteers"
         FROM departments d
         LEFT JOIN volunteers v ON v.department_id = d.id
         WHERE d.status = 'ACTIVE' ${deptFilterIds ? 'AND d.id = ANY($1::uuid[])' : ''}
         GROUP BY d.id ORDER BY d.name`,
        deptFilterIds ? [deptFilterIds] : [],
      );
      rows = q.rows;
    } else if (type === 'event-participation') {
      title = 'Kristu Jayanti University (KJU) — Event Participation Report';
      columns = ['Event Title', 'Category', 'Event Date', 'Location', 'Status', 'Registered', 'Present'];
      const q = await req.db.query(
        `SELECT e.title AS "Event Title", ec.name AS "Category",
                TO_CHAR(e.event_date, 'YYYY-MM-DD') AS "Event Date",
                e.location AS "Location", e.status AS "Status",
                COUNT(DISTINCT ep.id) FILTER (
                  WHERE ep.registration_status = 'REGISTERED'
                    AND ($1::uuid[] IS NULL OR epv.department_id = ANY($1::uuid[]))
                )::int AS "Registered",
                COUNT(DISTINCT ar.id) FILTER (
                  WHERE ar.status IN ('PRESENT', 'EXCUSED')
                    AND ($1::uuid[] IS NULL OR arv.department_id = ANY($1::uuid[]))
                )::int AS "Present"
         FROM events e
         JOIN event_categories ec ON ec.id = e.category_id
         LEFT JOIN event_participants ep ON ep.event_id = e.id
         LEFT JOIN volunteers epv ON epv.id = ep.volunteer_id
         LEFT JOIN attendance_records ar ON ar.event_id = e.id
         LEFT JOIN volunteers arv ON arv.id = ar.volunteer_id
         WHERE ($1::uuid[] IS NULL
           OR e.department_id = ANY($1::uuid[])
           OR e.department_id IS NULL
           OR EXISTS (
             SELECT 1 FROM event_departments ed
             WHERE ed.event_id = e.id AND ed.department_id = ANY($1::uuid[])
           ))
         GROUP BY e.id, ec.name ORDER BY e.event_date DESC`,
        [deptFilterIds],
      );
      rows = q.rows;
    } else if (type === 'attendance') {
      title = 'Kristu Jayanti University (KJU) — Attendance Report';
      columns = ['Registration No', 'Volunteer', 'Department', 'Batch', 'Credited Semester', 'Event', 'Method', 'Status', 'Marked At'];
      const q = await req.db.query(
        `SELECT v.registration_number AS "Registration No", v.full_name AS "Volunteer",
                d.name AS "Department", ab.batch_code AS "Batch", s.label AS "Credited Semester",
                e.title AS "Event", ar.method AS "Method", ar.status AS "Status",
                TO_CHAR(ar.marked_at, 'YYYY-MM-DD HH24:MI') AS "Marked At"
         FROM attendance_records ar
         JOIN volunteers v ON v.id = ar.volunteer_id
         JOIN departments d ON d.id = v.department_id
         JOIN events e ON e.id = ar.event_id
         JOIN batch_semesters bs ON bs.id = ar.batch_semester_id
         JOIN academic_batches ab ON ab.id = bs.batch_id
         JOIN semesters s ON s.id = bs.semester_id
         ${deptFilterIds ? 'WHERE v.department_id = ANY($1::uuid[])' : ''}
         ORDER BY ar.marked_at DESC`,
        deptFilterIds ? [deptFilterIds] : [],
      );
      rows = q.rows;
    } else if (type === 'semester-eligibility') {
      title = 'Kristu Jayanti University (KJU) — Semester Credit Eligibility Report';
      columns = ['Registration No', 'Volunteer', 'Department', 'Batch', 'Semester', 'Activities', 'Required', 'Status'];
      const q = await req.db.query(
        `SELECT v.registration_number AS "Registration No", v.full_name AS "Volunteer",
                d.name AS "Department", ab.batch_code AS "Batch", s.label AS "Semester",
                er.activities_completed AS "Activities", er.activities_required AS "Required",
                er.status AS "Status"
         FROM eligibility_records er
         JOIN volunteers v ON v.id = er.volunteer_id
         JOIN departments d ON d.id = v.department_id
         JOIN batch_semesters bs ON bs.id = er.batch_semester_id
         JOIN academic_batches ab ON ab.id = bs.batch_id
         JOIN semesters s ON s.id = bs.semester_id
         WHERE er.is_snapshot = FALSE
         ${deptFilterIds ? 'AND v.department_id = ANY($1::uuid[])' : ''}
         ORDER BY d.name, v.full_name`,
        deptFilterIds ? [deptFilterIds] : [],
      );
      rows = q.rows;
    } else if (type === 'batch-performance') {
      title = 'Kristu Jayanti University (KJU) — Batch-wise Performance Report';
      columns = ['Batch Code', 'Batch Name', 'Active Volunteers', 'Total Attendances', 'Eligible Volunteers'];
      const q = await req.db.query(
        `SELECT ab.batch_code AS "Batch Code", ab.name AS "Batch Name",
                COUNT(DISTINCT v.id) FILTER (WHERE v.account_status = 'ACTIVE')::int AS "Active Volunteers",
                COUNT(DISTINCT ar.id) FILTER (WHERE ar.status IN ('PRESENT', 'EXCUSED'))::int AS "Total Attendances",
                COUNT(DISTINCT er.id) FILTER (WHERE er.is_snapshot = FALSE AND er.status = 'ELIGIBLE')::int AS "Eligible Volunteers"
         FROM academic_batches ab
         LEFT JOIN volunteers v ON v.batch_id = ab.id ${deptFilterIds ? 'AND v.department_id = ANY($1::uuid[])' : ''}
         LEFT JOIN attendance_records ar ON ar.volunteer_id = v.id
         LEFT JOIN eligibility_records er ON er.volunteer_id = v.id AND er.is_snapshot = FALSE
         GROUP BY ab.id ORDER BY ab.start_year DESC`,
        deptFilterIds ? [deptFilterIds] : [],
      );
      rows = q.rows;
    } else if (type === 'department-performance') {
      title = 'Kristu Jayanti University (KJU) — Department-wise Performance Report';
      columns = ['Code', 'Department', 'Active Volunteers', 'Total Attendances', 'Eligible', 'Not Eligible', 'Eligibility Rate %'];
      const q = await req.db.query(
        `SELECT d.code AS "Code", d.name AS "Department",
                COUNT(DISTINCT v.id) FILTER (WHERE v.account_status = 'ACTIVE')::int AS "Active Volunteers",
                COUNT(DISTINCT ar.id) FILTER (WHERE ar.status IN ('PRESENT', 'EXCUSED'))::int AS "Total Attendances",
                COUNT(DISTINCT er.id) FILTER (WHERE er.is_snapshot = FALSE AND er.status = 'ELIGIBLE')::int AS "Eligible",
                COUNT(DISTINCT er.id) FILTER (WHERE er.is_snapshot = FALSE AND er.status = 'NOT_ELIGIBLE')::int AS "Not Eligible",
                COALESCE(
                  ROUND(
                    100.0 * COUNT(DISTINCT er.id) FILTER (WHERE er.is_snapshot = FALSE AND er.status = 'ELIGIBLE') /
                    NULLIF(COUNT(DISTINCT er.id) FILTER (WHERE er.is_snapshot = FALSE), 0),
                    1
                  ),
                  0
                ) AS "Eligibility Rate %"
         FROM departments d
         LEFT JOIN volunteers v ON v.department_id = d.id
         LEFT JOIN attendance_records ar ON ar.volunteer_id = v.id
         LEFT JOIN eligibility_records er ON er.volunteer_id = v.id AND er.is_snapshot = FALSE
         WHERE d.status = 'ACTIVE' ${deptFilterIds ? 'AND d.id = ANY($1::uuid[])' : ''}
         GROUP BY d.id ORDER BY "Eligibility Rate %" DESC, d.name ASC`,
        deptFilterIds ? [deptFilterIds] : [],
      );
      rows = q.rows;
    }

    if (format === 'csv') {
      const header = columns.map(escapeCsv).join(',');
      const lines = rows.map((row) => columns.map((col) => escapeCsv(row[col])).join(','));
      const csv = [header, ...lines].join('\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="kju-yrc-${type}.csv"`);
      return res.send(csv);
    }

    res.json({ success: true, data: { title, type, columns, rows } });
  }),
);
