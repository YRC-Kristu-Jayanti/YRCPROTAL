import type { Request } from 'express';
import type {
  MaintenanceAdminConfig,
  MaintenancePublicStatus,
} from '@yrc/shared';
import type { DbClient, DbPool } from '../db/client.js';
import { recordAuditLog } from '../utils/audit.js';
import { AppError } from '../utils/errors.js';

interface MaintenanceRow {
  is_enabled: boolean;
  headline: string;
  description: string;
  footer: string;
  maintenance_reason: string | null;
  expected_return_at: Date | string | null;
  enabled_by: string | null;
  enabled_at: Date | string | null;
  disabled_by: string | null;
  disabled_at: Date | string | null;
  updated_by: string | null;
  updated_at: Date | string;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return new Date(value).toISOString();
}

export class MaintenanceStateUnavailableError extends AppError {
  constructor(cause?: unknown) {
    super(
      503,
      'MAINTENANCE_STATE_UNAVAILABLE',
      'System maintenance state could not be verified. Access is temporarily restricted for safety.',
    );
    if (cause instanceof Error) {
      this.cause = cause;
    }
  }
}

export function createMaintenanceBlockedError(status: MaintenancePublicStatus): AppError {
  return new AppError(
    503,
    'MAINTENANCE_MODE_ACTIVE',
    status.headline,
    { maintenance: status },
  );
}

/**
 * Reads public maintenance status from PostgreSQL.
 * Fails closed: if the database query fails or the configuration row is absent,
 * throws MaintenanceStateUnavailableError rather than assuming maintenance is off.
 */
export async function getPublicMaintenanceStatus(db: DbClient): Promise<MaintenancePublicStatus> {
  let res;
  try {
    res = await db.query<MaintenanceRow>(
      `SELECT is_enabled, headline, description, footer, expected_return_at
       FROM maintenance_mode_config
       WHERE id = TRUE
       LIMIT 1`,
    );
  } catch (err) {
    throw new MaintenanceStateUnavailableError(err);
  }

  const row = res.rows[0];
  if (!row) {
    throw new MaintenanceStateUnavailableError();
  }

  return {
    isEnabled: Boolean(row.is_enabled),
    headline: row.headline,
    description: row.description,
    footer: row.footer,
    expectedReturnAt: toIso(row.expected_return_at),
  };
}

export async function getAdminMaintenanceConfig(db: DbClient): Promise<MaintenanceAdminConfig> {
  const [configRes, auditRes] = await Promise.all([
    db.query<
      MaintenanceRow & {
        enabled_by_name: string | null;
        enabled_by_email: string | null;
        disabled_by_name: string | null;
        disabled_by_email: string | null;
        updated_by_name: string | null;
        updated_by_email: string | null;
      }
    >(
      `SELECT m.*,
              eb.full_name AS enabled_by_name, eb.email AS enabled_by_email,
              dbu.full_name AS disabled_by_name, dbu.email AS disabled_by_email,
              ub.full_name AS updated_by_name, ub.email AS updated_by_email
       FROM maintenance_mode_config m
       LEFT JOIN users eb ON eb.id = m.enabled_by
       LEFT JOIN users dbu ON dbu.id = m.disabled_by
       LEFT JOIN users ub ON ub.id = m.updated_by
       WHERE m.id = TRUE
       LIMIT 1`,
    ),
    db.query<{
      id: string;
      action: string;
      metadata_json: Record<string, unknown>;
      created_at: Date | string;
      actor_name: string | null;
      actor_email: string | null;
    }>(
      `SELECT al.id, al.action, al.metadata_json, al.created_at,
              u.full_name AS actor_name, u.email AS actor_email
       FROM audit_logs al
       LEFT JOIN users u ON u.id = al.actor_user_id
       WHERE al.entity_type = 'maintenance_mode'
       ORDER BY al.created_at DESC
       LIMIT 15`,
    ),
  ]);

  const row = configRes.rows[0];
  if (!row) {
    throw new MaintenanceStateUnavailableError();
  }

  return {
    isEnabled: Boolean(row.is_enabled),
    headline: row.headline,
    description: row.description,
    footer: row.footer,
    maintenanceReason: row.maintenance_reason ?? null,
    expectedReturnAt: toIso(row.expected_return_at),
    enabledBy: row.enabled_by
      ? { id: row.enabled_by, fullName: row.enabled_by_name ?? 'Super Admin', email: row.enabled_by_email ?? '' }
      : null,
    enabledAt: toIso(row.enabled_at),
    disabledBy: row.disabled_by
      ? { id: row.disabled_by, fullName: row.disabled_by_name ?? 'Super Admin', email: row.disabled_by_email ?? '' }
      : null,
    disabledAt: toIso(row.disabled_at),
    updatedBy: row.updated_by
      ? { id: row.updated_by, fullName: row.updated_by_name ?? 'Super Admin', email: row.updated_by_email ?? '' }
      : null,
    updatedAt: toIso(row.updated_at) ?? new Date().toISOString(),
    recentAuditLogs: auditRes.rows.map((a) => ({
      id: a.id,
      action: a.action,
      actorName: a.actor_name,
      actorEmail: a.actor_email,
      metadata: a.metadata_json ?? {},
      createdAt: toIso(a.created_at) ?? new Date().toISOString(),
    })),
  };
}

