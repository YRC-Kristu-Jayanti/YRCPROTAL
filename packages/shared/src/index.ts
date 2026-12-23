import { z } from 'zod';

export const INSTITUTION_NAME = 'Kristu Jayanti University (KJU), Bengaluru' as const;
export const SYSTEM_NAME = 'YRC SYS 2.0' as const;

export const ROLES = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  DEPARTMENT_ADMIN: 'DEPARTMENT_ADMIN',
  DEPARTMENT_LEADER: 'DEPARTMENT_LEADER',
  JOINT_SECRETARY: 'JOINT_SECRETARY',
  VOLUNTEER: 'VOLUNTEER',
} as const;

export type RoleCode = (typeof ROLES)[keyof typeof ROLES];

export const PERMISSIONS = {
  USERS_MANAGE: 'users:manage',
  USERS_DELETE_ASSIGNED: 'users:delete_assigned',
  USERS_RESET_PASSWORDS: 'users:reset_passwords',
  DEPARTMENTS_CREATE_EDIT: 'departments:create_edit',
  DEPARTMENTS_VIEW_ALL: 'departments:view_all',
  DEPARTMENTS_MANAGE_ASSIGNED: 'departments:manage_assigned',
  VOLUNTEERS_VIEW_ALL: 'volunteers:view_all',
  VOLUNTEERS_VIEW_DEPT: 'volunteers:view_dept',
  VOLUNTEERS_CREATE_EDIT_DEPT: 'volunteers:create_edit_dept',
  VOLUNTEERS_REVIEW_REGISTRATIONS: 'volunteers:review_registrations',
  VOLUNTEERS_REVIEW_DEPARTMENT_CORRECTIONS: 'volunteers:review_department_corrections',
  VOLUNTEERS_SELF_PROFILE_EDIT: 'volunteers:self_profile_edit',
  BLOOD_CONNECT_VIEW: 'blood_connect:view',
  BATCHES_MANAGE: 'batches:manage',
  BATCHES_ASSIGN_VOLUNTEERS: 'batches:assign_volunteers',
  EVENTS_CREATE_UNIVERSITY: 'events:create_university',
  EVENTS_CREATE_DEPARTMENT: 'events:create_department',
  EVENTS_MANAGE_CATEGORIES: 'events:manage_categories',
  EVENTS_COORDINATE: 'events:coordinate',
  EVENTS_REGISTER_SELF: 'events:register_self',
  ATTENDANCE_SCAN_QR: 'attendance:scan_qr',
  ATTENDANCE_MANUAL_MARK: 'attendance:manual_mark',
  ATTENDANCE_CORRECT_AUDIT: 'attendance:correct_audit',
  ELIGIBILITY_CONFIGURE_RULES: 'eligibility:configure_rules',
  ELIGIBILITY_VIEW_BREAKDOWN: 'eligibility:view_breakdown',
  ELIGIBILITY_VIEW_OWN: 'eligibility:view_own',
  ANNOUNCEMENTS_PUBLISH_UNIVERSITY: 'announcements:publish_university',
  ANNOUNCEMENTS_PUBLISH_DEPARTMENT: 'announcements:publish_department',
  REPORTS_EXPORT_UNIVERSITY: 'reports:export_university',
  REPORTS_EXPORT_DEPARTMENT: 'reports:export_department',
  SETTINGS_MANAGE: 'settings:manage',
  AUDIT_LOGS_VIEW: 'audit_logs:view',
} as const;

export type PermissionCode = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const loginSchema = z.object({
  email: z.string().trim().email('Valid institutional or registered email required'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
});

export const mobileNumberSchema = z
  .string()
  .trim()
  .regex(/^\+?[0-9().\- ]{1,60}$/)
  .refine((mobile) => (mobile.match(/\d/g) ?? []).length >= 10, 'Enter a valid mobile number')
  .refine((mobile) => mobile.replace(/[^0-9+]/g, '').length <= 30, 'Mobile number is too long');

export const selfRegisterVolunteerSchema = z.object({
  fullName: z.string().trim().min(2).max(150),
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  registrationNumber: z.string().trim().min(4).max(50).regex(/^[A-Za-z0-9_-]+$/, 'Alphanumeric registration number required'),
  departmentId: z.string().uuid('Select a valid department'),
  course: z.string().trim().min(2).max(120),
    batchId: z.string().uuid('Select a valid academic batch').optional(),
  email: z.string().trim().email().refine((email) => email.toLowerCase().endsWith('@kristujayanti.com'), 'Use your KJU university email ending in @kristujayanti.com'),
  mobileNumber: mobileNumberSchema,
  gender: z.enum(['FEMALE', 'MALE', 'NON_BINARY', 'PREFER_NOT_TO_SAY']).optional(),
  bloodGroup: z.enum(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'UNKNOWN']).default('UNKNOWN'),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  confirmPassword: z.string().min(8).max(128),
  termsAccepted: z.literal(true),
}).refine((input) => input.password === input.confirmPassword, {
  message: 'Passwords do not match.',
  path: ['confirmPassword'],
});

export const createDepartmentSchema = z.object({
  code: z.string().trim().min(2).max(30).toUpperCase(),
  name: z.string().trim().min(2).max(150),
  description: z.string().trim().max(500).optional(),
});

