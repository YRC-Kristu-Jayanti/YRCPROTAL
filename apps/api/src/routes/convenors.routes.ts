import { Router, type Request } from 'express';
import { z } from 'zod';
import { PERMISSIONS, ROLES } from '@yrc/shared';
import { assertDepartmentAccess, isSuperAdmin, requireAnyPermission, requireAuth } from '../middleware/auth.js';
import { memoryUpload, verifyMagicBytes } from '../middleware/upload.js';
import { AppError, asyncHandler } from '../utils/errors.js';

export const convenorsRouter = Router();
convenorsRouter.use(requireAuth);

const profileInput = z.object({
  departmentId: z.string().uuid().optional(),
  name: z.string().trim().min(2).max(150),
  designation: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(254).or(z.literal('')).optional(),
  phone: z.string().trim().max(40).optional(),
  sortOrder: z.coerce.number().int().min(0).max(10000).default(0),
  active: z.enum(['true', 'false']).optional(),
  clearPhoto: z.enum(['true', 'false']).optional(),
});
const imageMimeTypes = new Set(['image/jpeg', 'image/png']);

async function volunteerContactDepartmentIds(req: Request): Promise<string[]> {
  const result = await req.db.query<{ department_id: string }>(
    `WITH volunteer_department AS (
       SELECT v.department_id FROM volunteers v WHERE v.user_id = $1
     ), shared_departments AS (
       SELECT shared.department_id
       FROM volunteer_department own
       JOIN department_access_group_members own_group ON own_group.department_id = own.department_id
       JOIN department_access_group_members shared ON shared.group_code = own_group.group_code
       WHERE own_group.group_code = 'CA_CSTD_LEADERSHIP'
     )
     SELECT department_id FROM volunteer_department
     UNION
     SELECT department_id FROM shared_departments`,
    [req.authUser!.id],
  );
  return result.rows.map((row) => row.department_id);
}

// Authenticated users may view active university-wide coordinator details in the Convenors directory.
// Account management endpoints remain permission and department scoped below.
convenorsRouter.get('/leadership', asyncHandler(async (req, res) => {
  const volunteerDeptIds = req.authUser!.role === ROLES.VOLUNTEER ? await volunteerContactDepartmentIds(req) : null;
  const result = await req.db.query(
    `SELECT da.id, da.user_id, u.full_name, u.email, u.status AS user_status,
            r.code AS role_code, r.name AS role_name,
            d.id AS department_id, d.name AS department_name,
            COALESCE(NULLIF(u.mobile_number, ''), NULLIF(v.mobile_number, '')) AS mobile_number,
            v.id AS volunteer_id, v.registration_number, v.course,
            ab.batch_code, ab.name AS batch_name
     FROM department_assignments da
     JOIN users u ON u.id = da.user_id AND u.status = 'ACTIVE'
     JOIN roles r ON r.id = da.role_id
     JOIN departments d ON d.id = da.department_id AND d.status = 'ACTIVE'
     LEFT JOIN volunteers v ON v.user_id = u.id
     LEFT JOIN academic_batches ab ON ab.id = v.batch_id
     WHERE da.is_active = TRUE
       AND r.code IN ('DEPARTMENT_ADMIN', 'DEPARTMENT_LEADER', 'JOINT_SECRETARY')
       AND ($1::uuid[] IS NULL OR d.id = ANY($1::uuid[]))
     ORDER BY r.hierarchy_rank, u.full_name, d.name`,
    [volunteerDeptIds],
  );
  res.json({ success: true, data: result.rows });
}));

convenorsRouter.get('/accounts', requireAnyPermission([PERMISSIONS.DEPARTMENTS_CREATE_EDIT, PERMISSIONS.DEPARTMENTS_MANAGE_ASSIGNED]), asyncHandler(async (req, res) => {
  const user = req.authUser!;
  const result = await req.db.query(
    `SELECT DISTINCT ON (u.id, d.id) u.id, u.full_name, u.email,
            COALESCE(NULLIF(u.mobile_number, ''), NULLIF(v.mobile_number, '')) AS mobile_number,
            CASE WHEN ur.code = 'SUPER_ADMIN' THEN ur.code ELSE ar.code END AS role_code,
            CASE WHEN ur.code = 'SUPER_ADMIN' THEN ur.name ELSE ar.name END AS role_name,
            d.id AS department_id, d.name AS department_name
     FROM departments d
     CROSS JOIN users u
     JOIN roles ur ON ur.id = u.role_id
     LEFT JOIN department_assignments da ON da.user_id = u.id AND da.department_id = d.id AND da.is_active = TRUE
     LEFT JOIN roles ar ON ar.id = da.role_id
     LEFT JOIN volunteers v ON v.user_id = u.id
     WHERE d.status = 'ACTIVE' AND u.status = 'ACTIVE'
       AND (ur.code = 'SUPER_ADMIN' OR ar.code IN ('DEPARTMENT_ADMIN', 'DEPARTMENT_LEADER', 'JOINT_SECRETARY'))
       AND ($1::boolean OR d.id = ANY($2::uuid[]))
     ORDER BY u.id, d.id, COALESCE(ar.hierarchy_rank, ur.hierarchy_rank), u.full_name`,
    [isSuperAdmin(user), user.departmentIds],
  );
  res.json({ success: true, data: result.rows });
}));

