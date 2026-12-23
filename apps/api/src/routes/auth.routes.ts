import { Router } from 'express';
import { z } from 'zod';
import {
  ROLES,
  loginSchema,
  selfRegisterVolunteerSchema,
} from '@yrc/shared';
import { env } from '../config/env.js';
import { loadAuthenticatedUser, requireAuth } from '../middleware/auth.js';
import {
  createMaintenanceBlockedError,
  getPublicMaintenanceStatus,
} from '../services/maintenance.service.js';
import { recordAuditLog } from '../utils/audit.js';
import { lockRegistrationDetails, normalizeMobileNumber } from '../utils/registration-lock.js';
import {
  hashPassword,
  signAccessToken,
  signRefreshToken,
  verifyPassword,
  verifyRefreshToken,
} from '../utils/crypto.js';
import { AppError, asyncHandler } from '../utils/errors.js';
import { resolveCurrentBatchSemester } from '../services/academic.service.js';

export const authRouter = Router();

function setAuthCookies(res: import('express').Response, accessToken: string, refreshToken: string) {
  const baseOpts = {
    httpOnly: true,
    secure: env.cookieSecure,
    sameSite: 'lax' as const,
    path: '/',
  };
  res.cookie('yrc_access_token', accessToken, { ...baseOpts, maxAge: 15 * 60 * 1000 });
  res.cookie('yrc_refresh_token', refreshToken, { ...baseOpts, maxAge: 7 * 24 * 60 * 60 * 1000 });
}

// Public lookup options for self-registration (active departments & batches only, zero PII)
authRouter.get(
  '/registration-options',
  asyncHandler(async (req, res) => {
    const settingRes = await req.db.query<{ value_json: unknown }>(
      `SELECT value_json FROM system_settings WHERE key = 'allow_volunteer_self_registration'`,
    );
    const allowSelfReg = settingRes.rows[0]?.value_json !== false;

    const [depts, batches] = await Promise.all([
      req.db.query(`SELECT id, code, name FROM departments WHERE status = 'ACTIVE' ORDER BY name ASC`),
      req.db.query(
        `SELECT ab.id, ab.batch_code, ab.name, ab.start_year, bs.id AS current_batch_semester_id,
                s.id AS current_semester_id, s.label AS current_semester_label
         FROM academic_batches ab
         LEFT JOIN batch_semesters bs ON bs.batch_id = ab.id AND bs.is_current = TRUE
         LEFT JOIN semesters s ON s.id = bs.semester_id
         WHERE ab.status IN ('ACTIVE', 'UPCOMING')
         ORDER BY ab.start_year DESC`,
      ),
    ]);

    res.json({
      success: true,
      data: {
        allowSelfRegistration: allowSelfReg,
        departments: depts.rows,
        batches: batches.rows,
      },
    });
  }),
);

