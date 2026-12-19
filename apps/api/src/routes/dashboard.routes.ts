import { Router } from 'express';
import { ROLES } from '@yrc/shared';
import { requireAuth } from '../middleware/auth.js';
import { recalculateVolunteerEligibility } from '../services/eligibility.service.js';
import { asyncHandler } from '../utils/errors.js';

export const dashboardRouter = Router();

dashboardRouter.use(requireAuth);

dashboardRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const user = req.authUser!;

    // 1. VOLUNTEER DASHBOARD
    if (user.role === ROLES.VOLUNTEER && user.volunteerId) {
      const volRes = await req.db.query<{
        id: string;
        full_name: string;
        registration_number: string;
        course: string;
        qr_token: string;
        department_id: string;
        department_name: string;
        batch_id: string;
        batch_code: string;
        batch_name: string;
        semester_label: string;
        batch_semester_id: string;
      }>(
        `SELECT v.id, v.full_name, v.registration_number, v.course, v.qr_token,
                d.id AS department_id, d.name AS department_name,
                ab.id AS batch_id, ab.batch_code, ab.name AS batch_name,
                s.label AS semester_label, bs.id AS batch_semester_id
         FROM volunteers v
         JOIN departments d ON d.id = v.department_id
         JOIN academic_batches ab ON ab.id = v.batch_id
         JOIN semesters s ON s.id = v.current_semester_id
         JOIN batch_semesters bs ON bs.batch_id = v.batch_id AND bs.semester_id = v.current_semester_id
         WHERE v.id = $1`,
        [user.volunteerId],
      );
      const profile = volRes.rows[0];
      const eligibility = profile
        ? await recalculateVolunteerEligibility(req.db, profile.id, profile.batch_semester_id)
        : null;

      const [upcomingEvents, recentParticipation, announcements] = await Promise.all([
        req.db.query(
          `SELECT e.id, e.title, e.event_date, e.location, e.is_compulsory, ec.name AS category_name,
                  (ep.id IS NOT NULL AND ep.registration_status = 'REGISTERED') AS is_registered
           FROM events e
           JOIN event_categories ec ON ec.id = e.category_id
           JOIN event_batch_semesters ebs ON ebs.event_id = e.id AND ebs.batch_id = $1
           LEFT JOIN event_participants ep ON ep.event_id = e.id AND ep.volunteer_id = $2
           WHERE e.status = 'PUBLISHED' AND e.event_date >= NOW() - INTERVAL '1 day'
           ORDER BY e.event_date ASC LIMIT 6`,
          [profile?.batch_id ?? null, user.volunteerId],
        ),
        req.db.query(
          `SELECT ar.id, ar.method, ar.status, ar.marked_at,
                  e.title AS event_title, e.event_date, ec.name AS category_name, s.label AS semester_label
           FROM attendance_records ar
           JOIN events e ON e.id = ar.event_id
           JOIN event_categories ec ON ec.id = e.category_id
           JOIN batch_semesters bs ON bs.id = ar.batch_semester_id
           JOIN semesters s ON s.id = bs.semester_id
           WHERE ar.volunteer_id = $1
           ORDER BY ar.marked_at DESC LIMIT 8`,
          [user.volunteerId],
        ),
        req.db.query(
          `SELECT a.id, a.title, a.content, a.scope, a.scheduled_at, (ar.user_id IS NOT NULL) AS is_read
           FROM announcements a
           LEFT JOIN announcement_reads ar ON ar.announcement_id = a.id AND ar.user_id = $1
           WHERE a.is_published = TRUE AND a.scheduled_at <= NOW()
             AND (a.expires_at IS NULL OR a.expires_at > NOW())
           ORDER BY a.scheduled_at DESC LIMIT 5`,
          [user.id],
        ),
      ]);

      return res.json({
        success: true,
        data: {
          role: user.role,
          profile,
          creditEligibilityStatus: eligibility?.status ?? 'NOT_ELIGIBLE',
          upcomingEvents: upcomingEvents.rows,
          recentParticipation: recentParticipation.rows,
          announcements: announcements.rows,
        },
      });
    }

    // 2. SUPER ADMIN DASHBOARD
    if (user.role === ROLES.SUPER_ADMIN) {
      const [counts, deptPerf, recentActivities, upcomingEvents, attentionVols] =
        await Promise.all([
          req.db.query(
            `SELECT
               (SELECT COUNT(*)::int FROM volunteers WHERE account_status = 'ACTIVE') AS total_volunteers,
               (SELECT COUNT(*)::int FROM departments WHERE status = 'ACTIVE') AS total_departments,
               (SELECT COUNT(*)::int FROM events WHERE status = 'PUBLISHED') AS active_events,
               (SELECT COUNT(*)::int FROM attendance_records WHERE status IN ('PRESENT', 'EXCUSED')) AS total_attendance,
               (SELECT COUNT(*)::int FROM eligibility_records WHERE is_snapshot = FALSE AND status = 'ELIGIBLE') AS eligible_volunteers,
               (SELECT COUNT(*)::int FROM eligibility_records WHERE is_snapshot = FALSE AND status = 'NOT_ELIGIBLE') AS attention_volunteers`,
          ),
          req.db.query(
            `SELECT d.id, d.code, d.name,
                    COUNT(DISTINCT v.id) FILTER (WHERE v.account_status = 'ACTIVE')::int AS volunteers,
                    COUNT(DISTINCT ar.id) FILTER (WHERE ar.status IN ('PRESENT', 'EXCUSED'))::int AS attendances,
                    COUNT(DISTINCT er.id) FILTER (WHERE er.is_snapshot = FALSE AND er.status = 'ELIGIBLE')::int AS eligible,
                    COUNT(DISTINCT er.id) FILTER (WHERE er.is_snapshot = FALSE AND er.status = 'NOT_ELIGIBLE')::int AS not_eligible
             FROM departments d
             LEFT JOIN volunteers v ON v.department_id = d.id
             LEFT JOIN attendance_records ar ON ar.volunteer_id = v.id
             LEFT JOIN eligibility_records er ON er.volunteer_id = v.id AND er.is_snapshot = FALSE
             WHERE d.status = 'ACTIVE'
             GROUP BY d.id ORDER BY volunteers DESC, d.name ASC`,
          ),
          req.db.query(
            `SELECT ar.id, ar.method, ar.marked_at, v.full_name AS volunteer_name,
                    v.registration_number, d.code AS department_code, e.title AS event_title
             FROM attendance_records ar
             JOIN volunteers v ON v.id = ar.volunteer_id
             JOIN departments d ON d.id = v.department_id
             JOIN events e ON e.id = ar.event_id
             ORDER BY ar.marked_at DESC LIMIT 8`,
          ),
          req.db.query(
            `SELECT e.id, e.title, e.event_date, e.location, ec.name AS category_name,
                    COUNT(ep.id) FILTER (WHERE ep.registration_status = 'REGISTERED')::int AS registered_count
             FROM events e
             JOIN event_categories ec ON ec.id = e.category_id
             LEFT JOIN event_participants ep ON ep.event_id = e.id
             WHERE e.status = 'PUBLISHED' AND e.event_date >= NOW() - INTERVAL '1 day'
             GROUP BY e.id, ec.name
             ORDER BY e.event_date ASC LIMIT 6`,
          ),
          req.db.query(
            `SELECT v.id, v.full_name, v.registration_number, d.name AS department_name,
                    er.activities_completed, er.activities_required
             FROM eligibility_records er
             JOIN volunteers v ON v.id = er.volunteer_id
             JOIN departments d ON d.id = v.department_id
             JOIN batch_semesters bs
               ON bs.id = er.batch_semester_id
              AND bs.batch_id = v.batch_id
              AND bs.semester_id = v.current_semester_id
             WHERE er.is_snapshot = FALSE AND er.status = 'NOT_ELIGIBLE' AND v.account_status = 'ACTIVE'
             ORDER BY er.activities_completed ASC, v.full_name ASC LIMIT 8`,
          ),
        ]);

      const alerts: Array<{ level: string; message: string }> = [];
      const lowDepts = deptPerf.rows.filter((d) => d.volunteers > 0 && d.not_eligible > d.eligible);
      for (const ld of lowDepts.slice(0, 3)) {
        alerts.push({
          level: 'attention',
          message: `${ld.name} has ${ld.not_eligible} volunteer(s) with incomplete semester eligibility.`,
        });
      }

      return res.json({
        success: true,
        data: {
          role: user.role,
          metrics: counts.rows[0],
          departmentPerformance: deptPerf.rows,
          recentActivities: recentActivities.rows,
          upcomingEvents: upcomingEvents.rows,
          volunteersRequiringAttention: attentionVols.rows,
          systemAlerts: alerts,
        },
      });
    }

    // 3. DEPARTMENT ADMIN / LEADER / JOINT SECRETARY DASHBOARD (STRICTLY DEPT-SCOPED)
    const deptIds = user.departmentIds;
    if (deptIds.length === 0) {
      return res.json({
        success: true,
        data: {
          role: user.role,
          metrics: { total_volunteers: 0, active_volunteers: 0, total_attendance: 0, eligible_volunteers: 0, attention_volunteers: 0 },
          upcomingEvents: [],
          volunteersRequiringAttention: [],
          announcements: [],
          recentActivities: [],
        },
      });
    }

    const [metrics, upcomingEvents, attentionVols, announcements, recentActivities] = await Promise.all([
      req.db.query(
        `SELECT
           COUNT(DISTINCT v.id)::int AS total_volunteers,
           COUNT(DISTINCT v.id) FILTER (WHERE v.account_status = 'ACTIVE')::int AS active_volunteers,
           COUNT(DISTINCT ar.id) FILTER (WHERE ar.status IN ('PRESENT', 'EXCUSED'))::int AS total_attendance,
           COUNT(DISTINCT er.id) FILTER (WHERE er.is_snapshot = FALSE AND er.status = 'ELIGIBLE')::int AS eligible_volunteers,
           COUNT(DISTINCT er.id) FILTER (WHERE er.is_snapshot = FALSE AND er.status = 'NOT_ELIGIBLE')::int AS attention_volunteers
         FROM volunteers v
         LEFT JOIN attendance_records ar ON ar.volunteer_id = v.id
         LEFT JOIN eligibility_records er ON er.volunteer_id = v.id AND er.is_snapshot = FALSE
         WHERE v.department_id = ANY($1::uuid[])`,
        [deptIds],
      ),
      req.db.query(
        `SELECT e.id, e.title, e.event_date, e.location, ec.name AS category_name
         FROM events e
         JOIN event_categories ec ON ec.id = e.category_id
         WHERE e.status = 'PUBLISHED'
           AND (e.department_id IS NULL OR e.department_id = ANY($1::uuid[]) OR EXISTS (
             SELECT 1 FROM event_departments ed WHERE ed.event_id = e.id AND ed.department_id = ANY($1::uuid[])
           ))
         ORDER BY e.event_date ASC LIMIT 6`,
        [deptIds],
      ),
      req.db.query(
        `SELECT v.id, v.full_name, v.registration_number, er.activities_completed, er.activities_required
         FROM eligibility_records er
         JOIN volunteers v ON v.id = er.volunteer_id
         JOIN batch_semesters bs
           ON bs.id = er.batch_semester_id
          AND bs.batch_id = v.batch_id
          AND bs.semester_id = v.current_semester_id
         WHERE v.department_id = ANY($1::uuid[])
           AND er.is_snapshot = FALSE
           AND er.status = 'NOT_ELIGIBLE'
           AND v.account_status = 'ACTIVE'
         ORDER BY er.activities_completed ASC LIMIT 8`,
        [deptIds],
      ),
      req.db.query(
        `SELECT DISTINCT a.id, a.title, a.content, a.scope, a.scheduled_at
         FROM announcements a
         LEFT JOIN announcement_targets at ON at.announcement_id = a.id
         WHERE a.is_published = TRUE AND (a.scope = 'UNIVERSITY' OR at.department_id = ANY($1::uuid[]))
         ORDER BY a.scheduled_at DESC LIMIT 5`,
        [deptIds],
      ),
      req.db.query(
        `SELECT ar.id, ar.method, ar.marked_at, v.full_name AS volunteer_name, v.registration_number, e.title AS event_title
         FROM attendance_records ar
         JOIN volunteers v ON v.id = ar.volunteer_id
         JOIN events e ON e.id = ar.event_id
         WHERE v.department_id = ANY($1::uuid[])
         ORDER BY ar.marked_at DESC LIMIT 8`,
        [deptIds],
      ),
    ]);

    res.json({
      success: true,
      data: {
        role: user.role,
        departmentNames: user.departmentNames,
        metrics: metrics.rows[0],
        upcomingEvents: upcomingEvents.rows,
        volunteersRequiringAttention: attentionVols.rows,
        announcements: announcements.rows,
        recentActivities: recentActivities.rows,
      },
    });
  }),
);