convenorsRouter.get('/', asyncHandler(async (req, res) => {
  const user = req.authUser!;
  const askedDepartment = req.query.departmentId ? z.string().uuid().parse(req.query.departmentId) : undefined;
  const volunteerDeptIds = user.role === ROLES.VOLUNTEER ? await volunteerContactDepartmentIds(req) : null;
  if (volunteerDeptIds && askedDepartment && !volunteerDeptIds.includes(askedDepartment)) {
    throw new AppError(403, 'DEPARTMENT_ISOLATION_VIOLATION', 'Access denied: contacts belong to another department.');
  }
  // Volunteers are scoped to their own department and its configured shared group.
  // Existing management roles retain the directory behavior they already have.
  const deptIds = volunteerDeptIds
    ? (askedDepartment ? [askedDepartment] : volunteerDeptIds)
    : (askedDepartment ? [askedDepartment] : null);
  const showInactive = isSuperAdmin(user) && req.query.includeInactive === 'true';
  const result = await req.db.query(
    `SELECT c.id, c.department_id, c.user_id, c.name, c.designation, c.email, c.phone,
            c.photo_mime_type, c.sort_order, c.is_active, c.updated_at, d.name AS department_name
     FROM department_convenors c JOIN departments d ON d.id = c.department_id
     WHERE d.status = 'ACTIVE' AND ($1::uuid[] IS NULL OR c.department_id = ANY($1::uuid[]))
       AND ($2::boolean OR c.is_active = TRUE)
     ORDER BY d.name, c.sort_order, c.name`, [deptIds, showInactive],
  );
  res.json({ success: true, data: result.rows });
}));

convenorsRouter.get('/:id/photo', asyncHandler(async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const result = await req.db.query<{ department_id: string; photo_data: Buffer | null; photo_mime_type: string | null; is_active: boolean }>(
    `SELECT department_id, photo_data, photo_mime_type, is_active FROM department_convenors WHERE id = $1`, [id],
  );
  const row = result.rows[0];
  if (row && req.authUser!.role === ROLES.VOLUNTEER) {
    const allowedDepartmentIds = await volunteerContactDepartmentIds(req);
    if (!allowedDepartmentIds.includes(row.department_id)) throw new AppError(404, 'NOT_FOUND', 'Convenor photo not found.');
  }
  if (!row || (!row.is_active && !isSuperAdmin(req.authUser!))) throw new AppError(404, 'NOT_FOUND', 'Convenor photo not found.');
  if (!row.photo_data || !row.photo_mime_type) throw new AppError(404, 'NOT_FOUND', 'Convenor photo not found.');
  res.setHeader('Content-Type', row.photo_mime_type);
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.send(row.photo_data);
}));

convenorsRouter.post('/', requireAnyPermission([PERMISSIONS.DEPARTMENTS_CREATE_EDIT, PERMISSIONS.DEPARTMENTS_MANAGE_ASSIGNED]), memoryUpload.single('photo'), asyncHandler(async (req, res) => {
  const input = profileInput.extend({ userId: z.string().uuid().optional() }).parse(req.body);
  const departmentId = input.departmentId;
  if (!departmentId) throw new AppError(400, 'DEPARTMENT_REQUIRED', 'Choose a department.');
  assertDepartmentAccess(req.authUser!, departmentId);
  if (req.file && (!imageMimeTypes.has(req.file.mimetype) || req.file.size > 1024 * 1024 || !verifyMagicBytes(req.file.buffer, req.file.mimetype))) {
    throw new AppError(400, 'INVALID_PHOTO', 'Photo must be a PNG or JPEG under 1 MB.');
  }
  let name = input.name;
  let designation = input.designation;
  let email = input.email ?? '';
  let phone = input.phone ?? '';
  if (input.userId) {
    const account = await req.db.query<{ full_name: string; email: string; mobile_number: string | null; role_name: string; role_code: string }>(
      `SELECT u.full_name, u.email, COALESCE(NULLIF(u.mobile_number, ''), NULLIF(v.mobile_number, '')) AS mobile_number,
              CASE WHEN ur.code = 'SUPER_ADMIN' THEN ur.name ELSE ar.name END AS role_name,
              CASE WHEN ur.code = 'SUPER_ADMIN' THEN ur.code ELSE ar.code END AS role_code
       FROM users u
       JOIN roles ur ON ur.id = u.role_id
       LEFT JOIN department_assignments da ON da.user_id = u.id AND da.department_id = $2 AND da.is_active = TRUE
       LEFT JOIN roles ar ON ar.id = da.role_id
       LEFT JOIN volunteers v ON v.user_id = u.id
       WHERE u.id = $1 AND u.status = 'ACTIVE'
         AND (ur.code = 'SUPER_ADMIN' OR ar.code IN ('DEPARTMENT_ADMIN','DEPARTMENT_LEADER','JOINT_SECRETARY'))
       LIMIT 1`,
      [input.userId, departmentId],
    );
    if (!account.rows[0]) throw new AppError(400, 'INVALID_COORDINATOR', 'Choose an active coordinator assigned to this department.');
    name = account.rows[0].full_name;
    designation = account.rows[0].role_name;
    email = account.rows[0].email;
    phone = input.phone ?? account.rows[0].mobile_number ?? '';
  }
  let result;
  try {
    result = await req.db.query(
      `INSERT INTO department_convenors (department_id, user_id, name, designation, email, phone, sort_order, created_by, photo_data, photo_mime_type)
       VALUES ($1,$2,$3,$4,NULLIF($5,''),NULLIF($6,''),$7,$8,$9,$10)
       RETURNING id, department_id, user_id, name, designation, email, phone, photo_mime_type, sort_order, is_active, updated_at`,
      [departmentId, input.userId ?? null, name, designation, email, phone, input.sortOrder, req.authUser!.id, req.file?.buffer ?? null, req.file?.mimetype ?? null],
    );
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new AppError(409, 'COORDINATOR_CONTACT_EXISTS', 'This coordinator is already linked as a contact for this department.');
    throw err;
  }
  res.status(201).json({ success: true, data: result.rows[0] });
}));