authRouter.post(
  '/login',
  asyncHandler(async (req, res) => {
    const { email, password } = loginSchema.parse(req.body);
    const userRes = await req.db.query<{
      id: string;
      password_hash: string;
      status: string;
      token_version: number;
    }>(
      `SELECT id, password_hash, status, token_version FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [email],
    );

    const row = userRes.rows[0];
    if (!row || !(await verifyPassword(password, row.password_hash))) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
    }

    if (row.status !== 'ACTIVE') {
      throw new AppError(
        403,
        'ACCOUNT_INACTIVE',
        `Your account is currently ${row.status.toLowerCase()}. Please contact the YRC office.`,
      );
    }

    const user = await loadAuthenticatedUser(req.db, row.id);
    if (!user) throw new AppError(401, 'UNAUTHORIZED', 'User profile unavailable.');

    const maintenance = await getPublicMaintenanceStatus(req.db);
    if (maintenance.isEnabled && user.role !== ROLES.SUPER_ADMIN) {
      throw createMaintenanceBlockedError(maintenance);
    }

    await req.db.query(`UPDATE users SET last_login_at = NOW() WHERE id = $1`, [row.id]);

    const accessToken = signAccessToken(row.id, row.token_version);
    const refreshToken = signRefreshToken(row.id, row.token_version);
    setAuthCookies(res, accessToken, refreshToken);

    await recordAuditLog(req.db, {
      actorUserId: row.id,
      action: 'AUTH_LOGIN',
      entityType: 'user',
      entityId: row.id,
      req,
    });

    const { tokenVersion: _tv, ...safeUser } = user;
    res.json({
      success: true,
      data: { accessToken, user: safeUser },
    });
  }),
);

authRouter.post(
  '/register',
  asyncHandler(async (req, res) => {
    const settingRes = await req.db.query<{ value_json: unknown }>(
      `SELECT value_json FROM system_settings WHERE key = 'allow_volunteer_self_registration'`,
    );
    if (settingRes.rows[0]?.value_json === false) {
      throw new AppError(403, 'REGISTRATION_DISABLED', 'Volunteer self-registration is currently closed.');
    }

    const registration = selfRegisterVolunteerSchema.safeParse(req.body);
    if (!registration.success) {
      if (registration.error.issues.some((issue) => issue.path[0] === 'mobileNumber')) {
        throw new AppError(400, 'INVALID_MOBILE_NUMBER', 'Enter a valid mobile number.');
      }
      throw registration.error;
    }
    const input = registration.data;
    const regNo = input.registrationNumber.toUpperCase();
    const email = input.email.toLowerCase();
    const mobileNumber = normalizeMobileNumber(input.mobileNumber);
    const parsedDateOfBirth = new Date(`${input.dateOfBirth}T00:00:00.000Z`);
    if (
      Number.isNaN(parsedDateOfBirth.getTime()) ||
      input.dateOfBirth.startsWith('0000-') ||
      parsedDateOfBirth.toISOString().slice(0, 10) !== input.dateOfBirth ||
      input.dateOfBirth > new Date().toISOString().slice(0, 10)
    ) {
      throw new AppError(400, 'INVALID_DATE_OF_BIRTH', 'Enter a valid date of birth.');
    }

    const applicationId = await req.db.withTransaction(async (tx) => {
      await lockRegistrationDetails(tx, regNo, email, mobileNumber);
      const deptCheck = await tx.query<{ id: string }>(
        `SELECT id FROM departments WHERE id = $1 AND status = 'ACTIVE'`,
        [input.departmentId],
      );
      if (!deptCheck.rows[0]) throw new AppError(400, 'INVALID_DEPARTMENT', 'Selected department is invalid or inactive.');

      const currentBatchSemester = await resolveCurrentBatchSemester(tx, regNo, input.batchId);
      if (!currentBatchSemester) {
        throw new AppError(400, 'INVALID_BATCH', 'Selected academic batch does not have an active semester.');
      }

      const existing = await tx.query(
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
      if (existing.rows[0]) {
        throw new AppError(409, 'REGISTRATION_DETAILS_IN_USE', 'An application or volunteer account already uses this registration number or contact detail.');
      }

      const passwordHash = await hashPassword(input.password);
      const applicationRes = await tx.query<{ id: string }>(
        `INSERT INTO volunteer_applications (
           full_name, date_of_birth, gender, registration_number, department_id,
          course, batch_id, batch_semester_id, email, mobile_number, blood_group, blood_connect_contact_consent, password_hash,
           terms_accepted_at, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), 'PENDING_APPROVAL')
         RETURNING id`,
        [
          input.fullName,
          input.dateOfBirth,
          input.gender ?? null,
          regNo,
          input.departmentId,
          input.course,
          currentBatchSemester.batch_id,
          currentBatchSemester.batch_semester_id,
          email,
          mobileNumber,
          input.bloodGroup,
          false,
          passwordHash,
        ],
      );
      const id = applicationRes.rows[0].id;
      await tx.query(
        `INSERT INTO volunteer_application_history (application_id, action, note)
         VALUES ($1, 'SUBMITTED', 'Application received'), ($1, 'PENDING_APPROVAL', 'Application submitted for YRC review')`,
        [id],
      );

      await recordAuditLog(tx, {
        action: 'VOLUNTEER_APPLICATION_SUBMITTED',
        entityType: 'volunteer_application',
        entityId: id,
        metadata: { registrationNumber: regNo, departmentId: input.departmentId, batchId: currentBatchSemester.batch_id },
        req,
      });
      return id;
    });

    res.status(201).json({
      success: true,
      data: {
        applicationId,
        status: 'PENDING_APPROVAL',
        message: 'Application submitted. It is now awaiting YRC approval.',
      },
    });
  }),
);

authRouter.post(
  '/registration-status',
  asyncHandler(async (req, res) => {
    const input = z.object({
      registrationNumber: z.string().trim().min(4).max(50),
      email: z.string().trim().email(),
    }).parse(req.body);
    const application = await req.db.query<{ status: string; submitted_at: string; department_name: string }>(
      `SELECT a.status, a.submitted_at, d.name AS department_name
       FROM volunteer_applications a
       JOIN departments d ON d.id = a.department_id
       WHERE UPPER(a.registration_number) = UPPER($1) AND LOWER(a.email) = LOWER($2)
       ORDER BY CASE WHEN a.status = 'REJECTED' THEN 1 ELSE 0 END,
                a.submitted_at DESC
       LIMIT 1`,
      [input.registrationNumber, input.email],
    );
    if (!application.rows[0]) {
      throw new AppError(404, 'APPLICATION_NOT_FOUND', 'No application matches those details.');
    }
    res.json({ success: true, data: application.rows[0] });
  }),
);

authRouter.post(
  '/refresh',
  asyncHandler(async (req, res) => {
    const cookieHeader = req.headers.cookie ?? '';
    const match = cookieHeader.match(/(?:^|;\s*)yrc_refresh_token=([^;]+)/);
    const token = match ? decodeURIComponent(match[1]) : null;
    if (!token) throw new AppError(401, 'UNAUTHORIZED', 'Refresh token missing.');

    let decoded;
    try {
      decoded = verifyRefreshToken(token);
    } catch {
      throw new AppError(401, 'INVALID_TOKEN', 'Refresh token expired or invalid.');
    }

    const user = await loadAuthenticatedUser(req.db, decoded.sub);
    if (!user || user.status !== 'ACTIVE' || user.tokenVersion !== decoded.tv) {
      throw new AppError(401, 'SESSION_REVOKED', 'Session invalidated.');
    }

    const maintenance = await getPublicMaintenanceStatus(req.db);
    if (maintenance.isEnabled && user.role !== ROLES.SUPER_ADMIN) {
      throw createMaintenanceBlockedError(maintenance);
    }

    const accessToken = signAccessToken(user.id, user.tokenVersion);
    const refreshToken = signRefreshToken(user.id, user.tokenVersion);
    setAuthCookies(res, accessToken, refreshToken);

    const { tokenVersion: _tv, ...safeUser } = user;
    res.json({ success: true, data: { accessToken, user: safeUser } });
  }),
);

authRouter.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    let volunteerProfile = null;
    if (req.authUser?.volunteerId) {
      const vRes = await req.db.query(
        `SELECT v.id, v.full_name, v.registration_number, v.course, v.email, v.mobile_number,
                v.gender, v.blood_group, v.blood_connect_contact_consent, v.qr_token, v.account_status, v.registered_at,
                d.id AS department_id, d.name AS department_name, d.code AS department_code,
                ab.id AS batch_id, ab.batch_code, ab.name AS batch_name,
                s.id AS semester_id, s.semester_number, s.label AS semester_label,
                bs.id AS batch_semester_id
         FROM volunteers v
         JOIN departments d ON d.id = v.department_id
         JOIN academic_batches ab ON ab.id = v.batch_id
         JOIN semesters s ON s.id = v.current_semester_id
         LEFT JOIN batch_semesters bs ON bs.batch_id = v.batch_id AND bs.semester_id = v.current_semester_id
         WHERE v.id = $1`,
        [req.authUser.volunteerId],
      );
      volunteerProfile = vRes.rows[0] ?? null;
    }

    res.json({
      success: true,
      data: {
        user: req.authUser,
        volunteerProfile,
      },
    });
  }),
);

authRouter.get(
  '/department-restructure-notice',
  requireAuth,
  asyncHandler(async (req, res) => {
    const volunteerId = req.authUser!.role === 'VOLUNTEER' ? req.authUser!.volunteerId : null;
    if (!volunteerId) {
      res.json({ success: true, data: { notice: null } });
      return;
    }

    const result = await req.db.query<{
      previous_department_code: string;
      previous_department_name: string;
      new_department_name: string;
    }>(
      `SELECT previous_department_code, previous_department_name, new_department_name
       FROM volunteer_department_migration_notices
       WHERE volunteer_id = $1 AND acknowledged_at IS NULL`,
      [volunteerId],
    );
    res.json({ success: true, data: { notice: result.rows[0] ?? null } });
  }),
);

authRouter.post(
  '/department-restructure-notice/acknowledge',
  requireAuth,
  asyncHandler(async (req, res) => {
    const volunteerId = req.authUser!.role === 'VOLUNTEER' ? req.authUser!.volunteerId : null;
    if (!volunteerId) throw new AppError(404, 'DEPARTMENT_NOTICE_NOT_FOUND', 'No department update notice is pending.');

    const result = await req.db.query(
      `UPDATE volunteer_department_migration_notices
       SET acknowledged_at = COALESCE(acknowledged_at, NOW())
       WHERE volunteer_id = $1
       RETURNING volunteer_id`,
      [volunteerId],
    );
    if (!result.rows[0]) {
      throw new AppError(404, 'DEPARTMENT_NOTICE_NOT_FOUND', 'No department update notice is pending.');
    }
    res.json({ success: true, data: { acknowledged: true } });
  }),
);

authRouter.post(
  '/logout',
  requireAuth,
  asyncHandler(async (req, res) => {
    await req.db.query(`UPDATE users SET token_version = token_version + 1 WHERE id = $1`, [
      req.authUser!.id,
    ]);
    res.clearCookie('yrc_access_token', { path: '/' });
    res.clearCookie('yrc_refresh_token', { path: '/' });
    await recordAuditLog(req.db, {
      actorUserId: req.authUser!.id,
      action: 'AUTH_LOGOUT',
      entityType: 'user',
      entityId: req.authUser!.id,
      req,
    });
    res.json({ success: true, message: 'Logged out and active tokens invalidated.' });
  }),
);

authRouter.post(
  '/change-password',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = z
      .object({
        currentPassword: z.string().min(1),
        newPassword: z.string().min(8).max(128),
      })
      .parse(req.body);

    const userRes = await req.db.query<{ password_hash: string }>(
      `SELECT password_hash FROM users WHERE id = $1`,
      [req.authUser!.id],
    );
    if (!userRes.rows[0] || !(await verifyPassword(currentPassword, userRes.rows[0].password_hash))) {
      throw new AppError(400, 'INVALID_PASSWORD', 'Current password is incorrect.');
    }

    const passwordHash = await hashPassword(newPassword);
    await req.db.query(
      `UPDATE users SET password_hash = $1, token_version = token_version + 1, updated_at = NOW() WHERE id = $2`,
      [passwordHash, req.authUser!.id],
    );

    await recordAuditLog(req.db, {
      actorUserId: req.authUser!.id,
      action: 'AUTH_PASSWORD_CHANGED',
      entityType: 'user',
      entityId: req.authUser!.id,
      req,
    });

    res.json({ success: true, message: 'Password updated successfully.' });
  }),
);

authRouter.patch(
  '/profile',
  requireAuth,
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        fullName: z.string().trim().min(2).max(150).optional(),
        email: z.string().trim().email().max(254).optional(),
        mobileNumber: z.string().trim().min(10).max(20).optional(),
        course: z.string().trim().min(2).max(120).optional(),
        gender: z.enum(['FEMALE', 'MALE', 'NON_BINARY', 'PREFER_NOT_TO_SAY']).optional(),
        bloodGroup: z.enum(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'UNKNOWN']).optional(),
        bloodConnectContactConsent: z.boolean().optional(),
      })
      .parse(req.body);

    await req.db.withTransaction(async (tx) => {
      if (input.email) {
        const conflict = await tx.query('SELECT id FROM users WHERE lower(email)=lower($1) AND id<>$2', [input.email, req.authUser!.id]);
        if (conflict.rows.length) throw new AppError(409, 'EMAIL_IN_USE', 'That email address is already in use.');
        await tx.query(`UPDATE users SET email=$1, updated_at=NOW() WHERE id=$2`, [input.email, req.authUser!.id]);
        if (req.authUser!.volunteerId) await tx.query(`UPDATE volunteers SET email=$1, updated_at=NOW() WHERE user_id=$2`, [input.email, req.authUser!.id]);
      }
      if (input.mobileNumber) {
        await tx.query(`UPDATE users SET mobile_number=$1, updated_at=NOW() WHERE id=$2`, [input.mobileNumber, req.authUser!.id]);
      }
      if (input.fullName) {
        await tx.query(`UPDATE users SET full_name = $1, updated_at = NOW() WHERE id = $2`, [
          input.fullName,
          req.authUser!.id,
        ]);
      }
      if (req.authUser!.volunteerId) {
        const updates: string[] = [];
        const params: unknown[] = [];
        if (input.fullName) {
          params.push(input.fullName);
          updates.push(`full_name = $${params.length}`);
        }
        if (input.mobileNumber) {
          params.push(input.mobileNumber);
          updates.push(`mobile_number = $${params.length}`);
        }
        if (input.gender) {
          params.push(input.gender);
          updates.push(`gender = $${params.length}`);
        }
        if (input.course) { params.push(input.course); updates.push(`course = $${params.length}`); }
        if (input.bloodGroup) { params.push(input.bloodGroup); updates.push(`blood_group = $${params.length}`); }
        if (input.bloodConnectContactConsent !== undefined) { params.push(input.bloodConnectContactConsent); updates.push(`blood_connect_contact_consent = $${params.length}`); }
        if (updates.length > 0) {
          params.push(req.authUser!.volunteerId);
          await tx.query(
            `UPDATE volunteers SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${params.length}`,
            params,
          );
        }
      }
    });

    res.json({ success: true, message: 'Profile updated successfully.' });
  }),
);
