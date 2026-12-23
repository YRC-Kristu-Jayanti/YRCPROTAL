import { getDb } from './client.js';
import { getMigrationsDir, runWorkflowReleaseMigrations, TargetedMigrationRefusedError } from './migrate.js';

export async function runWorkflowReleaseCommand(
  db: Parameters<typeof runWorkflowReleaseMigrations>[0],
  args: string[],
  migrationsDir = getMigrationsDir(),
): Promise<string[]> {
  if (!args.includes('--confirm-workflow-release')) {
    throw new TargetedMigrationRefusedError('Refusing to run without --confirm-workflow-release after independently verifying the target database and backup.');
  }
  return runWorkflowReleaseMigrations(db, migrationsDir);
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/migrate-workflow-release.ts')) {
  const db = getDb();
  try {
    const applied = await runWorkflowReleaseCommand(db, process.argv.slice(2));
    console.log(`Targeted workflow migration result: ${applied.length ? applied.join(', ') : 'all listed migrations already applied'}`);
  } catch (error) {
    console.error(`Targeted workflow migration refused or failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}