convenorsRouter.patch('/:id', requireAnyPermission([PERMISSIONS.DEPARTMENTS_CREATE_EDIT, PERMISSIONS.DEPARTMENTS_MANAGE_ASSIGNED]), memoryUpload.single('photo'), asyncHandler(async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const input = profileInput.omit({ departmentId: true }).partial().parse(req.body);
  const existing = await req.db.query<{ department_id: string }>('SELECT department_id FROM department_convenors WHERE id = $1', [id]);
  if (!existing.rows[0]) throw new AppError(404, 'NOT_FOUND', 'Convenor contact not found.');
  assertDepartmentAccess(req.authUser!, existing.rows[0].department_id);
  if (req.file && (!imageMimeTypes.has(req.file.mimetype) || req.file.size > 1024 * 1024 || !verifyMagicBytes(req.file.buffer, req.file.mimetype))) {
    throw new AppError(400, 'INVALID_PHOTO', 'Photo must be a PNG or JPEG under 1 MB.');
  }
  const result = await req.db.query(
    `UPDATE department_convenors SET
       name=COALESCE($2,name), designation=COALESCE($3,designation),
       email=CASE WHEN $4::text IS NULL THEN email ELSE NULLIF($4,'') END,
       phone=CASE WHEN $5::text IS NULL THEN phone ELSE NULLIF($5,'') END,
       sort_order=COALESCE($6,sort_order), is_active=COALESCE($7,is_active),
       photo_data=CASE WHEN $8::boolean THEN NULL WHEN $9::bytea IS NOT NULL THEN $9 ELSE photo_data END,
       photo_mime_type=CASE WHEN $8::boolean THEN NULL WHEN $10::text IS NOT NULL THEN $10 ELSE photo_mime_type END,
       updated_at=NOW()
     WHERE id=$1
     RETURNING id, department_id, name, designation, email, phone, photo_mime_type, sort_order, is_active, updated_at`,
    [id, input.name ?? null, input.designation ?? null, input.email ?? null, input.phone ?? null, input.sortOrder ?? null,
      input.active === undefined ? null : input.active === 'true', input.clearPhoto === 'true', req.file?.buffer ?? null, req.file?.mimetype ?? null],
  );
  res.json({ success: true, data: result.rows[0] });
}));

convenorsRouter.delete('/:id', requireAnyPermission([PERMISSIONS.DEPARTMENTS_CREATE_EDIT, PERMISSIONS.DEPARTMENTS_MANAGE_ASSIGNED]), asyncHandler(async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const existing = await req.db.query<{ department_id: string }>('SELECT department_id FROM department_convenors WHERE id=$1', [id]);
  if (!existing.rows[0]) throw new AppError(404, 'NOT_FOUND', 'Convenor contact not found.');
  assertDepartmentAccess(req.authUser!, existing.rows[0].department_id);
  const result = await req.db.query<{ id: string }>(
    'DELETE FROM department_convenors WHERE id=$1 AND department_id=$2 RETURNING id',
    [id, existing.rows[0].department_id],
  );
  if (!result.rows[0]) throw new AppError(404, 'NOT_FOUND', 'Convenor contact not found.');
  res.json({ success: true, data: { id: result.rows[0].id, removed: true } });
}));
