import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

describe('database cleanup and upgrade startup order', () => {
  it('derives both the cleanup database path and request owner from the same user id', () => {
    const source = readFileSync(path.resolve(__dirname, '..', 'index.ts'), 'utf8');
    const pathBinding = source.indexOf('filePath = dbPath(userId)');
    const cleanup = source.indexOf('? await runSlimming({', pathBinding);
    const cleanupBlock = source.slice(cleanup, source.indexOf('})', cleanup) + 2);

    expect(pathBinding).toBeGreaterThanOrEqual(0);
    expect(cleanup).toBeGreaterThan(pathBinding);
    expect(cleanupBlock).toContain('dbFilePath: filePath');
    expect(cleanupBlock).toContain('ownerId: userId');
  });

  it('finishes cleanup recovery before opening the database for migration', () => {
    const source = readFileSync(path.resolve(__dirname, '..', 'index.ts'), 'utf8');
    const cleanup = source.indexOf('maintenance = runSlimming');
    const recoveryGuard = source.indexOf('if (!maintenance.originalDatabaseReady)', cleanup);
    const firstOpen = source.indexOf('await openWithStartupRetry(filePath');
    const backupRestore = source.indexOf('tryRestoreWithFallback(filePath', recoveryGuard);
    const schemaStartup = source.indexOf(
      'const schemaStartup = await runSchemaStartupPolicy',
      firstOpen,
    );
    const migration = source.indexOf(
      'runMigrations: () => whileAvailable(() => runMigrations(db, filePath,',
      schemaStartup,
    );

    expect(cleanup).toBeGreaterThanOrEqual(0);
    expect(recoveryGuard).toBeGreaterThan(cleanup);
    expect(firstOpen).toBeGreaterThan(recoveryGuard);
    expect(backupRestore).toBeGreaterThan(firstOpen);
    expect(schemaStartup).toBeGreaterThan(backupRestore);
    expect(migration).toBeGreaterThan(schemaStartup);
  });
});
