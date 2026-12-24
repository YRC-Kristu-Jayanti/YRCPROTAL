import cors from 'cors';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { isIP } from 'node:net';
import helmet from 'helmet';
import { INSTITUTION_NAME, SYSTEM_NAME } from '@yrc/shared';
import { env } from './config/env.js';
import type { DbPool } from './db/client.js';
import { announcementsRouter } from './routes/announcements.routes.js';
import { attendanceRouter } from './routes/attendance.routes.js';
import { authRouter } from './routes/auth.routes.js';
import { batchesRouter } from './routes/batches.routes.js';
import { convenorsRouter } from './routes/convenors.routes.js';
import { dashboardRouter } from './routes/dashboard.routes.js';
import { departmentsRouter } from './routes/departments.routes.js';
import { diagnosticsRouter } from './routes/diagnostics.routes.js';
import { eligibilityRouter } from './routes/eligibility.routes.js';
import { eventsRouter } from './routes/events.routes.js';
import { maintenanceRouter } from './routes/maintenance.routes.js';
import { reportsRouter } from './routes/reports.routes.js';
import { passwordResetsRouter } from './routes/password-resets.routes.js';
import { settingsRouter } from './routes/settings.routes.js';
import { filesRouter } from './routes/files.routes.js';
import { usersRouter } from './routes/users.routes.js';
import { volunteersRouter } from './routes/volunteers.routes.js';
import { enforceMaintenanceMode, trackInFlightOperation } from './middleware/maintenance.js';
import { AppError, errorMiddleware } from './utils/errors.js';
import { createStorageService, type StorageService } from './services/storage.service.js';

export function resolveClientIp(req: express.Request): string {
  const valid = (value: string | undefined) => {
    const candidate = value?.trim();
    return candidate && isIP(candidate) ? candidate : undefined;
  };
  // Netlify supplies a single edge-validated client address. serverless-http
  // maps API Gateway requestContext.identity.sourceIp to socket.remoteAddress;
  // this fallback does not read the client-controlled X-Forwarded-For header.
  return valid(req.get('x-nf-client-connection-ip'))
    ?? valid(req.socket.remoteAddress)
    ?? 'unknown';
}

const clientIpKey = (req: express.Request) => ipKeyGenerator(resolveClientIp(req));

