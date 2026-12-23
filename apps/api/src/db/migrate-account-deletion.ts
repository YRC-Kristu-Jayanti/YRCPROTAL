import { getDb } from './client.js';
import { getMigrationsDir, runAccountDeletionMigration, TargetedMigrationRefusedError } from './migrate.js';

export async function runTargetedMigrationCommand(
  db: Parameters<typeof runAccountDeletionMigration>[0],
  args: string[],
  migrationsDir = getMigrationsDir(),
): Promise<void> {
  if (!args.includes('--confirm-production')) {
    throw new TargetedMigrationRefusedError(
      'Refusing to run without --confirm-production after independently verifying the Neon project, branch, and database.',
    );
  }
  await runAccountDeletionMigration(db, migrationsDir);
}

if (process.argv[1] && process.argv[1].replaceAll('\\', '/').endsWith('/migrate-account-deletion.ts')) {
  const db = getDb();
  try {
    await runTargetedMigrationCommand(db, process.argv.slice(2));
    console.log('Applied targeted migration: 019_preserve_history_on_account_deletion.sql');
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown migration error.';
    console.error(`Targeted migration 019 refused or failed: ${message}`);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}