export async function updateMaintenanceConfig(
  db: DbPool,
  actorUserId: string,
  input: {
    headline: string;
    description: string;
    footer: string;
    maintenanceReason?: string | null;
    expectedReturnAt?: string | null;
  },
  req?: Request,
): Promise<MaintenanceAdminConfig> {
  await db.withTransaction(async (tx) => {
    const lockRes = await tx.query<{ id: boolean }>(
      `SELECT id FROM maintenance_mode_config WHERE id = TRUE FOR UPDATE`,
    );
    if (!lockRes.rows[0]) throw new MaintenanceStateUnavailableError();

    await tx.query(
      `UPDATE maintenance_mode_config
       SET headline = $1,
           description = $2,
           footer = $3,
           maintenance_reason = $4,
           expected_return_at = $5::timestamptz,
           updated_by = $6,
           updated_at = NOW()
       WHERE id = TRUE`,
      [
        input.headline,
        input.description,
        input.footer,
        input.maintenanceReason ?? null,
        input.expectedReturnAt ?? null,
        actorUserId,
      ],
    );

    await recordAuditLog(tx, {
      actorUserId,
      action: 'MAINTENANCE_CONFIG_UPDATED',
      entityType: 'maintenance_mode',
      entityId: 'global',
      metadata: {
        headline: input.headline,
        footer: input.footer,
        maintenanceReason: input.maintenanceReason ?? null,
        expectedReturnAt: input.expectedReturnAt ?? null,
      },
      req,
    });
  });

  return getAdminMaintenanceConfig(db);
}

export async function enableMaintenanceMode(
  db: DbPool,
  actorUserId: string,
  input: {
    headline?: string;
    description?: string;
    footer?: string;
    maintenanceReason?: string | null;
    expectedReturnAt?: string | null;
  },
  req?: Request,
): Promise<MaintenanceAdminConfig> {
  await db.withTransaction(async (tx) => {
    const current = await tx.query<MaintenanceRow>(
      `SELECT * FROM maintenance_mode_config WHERE id = TRUE FOR UPDATE`,
    );
    const row = current.rows[0];
    if (!row) throw new MaintenanceStateUnavailableError();

    const nextHeadline = input.headline ?? row.headline;
    const nextDescription = input.description ?? row.description;
    const nextFooter = input.footer ?? row.footer;
    const nextReason =
      input.maintenanceReason !== undefined ? input.maintenanceReason : row.maintenance_reason;
    const nextReturnAt =
      input.expectedReturnAt !== undefined
        ? input.expectedReturnAt
        : toIso(row.expected_return_at);

    await tx.query(
      `UPDATE maintenance_mode_config
       SET is_enabled = TRUE,
           headline = $1,
           description = $2,
           footer = $3,
           maintenance_reason = $4,
           expected_return_at = $5::timestamptz,
           enabled_by = $6,
           enabled_at = NOW(),
           updated_by = $6,
           updated_at = NOW()
       WHERE id = TRUE`,
      [nextHeadline, nextDescription, nextFooter, nextReason, nextReturnAt, actorUserId],
    );

    await recordAuditLog(tx, {
      actorUserId,
      action: 'MAINTENANCE_MODE_ENABLED',
      entityType: 'maintenance_mode',
      entityId: 'global',
      metadata: {
        headline: nextHeadline,
        maintenanceReason: nextReason,
        expectedReturnAt: nextReturnAt,
      },
      req,
    });
  });

  return getAdminMaintenanceConfig(db);
}

export async function disableMaintenanceMode(
  db: DbPool,
  actorUserId: string,
  req?: Request,
): Promise<MaintenanceAdminConfig> {
  await db.withTransaction(async (tx) => {
    const current = await tx.query<{ id: boolean; is_enabled: boolean }>(
      `SELECT id, is_enabled FROM maintenance_mode_config WHERE id = TRUE FOR UPDATE`,
    );
    if (!current.rows[0]) throw new MaintenanceStateUnavailableError();

    await tx.query(
      `UPDATE maintenance_mode_config
       SET is_enabled = FALSE,
           disabled_by = $1,
           disabled_at = NOW(),
           updated_by = $1,
           updated_at = NOW()
       WHERE id = TRUE`,
      [actorUserId],
    );

    await recordAuditLog(tx, {
      actorUserId,
      action: 'MAINTENANCE_MODE_DISABLED',
      entityType: 'maintenance_mode',
      entityId: 'global',
      metadata: { previouslyEnabled: current.rows[0].is_enabled },
      req,
    });
  });

  return getAdminMaintenanceConfig(db);
}
