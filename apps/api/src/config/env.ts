import dotenv from 'dotenv';
import { existsSync } from 'node:fs';
import path from 'node:path';

const envFileCandidates = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), '../../.env'),
];
const envFile = envFileCandidates.find((candidate) => existsSync(candidate));
dotenv.config(envFile ? { path: envFile } : undefined);

const isProd = process.env.NODE_ENV === 'production';
// Capture whether a real connection string was provided before the development
// fallback is applied. Diagnostics must not mistake localhost for an explicit
// deployment configuration.
const configuredDatabaseUrl = process.env.DATABASE_URL?.trim();

function getRequiredOrDevSecret(name: string, fallback: string): string {
  const val = process.env[name];
  if (val && val.length >= 24) return val;
  if (isProd) {
    throw new Error(`Security configuration error: ${name} must be set (min 24 chars) in production.`);
  }
  return fallback;
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  isProd,
  port: Number(process.env.PORT ?? 4000),
  institutionName: 'Kristu Jayanti University (KJU), Bengaluru' as const,
  clientOrigin: process.env.CLIENT_ORIGIN ?? 'http://localhost:5173',
  databaseUrlConfigured: Boolean(configuredDatabaseUrl),
  databaseUrl: configuredDatabaseUrl || 'postgresql://postgres:postgres@localhost:5432/yrc_sys_2',
  databaseSsl: process.env.DATABASE_SSL === 'true',
  jwtAccessSecret: getRequiredOrDevSecret(
    'JWT_ACCESS_SECRET',
    'dev-only-yrc-kju-access-secret-do-not-use-in-production-2026',
  ),
  jwtRefreshSecret: getRequiredOrDevSecret(
    'JWT_REFRESH_SECRET',
    'dev-only-yrc-kju-refresh-secret-do-not-use-in-production-2026',
  ),
  jwtAccessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN ?? '15m',
  jwtRefreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN ?? '7d',
  cookieSecure: process.env.COOKIE_SECURE === 'true' || isProd,
  uploadDir: process.env.UPLOAD_DIR ?? path.resolve(process.cwd(), 'uploads'),
  maxUploadMb: Number(process.env.MAX_UPLOAD_MB ?? 5),
  storageProvider: process.env.STORAGE_PROVIDER ?? (process.env.NETLIFY || isProd ? 'neon' : 'local'),
  storageBucket: process.env.NEON_STORAGE_BUCKET ?? '',
  storageExpectedBranchId: process.env.NEON_EXPECTED_BRANCH_ID ?? '',
  storageEndpoint: process.env.AWS_ENDPOINT_URL_S3 ?? '',
  storageRegion: process.env.NEON_STORAGE_REGION ?? '',
  storageAccessKeyId: process.env.NEON_STORAGE_ACCESS_KEY_ID ?? '',
  storageSecretAccessKey: process.env.NEON_STORAGE_SECRET_ACCESS_KEY ?? '',
};