export function createApp(db: DbPool, options?: { disableRateLimit?: boolean; storageService?: StorageService }) {
  const app = express();
  const storageService = options?.storageService ?? createStorageService();
  const normalizeOrigin = (value: string) => {
    try {
      return new URL(value).origin;
    } catch {
      return value.trim().replace(/\/+$/, '');
    }
  };
  const allowedClientOrigins = new Set(env.clientOrigin.split(',').map(normalizeOrigin));
  const isSameOrigin = (req: express.Request, origin: string) => {
    try {
      const parsedOrigin = new URL(origin);
      const forwardedHost = (req.get('x-forwarded-host') ?? req.get('host') ?? '').split(',')[0].trim();
      const forwardedProtocol = (req.get('x-forwarded-proto') ?? req.protocol).split(',')[0].trim().toLowerCase();
      return Boolean(forwardedHost)
        && parsedOrigin.host.toLowerCase() === forwardedHost.toLowerCase()
        && parsedOrigin.protocol === `${forwardedProtocol}:`;
    } catch {
      return false;
    }
  };
  let registrationIdentityLimiter: ReturnType<typeof rateLimit> | undefined;
  app.set('trust proxy', 1);

  app.use((req, res, next) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    next();
  });

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedClientOrigins.has(normalizeOrigin(origin))) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: true,
    }),
  );

  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));

  // Attach DB pool per request
  app.use((req, _res, next) => {
    req.db = db;
    req.storageService = storageService;
    next();
  });

  if (!options?.disableRateLimit) {
    const authLimiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 40,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: clientIpKey,
      message: {
        success: false,
        error: { code: 'RATE_LIMITED', message: 'Too many authentication attempts. Please try again later.' },
      },
    });
    const volunteerRegistrationLimiter = rateLimit({
      windowMs: 60 * 60 * 1000,
      max: 100,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: clientIpKey,
      message: {
        success: false,
        error: { code: 'REGISTRATION_RATE_LIMITED', message: 'Too many registration attempts. Please try again in an hour.' },
      },
    });
    registrationIdentityLimiter = rateLimit({
      windowMs: 60 * 60 * 1000,
      max: 5,
      standardHeaders: true,
      legacyHeaders: false,
      skip: (req) => typeof req.body?.registrationNumber !== 'string' || !req.body.registrationNumber.trim(),
      keyGenerator: (req) => req.body.registrationNumber.trim().toUpperCase(),
      message: {
        success: false,
        error: { code: 'REGISTRATION_IDENTITY_RATE_LIMITED', message: 'Too many attempts for this registration number. Please try again in an hour.' },
      },
    });
    app.use('/api/v1/auth/login', authLimiter);
    app.use('/api/v1/auth/register', volunteerRegistrationLimiter);
    app.use('/api/v1/auth/registration-status', authLimiter);

    const apiLimiter = rateLimit({
      windowMs: 60 * 1000,
      max: 300,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: clientIpKey,
    });
    app.use('/api/v1', apiLimiter);
  }
  if (registrationIdentityLimiter) {
    app.use('/api/v1/auth/register', registrationIdentityLimiter);
  }

  // CSRF Origin defense for state-changing requests authenticated via cookies
  app.use('/api/v1', (req, _res, next) => {
    const method = req.method.toUpperCase();
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      const hasAuthHeader = Boolean(req.headers.authorization);
      const hasCookie = Boolean(req.headers.cookie?.includes('yrc_'));
      const origin = req.headers.origin;
      if (!hasAuthHeader && hasCookie && origin) {
        if (!allowedClientOrigins.has(normalizeOrigin(origin)) && !isSameOrigin(req, origin)) {
          return next(new AppError(403, 'CSRF_ORIGIN_MISMATCH', 'Cross-origin request rejected.'));
        }
      }
    }
    next();
  });

  app.get('/api/v1/health', async (req, res, next) => {
    try {
      await req.db.query('SELECT 1');
      const requiredMigrations = [
        '019_preserve_history_on_account_deletion.sql',
        '020_durable_file_storage.sql',
        '021_scoped_account_deletion_permission.sql',
        '022_humanities_department_restructure.sql',
        '023_maintenance_mode.sql',
        '023_account_deletion_and_department_corrections.sql',
        '024_persistent_account_deletion_jobs.sql',
        '025_detach_legacy_institutional_references.sql',
      ];
      const migrations = await req.db.query<{ filename: string }>(
        `SELECT filename FROM schema_migrations WHERE filename = ANY($1::text[])`,
        [requiredMigrations],
      );
      const applied = new Set(migrations.rows.map((row) => row.filename));
      const missing = requiredMigrations.filter((filename) => !applied.has(filename));
      if (missing.length > 0) {
        res.status(503).json({
          success: false,
          error: { code: 'DATABASE_MIGRATIONS_PENDING', message: 'Database setup is incomplete. Apply the latest migrations before signing in.', details: { missing } },
        });
        return;
      }
      res.json({
        success: true,
        data: {
          system: SYSTEM_NAME,
          institution: INSTITUTION_NAME,
          status: 'HEALTHY',
          databaseSchema: requiredMigrations.at(-1),
          timestamp: new Date().toISOString(),
        },
      });
    } catch (err) {
      if ((err as { code?: string })?.code === '42P01') {
        res.status(503).json({
          success: false,
          error: { code: 'DATABASE_MIGRATIONS_PENDING', message: 'Database setup is incomplete. Apply the latest migrations before signing in.' },
        });
        return;
      }
      next(err);
    }
  });

  app.use('/api/v1', enforceMaintenanceMode, trackInFlightOperation);
  app.use('/api/v1/maintenance', maintenanceRouter);
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/users', usersRouter);
  app.use('/api/v1/password-resets', passwordResetsRouter);
  app.use('/api/v1/departments', departmentsRouter);
  app.use('/api/v1/diagnostics', diagnosticsRouter);
  app.use('/api/v1/volunteers', volunteersRouter);
  app.use('/api/v1/batches', batchesRouter);
  app.use('/api/v1/events', eventsRouter);
  app.use('/api/v1/files', filesRouter);
  app.use('/api/v1/attendance', attendanceRouter);
  app.use('/api/v1/convenors', convenorsRouter);
  app.use('/api/v1/eligibility', eligibilityRouter);
  app.use('/api/v1/announcements', announcementsRouter);
  app.use('/api/v1/reports', reportsRouter);
  app.use('/api/v1/settings', settingsRouter);
  app.use('/api/v1/dashboard', dashboardRouter);

  app.use((_req, _res, next) => {
    next(new AppError(404, 'ROUTE_NOT_FOUND', 'API endpoint not found.'));
  });

  app.use(errorMiddleware);
  return app;
}
