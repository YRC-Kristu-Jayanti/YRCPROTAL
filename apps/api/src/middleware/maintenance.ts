import type { NextFunction, Request, Response } from 'express';
import { ROLES } from '@yrc/shared';
import {
  createMaintenanceBlockedError,
  getPublicMaintenanceStatus,
  MaintenanceStateUnavailableError,
} from '../services/maintenance.service.js';
import { verifyAccessToken } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import { extractBearerOrCookieToken, loadAuthenticatedUser } from './auth.js';

let activeInFlightMutations = 0;

export function getActiveInFlightMutations(): number {
  return activeInFlightMutations;
}

/**
 * Tracks mutating requests that have already passed the maintenance gate so
 * status reporting reflects active work and in-progress transactions/uploads
 * always run to completion without mid-flight interruption.
 */
export function trackInFlightOperation(req: Request, res: Response, next: NextFunction): void {
  const method = req.method.toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    next();
    return;
  }

  activeInFlightMutations += 1;
  let decremented = false;
  const finish = () => {
    if (decremented) return;
    decremented = true;
    activeInFlightMutations = Math.max(0, activeInFlightMutations - 1);
  };

  res.on('finish', finish);
  res.on('close', finish);
  next();
}

const MAINTENANCE_ALLOWLIST: Array<{ method?: string; path: string }> = [
  { method: 'GET', path: '/api/v1/health' },
  { method: 'GET', path: '/api/v1/maintenance/status' },
  { method: 'GET', path: '/api/v1/diagnostics/database-identity' },
  { method: 'POST', path: '/api/v1/auth/login' },
  { method: 'POST', path: '/api/v1/auth/refresh' },
  { method: 'POST', path: '/api/v1/auth/logout' },
];

function isAllowlistedPath(req: Request): boolean {
  const reqPath = (req.originalUrl ?? req.path).split('?')[0];
  const method = req.method.toUpperCase();
  return MAINTENANCE_ALLOWLIST.some(
    (entry) => entry.path === reqPath && (!entry.method || entry.method === method),
  );
}

/**
 * Global backend maintenance enforcement gate.
 * When maintenance is enabled, all non-SUPER_ADMIN requests (including existing
 * authenticated sessions and public non-recovery routes) are rejected with 503.
 * SUPER_ADMIN retains full platform access.
 */
export async function enforceMaintenanceMode(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (isAllowlistedPath(req)) {
    next();
    return;
  }

  try {
    const status = await getPublicMaintenanceStatus(req.db);
    if (!status.isEnabled) {
      next();
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    if (status.expectedReturnAt) {
      const diffSeconds = Math.ceil((new Date(status.expectedReturnAt).getTime() - Date.now()) / 1000);
      if (diffSeconds > 0) {
        res.setHeader('Retry-After', String(diffSeconds));
      }
    }

    const token = extractBearerOrCookieToken(req);
    if (!token) {
      next(createMaintenanceBlockedError(status));
      return;
    }

    let decoded;
    try {
      decoded = verifyAccessToken(token);
    } catch {
      // Preserve standard 401 token expiry signal so a Super Admin browser session
      // can transparently invoke /api/v1/auth/refresh and retain recovery access.
      next(new AppError(401, 'INVALID_TOKEN', 'Session token is invalid or expired.'));
      return;
    }

    const user = await loadAuthenticatedUser(req.db, decoded.sub);
    if (!user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Account no longer exists.'));
      return;
    }
    if (user.status !== 'ACTIVE') {
      next(new AppError(403, 'ACCOUNT_INACTIVE', `Account is ${user.status.toLowerCase()}. Contact YRC administrator.`));
      return;
    }
    if (user.tokenVersion !== decoded.tv) {
      next(new AppError(401, 'SESSION_REVOKED', 'Session has been invalidated. Please log in again.'));
      return;
    }

    if (user.role === ROLES.SUPER_ADMIN) {
      const { tokenVersion: _tv, ...safeUser } = user;
      req.authUser = safeUser;
      next();
      return;
    }

    next(createMaintenanceBlockedError(status));
  } catch (err) {
    if (err instanceof MaintenanceStateUnavailableError) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next(err);
  }
}
