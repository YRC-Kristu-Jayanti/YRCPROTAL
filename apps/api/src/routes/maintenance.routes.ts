import { Router, type RequestHandler } from 'express';
import {
  toggleMaintenanceSchema,
  updateMaintenanceConfigSchema,
} from '@yrc/shared';
import { isSuperAdmin, requireAuth } from '../middleware/auth.js';
import { getActiveInFlightMutations } from '../middleware/maintenance.js';
import {
  disableMaintenanceMode,
  enableMaintenanceMode,
  getAdminMaintenanceConfig,
  getPublicMaintenanceStatus,
  updateMaintenanceConfig,
} from '../services/maintenance.service.js';
import { AppError, asyncHandler } from '../utils/errors.js';

export const maintenanceRouter = Router();

const requireSuperAdmin: RequestHandler = (req, _res, next) => {
  if (!req.authUser) {
    next(new AppError(401, 'UNAUTHORIZED', 'Authentication required.'));
    return;
  }
  if (!isSuperAdmin(req.authUser)) {
    next(new AppError(403, 'FORBIDDEN', 'Only Super Admin accounts can manage Maintenance Mode.'));
    return;
  }
  next();
};

maintenanceRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Public maintenance status endpoint (never exposes internal reasons or admin details)
maintenanceRouter.get(
  '/status',
  asyncHandler(async (req, res) => {
    const status = await getPublicMaintenanceStatus(req.db);
    res.json({ success: true, data: status });
  }),
);

// Super Admin configuration & recent audit log view
maintenanceRouter.get(
  '/config',
  requireAuth,
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const config = await getAdminMaintenanceConfig(req.db);
    res.json({
      success: true,
      data: {
        ...config,
        inFlightOperations: getActiveInFlightMutations(),
      },
    });
  }),
);

const handleConfigUpdate = asyncHandler(async (req, res) => {
  const input = updateMaintenanceConfigSchema.parse(req.body);
  const updated = await updateMaintenanceConfig(req.db, req.authUser!.id, input, req);
  res.json({ success: true, data: updated });
});

maintenanceRouter.put('/config', requireAuth, requireSuperAdmin, handleConfigUpdate);
maintenanceRouter.patch('/config', requireAuth, requireSuperAdmin, handleConfigUpdate);

maintenanceRouter.post(
  '/enable',
  requireAuth,
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const input = toggleMaintenanceSchema.parse(req.body);
    const updated = await enableMaintenanceMode(req.db, req.authUser!.id, input, req);
    res.json({
      success: true,
      data: {
        ...updated,
        inFlightOperations: getActiveInFlightMutations(),
      },
    });
  }),
);

maintenanceRouter.post(
  '/disable',
  requireAuth,
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    toggleMaintenanceSchema.parse(req.body);
    const updated = await disableMaintenanceMode(req.db, req.authUser!.id, req);
    res.json({
      success: true,
      data: updated,
    });
  }),
);