export const createBatchSchema = z.object({
  batchCode: z.string().trim().min(2).max(30),
  name: z.string().trim().min(2).max(100),
  startYear: z.number().int().min(2020).max(2100),
  endYear: z.number().int().min(2020).max(2105),
  totalSemesters: z.literal(6).default(6),
  initialSemesterNumber: z.number().int().min(1).max(6).default(1),
});

export const createEventSchema = z.object({
  title: z.string().trim().min(3).max(200),
  description: z.string().trim().min(10).max(4000),
  categoryId: z.string().uuid(),
  departmentId: z.string().uuid().nullable().optional(),
  eventDate: z.string().datetime({ offset: true }).or(z.string().min(8)),
  endDate: z.string().optional().nullable(),
  location: z.string().trim().min(2).max(200),
  isCompulsory: z.boolean().default(false),
  maxParticipants: z.number().int().positive().nullable().optional(),
  creditsWeight: z.number().int().min(1).max(5).default(1),
  status: z.enum(['DRAFT', 'PUBLISHED']).default('DRAFT'),
  semesterApplicability: z.enum(['ODD', 'EVEN', 'ALL']),
  participatingDepartmentIds: z.array(z.string().uuid()).default([]),
  coordinatorUserIds: z.array(z.string().uuid()).default([]),
});

export const markQrAttendanceSchema = z.object({
  eventId: z.string().uuid(),
  qrTokenOrRegNo: z.string().trim().min(3).max(150),
  deviceInfo: z.string().max(255).optional(),
});

export const markManualAttendanceSchema = z.object({
  eventId: z.string().uuid(),
  volunteerId: z.string().uuid(),
  status: z.enum(['PRESENT', 'EXCUSED']).default('PRESENT'),
  notes: z.string().trim().max(500).optional(),
});

export const correctAttendanceSchema = z.object({
  status: z.enum(['PRESENT', 'EXCUSED', 'REVOKED']),
  reason: z.string().trim().min(5, 'Audit reason must be at least 5 characters').max(500),
});

export const creditRequirementDraftSchema = z.object({
  batchSemesterId: z.string().uuid(),
  minApprovedActivities: z.number().int().min(0).max(20),
});

export const createAnnouncementSchema = z.object({
  title: z.string().trim().min(3).max(200),
  content: z.string().trim().min(5).max(4000),
  scope: z.enum(['UNIVERSITY', 'DEPARTMENT', 'BATCH', 'EVENT']),
  scheduledAt: z.string().optional(),
  expiresAt: z.string().nullable().optional(),
  isPublished: z.boolean().default(true),
  departmentIds: z.array(z.string().uuid()).optional().default([]),
  batchIds: z.array(z.string().uuid()).optional().default([]),
  eventIds: z.array(z.string().uuid()).optional().default([]),
});

export const MAINTENANCE_DEFAULTS = {
  headline: 'Humanity Never Stops. Neither Do We.',
  description:
    "We're working behind the scenes to make your YRC experience even better. New improvements are taking shape, and we'll be back shortly.",
  footer: 'KRISTU JAYANTI UNIVERSITY · YOUTH RED CROSS',
} as const;

export const updateMaintenanceConfigSchema = z.object({
  headline: z.string().trim().min(3, 'Headline must be at least 3 characters').max(200),
  description: z.string().trim().min(10, 'Description must be at least 10 characters').max(2000),
  footer: z.string().trim().min(2, 'Footer must be at least 2 characters').max(160),
  maintenanceReason: z
    .string()
    .trim()
    .max(500)
    .nullable()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : null)),
  expectedReturnAt: z
    .union([z.string().datetime({ offset: true }), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v && v.length > 0 ? v : null)),
});

export const toggleMaintenanceSchema = z.object({
  confirm: z.literal(true, {
    message: 'Explicit confirmation is required to change maintenance mode state.',
  }),
  headline: z.string().trim().min(3).max(200).optional(),
  description: z.string().trim().min(10).max(2000).optional(),
  footer: z.string().trim().min(2).max(160).optional(),
  maintenanceReason: z
    .string()
    .trim()
    .max(500)
    .nullable()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : null)),
  expectedReturnAt: z
    .union([z.string().datetime({ offset: true }), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v && v.length > 0 ? v : null)),
});

export interface MaintenancePublicStatus {
  isEnabled: boolean;
  headline: string;
  description: string;
  footer: string;
  expectedReturnAt: string | null;
}

export interface MaintenanceAdminConfig extends MaintenancePublicStatus {
  maintenanceReason: string | null;
  enabledBy: { id: string; fullName: string; email: string } | null;
  enabledAt: string | null;
  disabledBy: { id: string; fullName: string; email: string } | null;
  disabledAt: string | null;
  updatedBy: { id: string; fullName: string; email: string } | null;
  updatedAt: string;
  recentAuditLogs: Array<{
    id: string;
    action: string;
    actorName: string | null;
    actorEmail: string | null;
    metadata: Record<string, unknown>;
    createdAt: string;
  }>;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  mobileNumber?: string | null;
  fullName: string;
  role: RoleCode;
  roleName: string;
  permissions: string[];
  departmentIds: string[];
  departmentNames: string[];
  volunteerId: string | null;
  status: string;
}
