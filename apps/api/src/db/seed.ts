import path from 'node:path';
import { getDb, type DbPool } from './client.js';
import { runMigrations } from './migrate.js';
import { hashPassword } from '../utils/crypto.js';

export async function seedInstitution(db: DbPool): Promise<{ adminSeedState: 'created' | 'preserved' | 'password-reset' }> {
  await runMigrations(db);

  const isTest = process.env.NODE_ENV === 'test';
  const adminEmail = isTest ? 'admin.test@example.invalid' : process.env.SEED_SUPER_ADMIN_EMAIL ?? '';
  const adminPassword = isTest ? 'test-only-password-123' : process.env.SEED_SUPER_ADMIN_PASSWORD ?? '';
  const adminName = isTest ? 'Test YRC Institutional Coordinator' : process.env.SEED_SUPER_ADMIN_NAME ?? 'Dr. YRC Institutional Coordinator';
  const resetExistingAdminPassword = process.env.SEED_SUPER_ADMIN_RESET_PASSWORD === 'true';
  if (!adminEmail || !adminPassword) {
    throw new Error('Set SEED_SUPER_ADMIN_EMAIL and SEED_SUPER_ADMIN_PASSWORD before running db:seed.');
  }
  if (!isTest && adminPassword.length < 12) {
    throw new Error('SEED_SUPER_ADMIN_PASSWORD must be at least 12 characters.');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) {
    throw new Error('SEED_SUPER_ADMIN_EMAIL must be a valid email address.');
  }

  let adminSeedState: 'created' | 'preserved' | 'password-reset' = 'created';
  await db.withTransaction(async (tx) => {
    const roleRes = await tx.query<{ id: string }>(
      `SELECT id FROM roles WHERE code = 'SUPER_ADMIN' LIMIT 1`,
    );
    const superAdminRoleId = roleRes.rows[0]?.id;
    if (!superAdminRoleId) {
      throw new Error('SUPER_ADMIN role not found. Ensure core migrations have run.');
    }

    const existingUser = await tx.query<{ id: string; role_code: string; status: string }>(
      `SELECT u.id, r.code AS role_code, u.status
       FROM users u JOIN roles r ON r.id = u.role_id
       WHERE LOWER(u.email) = LOWER($1) LIMIT 1`,
      [adminEmail],
    );

    let adminId = existingUser.rows[0]?.id;
    if (adminId && existingUser.rows[0].role_code !== 'SUPER_ADMIN') {
      throw new Error('SEED_SUPER_ADMIN_EMAIL belongs to a non-super-admin account. Choose the intended admin email.');
    }
    if (adminId && existingUser.rows[0].status !== 'ACTIVE' && !resetExistingAdminPassword) {
      throw new Error('The existing seeded Super Admin is inactive. Use the one-time SEED_SUPER_ADMIN_RESET_PASSWORD recovery flow to restore access.');
    }
    if (!adminId) {
      const passwordHash = await hashPassword(adminPassword);
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, full_name, role_id, status)
         VALUES ($1, $2, $3, $4, 'ACTIVE')
         RETURNING id`,
        [adminEmail.toLowerCase(), passwordHash, adminName, superAdminRoleId],
      );
      adminId = inserted.rows[0].id;
      adminSeedState = 'created';
    } else if (resetExistingAdminPassword) {
      const passwordHash = await hashPassword(adminPassword);
      await tx.query(
        `UPDATE users
         SET password_hash = $1, status = 'ACTIVE', token_version = token_version + 1, updated_at = NOW()
         WHERE id = $2`,
        [passwordHash, adminId],
      );
      adminSeedState = 'password-reset';
    } else {
      adminSeedState = 'preserved';
    }

    // Seed KJU academic departments only if none exist yet. Migration 003
    // creates the complete university directory for both fresh and existing DBs.
    const deptCount = await tx.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM departments`);
    if (Number(deptCount.rows[0].count) === 0) {
      const kjuDepts = [
        ['COMM', 'Department of Commerce', ''],
        ['PAF', 'Department of Professional Accounting & Finance', ''],
        ['MGMT', 'Department of Management', ''],
        ['PMS', 'Department of Professional Management Studies', ''],
        ['HUM', 'Humanities', ''],
        ['LS', 'Department of Life Sciences', ''],
        ['FS', 'Department of Forensic Science', ''],
        ['PHY', 'Department of Physical Sciences', ''],
        ['CA', 'Department of Computer Applications', ''],
        ['CSTD', 'Department of Computational Studies', ''],
        ['LAW', 'Department of Law', ''],
      ];
      for (const [code, name, description] of kjuDepts) {
        await tx.query(
          `INSERT INTO departments (code, name, description, status, created_by)
           VALUES ($1, $2, $3, 'ACTIVE', $4)
           ON CONFLICT (code) DO NOTHING`,
          [code, name, description, adminId],
        );
      }
    }

    // Seed initial academic batches (2026 & 2027) only if none exist yet
    const batchCount = await tx.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM academic_batches`);
    if (Number(batchCount.rows[0].count) === 0) {
      const semRes = await tx.query<{ id: string; semester_number: number }>(
        `SELECT id, semester_number FROM semesters ORDER BY semester_number ASC`,
      );
      const semMap = new Map(semRes.rows.map((s) => [s.semester_number, s.id]));

      const batches = [
        { code: '2026', name: '2026 Admission Batch', start: 2026, end: 2029, currentSem: 3 },
        { code: '2027', name: '2027 Admission Batch', start: 2027, end: 2030, currentSem: 1 },
      ];

      for (const b of batches) {
        const bRes = await tx.query<{ id: string }>(
          `INSERT INTO academic_batches (batch_code, name, start_year, end_year, status, created_by)
           VALUES ($1, $2, $3, $4, 'ACTIVE', $5)
           RETURNING id`,
          [b.code, b.name, b.start, b.end, adminId],
        );
        const batchId = bRes.rows[0].id;

        for (let num = 1; num <= 6; num++) {
          const semId = semMap.get(num);
          if (!semId) continue;
          const isCurrent = num === b.currentSem;
          const status = num < b.currentSem ? 'COMPLETED' : isCurrent ? 'ACTIVE' : 'UPCOMING';
          const acadYearStart = b.start + Math.floor((num - 1) / 2);
          const slot = await tx.query<{ id: string }>(
            `INSERT INTO batch_semesters (batch_id, semester_id, academic_year, is_current, status)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id`,
            [batchId, semId, `${acadYearStart}-${acadYearStart + 1}`, isCurrent, status],
          );
          await tx.query(
            `INSERT INTO credit_requirements (
               name, batch_id, semester_id, batch_semester_id,
               min_approved_activities, require_icrc_certificate, is_default, is_active, created_by
             ) VALUES ($1, $2, $3, $4, 0, FALSE, TRUE, FALSE, $5)
             ON CONFLICT (batch_semester_id) DO NOTHING`,
            [`${b.name} · Semester ${num} Activity Requirements`, batchId, semId, slot.rows[0].id, adminId],
          );
        }
      }
    }
  });
  return { adminSeedState };
}

if (process.argv[1] && path.parse(process.argv[1]).name === 'seed') {
  const db = getDb();
  seedInstitution(db)
    .then(({ adminSeedState }) => {
      console.log('Seeded Kristu Jayanti University (KJU) YRC SYS 2.0 institutional baseline.');
      console.log(`Super Admin account ${adminSeedState}; password ${adminSeedState === 'password-reset' || adminSeedState === 'created' ? 'set from SEED_SUPER_ADMIN_PASSWORD' : 'preserved'}.`);
    })
    .catch((err) => {
      console.error('Seed failed:', err);
      process.exitCode = 1;
    })
    .finally(() => db.close());
}
