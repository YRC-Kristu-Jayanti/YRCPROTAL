import { Router } from 'express';
import { z } from 'zod';
import { PERMISSIONS, ROLES } from '@yrc/shared';
import { requireAuth } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../utils/errors.js';
import { sha256Hex, StorageObjectNotFoundError, StorageUnavailableError } from '../services/storage.service.js';

export const filesRouter = Router();
filesRouter.use(requireAuth);

filesRouter.get('/:id', asyncHandler(async (req, res) => {
  const fileId = z.string().uuid().parse(req.params.id);
  const result = await req.db.query<{
    id: string; original_name: string; mime_type: string; size_bytes: number; storage_path: string;
    entity_type: string; entity_id: string | null; storage_provider: string | null;
    storage_key: string | null; sha256: string | null; storage_status: string | null;
  }>(
    `SELECT id, original_name, mime_type, size_bytes, storage_path, entity_type, entity_id,
            storage_provider, storage_key, sha256, storage_status
     FROM uploaded_files WHERE id = $1`,
    [fileId],
  );
  const file = result.rows[0];
  if (!file) throw new AppError(404, 'FILE_NOT_FOUND', 'File not found.');
  const user = req.authUser!;

  if (file.entity_type === 'event_documentation' && file.entity_id) {
    const eventResult = await req.db.query<{ department_id: string | null }>(
      'SELECT department_id FROM events WHERE id = $1', [file.entity_id],
    );
    const event = eventResult.rows[0];
    if (!event) throw new AppError(404, 'FILE_NOT_FOUND', 'File not found.');
    // University-wide events remain available to authenticated users. Department
    // events require the same department-scope match for volunteers and staff.
    if (user.role !== ROLES.SUPER_ADMIN && event.department_id !== null) {
      const eventDepartments = await req.db.query<{ department_id: string }>(
        'SELECT department_id FROM event_departments WHERE event_id = $1', [file.entity_id],
      );
      const allowed = new Set(eventDepartments.rows.map((row) => row.department_id));
      allowed.add(event.department_id);
      if (!user.departmentIds.some((departmentId) => allowed.has(departmentId))) {
        throw new AppError(403, 'DEPARTMENT_ISOLATION_VIOLATION', 'Access denied: event belongs to another department.');
      }
    }
  } else {
    const certificate = await req.db.query<{ volunteer_id: string; department_id: string }>(
      `SELECT v.id AS volunteer_id, v.department_id
       FROM certificates c JOIN volunteers v ON v.id = c.volunteer_id
       WHERE c.file_id = $1 LIMIT 1`,
      [file.id],
    );
    const owner = certificate.rows[0];
    if (!owner) throw new AppError(404, 'FILE_NOT_FOUND', 'File not found.');
    if (user.role === ROLES.VOLUNTEER) {
      if (user.volunteerId !== owner.volunteer_id) {
        throw new AppError(403, 'FORBIDDEN', 'You may only access your own certificate files.');
      }
    } else if (user.role !== ROLES.SUPER_ADMIN) {
      const canViewAll = user.permissions.includes(PERMISSIONS.VOLUNTEERS_VIEW_ALL);
      const canViewDepartment = user.permissions.includes(PERMISSIONS.VOLUNTEERS_VIEW_DEPT)
        || user.permissions.includes(PERMISSIONS.ELIGIBILITY_VIEW_BREAKDOWN);
      if (!canViewAll && (!canViewDepartment || !user.departmentIds.includes(owner.department_id))) {
        throw new AppError(403, 'DEPARTMENT_ISOLATION_VIOLATION', 'Access denied: certificate belongs to another department.');
      }
    }
  }

  if (file.storage_status && file.storage_status !== 'READY') {
    throw new AppError(503, 'FILE_NOT_READY', 'This file is not currently available.');
  }
  let bytes: Buffer;
  try {
    if (file.storage_provider === null) {
      bytes = await req.storageService.getLegacy(file.storage_path);
    } else {
      if (file.storage_provider !== req.storageService.provider || !file.storage_key || !file.sha256) {
        throw new AppError(503, 'FILE_STORAGE_UNAVAILABLE', 'This file is not available from the configured storage provider.');
      }
      bytes = await req.storageService.get(file.storage_key);
      if (sha256Hex(bytes) !== file.sha256.toLowerCase()) {
        throw new AppError(503, 'FILE_CHECKSUM_MISMATCH', 'Stored file failed its integrity check.');
      }
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof StorageObjectNotFoundError) {
      throw new AppError(404, 'FILE_CONTENT_UNAVAILABLE', 'File metadata exists, but its stored content is unavailable.');
    }
    if (error instanceof StorageUnavailableError) {
      throw new AppError(503, 'FILE_STORAGE_UNAVAILABLE', 'File storage is not configured. Contact the system administrator.');
    }
    throw new AppError(503, 'FILE_STORAGE_READ_FAILED', 'The file could not be retrieved from durable storage.');
  }

  const safeName = file.original_name.replace(/[\r\n"\\/]/g, '_').slice(0, 180) || 'download';
  res.setHeader('Content-Type', file.mime_type);
  res.setHeader('Content-Length', String(bytes.length));
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.status(200).send(bytes);
}));
