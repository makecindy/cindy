import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { LogEvent } from '../client/DbTransport.js';
import { WorkerThreadTransport } from '../client/WorkerThreadTransport.js';
import {
  beginMigrationStartupSnapshotScope,
  checkMigrationCompatibility,
  clearWorkerMigrationSnapshot,
  createMigrationRuntimeManifest,
  hashMigrationFile,
  listMigrations,
  listPendingMigrations,
  prepareMigrationRuntimeManifest,
  publishWorkerMigrationSnapshot,
  readWorkerMigrationSnapshot,
} from '../migrationRunner.js';
import { detectSchemaDriftInDir } from '../schemaDriftCore.js';
import { createWorkerDatabase } from '../worker/runtime.js';
import { buildDbWorkerBundle } from './dbWorkerTestUtils.js';

function createFixtureDir(tempDirs: string[], withScript = true): {
  root: string;
  drizzleDir: string;
  dbPath: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-migration-snapshot-'));
  tempDirs.push(root);
  const drizzleDir = path.join(root, 'drizzle');
  const scriptsDir = path.join(drizzleDir, 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(
    path.join(drizzleDir, '0000_init.sql'),
    'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);\n',
    'utf-8',
  );
  fs.writeFileSync(
    path.join(drizzleDir, '0001_second.sql'),
    'CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL);\n',
    'utf-8',
  );
  if (withScript) {
    fs.writeFileSync(
      path.join(scriptsDir, '0001_second.ts'),
      'module.exports = { run() {} };\n',
      'utf-8',
    );
  }
  const dbPath = path.join(root, 'test.db');
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);
      CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
    `);
    db.prepare("INSERT INTO migration_meta (key, value) VALUES ('schema_version', '1')").run();
    const insert = db.prepare(
      'INSERT INTO migration_history (seq, file_name, content_hash, applied_at) VALUES (?, ?, ?, ?)',
    );
    insert.run(0, '0000_init.sql', hashMigrationFile(path.join(drizzleDir, '0000_init.sql')), 1);
    insert.run(1, '0001_second.sql', hashMigrationFile(path.join(drizzleDir, '0001_second.sql')), 1);
  } finally {
    db.close();
  }
  return { root, drizzleDir, dbPath };
}

describe('cold-start migration scan and hash deduplication', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    clearWorkerMigrationSnapshot();
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('filters pending migrations by seq before touching scripts directory', () => {
    const { drizzleDir } = createFixtureDir(tempDirs);
    const existsSpy = vi.spyOn(fs, 'existsSync');
    const readdirSpy = vi.spyOn(fs, 'readdirSync');

    expect(listPendingMigrations(drizzleDir, 1)).toEqual([]);
    expect(existsSpy).not.toHaveBeenCalled();
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    readdirSpy.mockClear();
    const pending = listPendingMigrations(drizzleDir, 0);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.fileName).toBe('0001_second.sql');
    expect(pending[0]?.tsScriptPath).toBe(path.join(drizzleDir, 'scripts', '0001_second.ts'));
    expect(existsSpy).not.toHaveBeenCalled();
    expect(readdirSpy).toHaveBeenCalledTimes(2);
  });

  it('scans scripts directory once in listMigrations and reads SQL once across startup scope and worker handoff', () => {
    const { drizzleDir, dbPath } = createFixtureDir(tempDirs);
    expect(listMigrations(drizzleDir)).toHaveLength(2);

    const db = new Database(dbPath);
    const scope = beginMigrationStartupSnapshotScope();
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      prepareMigrationRuntimeManifest(dbPath, drizzleDir, 1);
      const sqlReadsAfterPass1 = readSpy.mock.calls.filter(
        ([target]) => typeof target === 'string' && target.endsWith('.sql'),
      ).length;
      expect(sqlReadsAfterPass1).toBe(2);

      const drift = detectSchemaDriftInDir(db, drizzleDir);
      expect(drift).toEqual({ status: 'clean', entries: [] });
      const sqlReadsAfterPass2 = readSpy.mock.calls.filter(
        ([target]) => typeof target === 'string' && target.endsWith('.sql'),
      ).length;
      expect(sqlReadsAfterPass2).toBe(2);

      const captured = scope.scope.get(path.resolve(drizzleDir));
      expect(captured).toBeDefined();
      publishWorkerMigrationSnapshot(captured!, dbPath, true);
    } finally {
      scope.restore();
      db.close();
    }

    const logs: LogEvent[] = [];
    const workerDb = createWorkerDatabase(
      Database,
      { userId: 'test-user', dbPath, drizzleDir },
      { postLog: (event) => logs.push(event), postVecStatus: () => {} },
    );
    try {
      const sqlReadsAfterPass3 = readSpy.mock.calls.filter(
        ([target]) => typeof target === 'string' && target.endsWith('.sql'),
      ).length;
      expect(sqlReadsAfterPass3).toBe(2);
      expect(
        logs.find((event) => (event.payload as { event?: string }).event === 'dbWorker.schemaDrift')
          ?.payload,
      ).toMatchObject({ status: 'clean', entryCount: 0 });
    } finally {
      workerDb.close();
    }
  });

  it('hashes each SQL file only once inside checkMigrationCompatibility', () => {
    const { drizzleDir, dbPath } = createFixtureDir(tempDirs);
    prepareMigrationRuntimeManifest(dbPath, drizzleDir, 1);

    const db = new Database(dbPath);
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      const report = checkMigrationCompatibility(db, drizzleDir, dbPath);
      expect(report.compatible).toBe(true);
      const sqlReads = readSpy.mock.calls.filter(
        ([target]) => typeof target === 'string' && target.endsWith('.sql'),
      );
      expect(sqlReads).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it('invalidates worker snapshot on directory change, mismatched dbPath, or expired dev TTL', () => {
    const { drizzleDir, dbPath, root } = createFixtureDir(tempDirs);
    const scope = beginMigrationStartupSnapshotScope();
    try {
      prepareMigrationRuntimeManifest(dbPath, drizzleDir, 1);
      const captured = scope.scope.get(path.resolve(drizzleDir))!;
      publishWorkerMigrationSnapshot(captured, dbPath, false);

      expect(readWorkerMigrationSnapshot(drizzleDir, dbPath, ['0000_init.sql', '0001_second.sql'])).not.toBeNull();
      expect(readWorkerMigrationSnapshot(drizzleDir, path.join(root, 'other.db'))).toBeNull();
      expect(readWorkerMigrationSnapshot(drizzleDir, dbPath, ['0000_init.sql'])).toBeNull();

      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
      expect(readWorkerMigrationSnapshot(drizzleDir, dbPath)).toBeNull();

      vi.restoreAllMocks();
      publishWorkerMigrationSnapshot(captured, dbPath, true);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
      expect(readWorkerMigrationSnapshot(drizzleDir, dbPath)).not.toBeNull();

      vi.restoreAllMocks();
      fs.rmSync(path.join(drizzleDir, '0001_second.sql'));
      expect(readWorkerMigrationSnapshot(drizzleDir, dbPath, ['0000_init.sql'])).toBeNull();
    } finally {
      scope.restore();
    }
  });

  it('invalidates snapshots when an existing SQL file is rewritten in place without changing filenames or directory mtime', () => {
    const { drizzleDir, dbPath } = createFixtureDir(tempDirs);
    const targetSqlPath = path.join(drizzleDir, '0001_second.sql');
    const initialDirMtimeMs = fs.statSync(drizzleDir).mtimeMs;
    const initialFileStat = fs.statSync(targetSqlPath);
    const db = new Database(dbPath);
    const scope = beginMigrationStartupSnapshotScope();
    try {
      prepareMigrationRuntimeManifest(dbPath, drizzleDir, 1);
      const captured = scope.scope.get(path.resolve(drizzleDir))!;
      publishWorkerMigrationSnapshot(captured, dbPath, false);

      fs.writeFileSync(
        targetSqlPath,
        'CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);\n',
        'utf-8',
      );
      const bumpedTime = new Date(initialFileStat.mtimeMs + 2_000);
      fs.utimesSync(targetSqlPath, bumpedTime, bumpedTime);
      expect(fs.statSync(drizzleDir).mtimeMs).toBe(initialDirMtimeMs);

      expect(
        readWorkerMigrationSnapshot(drizzleDir, dbPath, ['0000_init.sql', '0001_second.sql']),
      ).toBeNull();

      publishWorkerMigrationSnapshot(captured, dbPath, true);
      expect(
        readWorkerMigrationSnapshot(drizzleDir, dbPath, ['0000_init.sql', '0001_second.sql']),
      ).toBeNull();

      const drift = detectSchemaDriftInDir(db, drizzleDir);
      expect(drift.status).toBe('drifted');
      expect(drift.entries).toEqual([
        expect.objectContaining({
          seq: 1,
          fileName: '0001_second.sql',
          kind: 'drifted',
          currentHash: hashMigrationFile(targetSqlPath),
        }),
      ]);

      const workerLogs: LogEvent[] = [];
      const workerDb = createWorkerDatabase(
        Database,
        { userId: 'test-user', dbPath, drizzleDir },
        { postLog: (event) => workerLogs.push(event), postVecStatus: () => {} },
      );
      try {
        expect(
          workerLogs.find((event) => (event.payload as { event?: string }).event === 'dbWorker.schemaDrift')
            ?.payload,
        ).toMatchObject({ status: 'drifted', entryCount: 1 });
      } finally {
        workerDb.close();
      }
    } finally {
      scope.restore();
      db.close();
    }
  });

  it('invalidates snapshots when SQL file size changes with preserved mtime or companion script changes in place', () => {
    const { drizzleDir, dbPath } = createFixtureDir(tempDirs);
    const targetSqlPath = path.join(drizzleDir, '0001_second.sql');
    const targetScriptPath = path.join(drizzleDir, 'scripts', '0001_second.ts');
    const scope = beginMigrationStartupSnapshotScope();
    try {
      prepareMigrationRuntimeManifest(dbPath, drizzleDir, 1);
      const initialSqlStat = fs.statSync(targetSqlPath);
      const initialDirMtimeMs = fs.statSync(drizzleDir).mtimeMs;
      const captured = scope.scope.get(path.resolve(drizzleDir))!;
      publishWorkerMigrationSnapshot(captured, dbPath, false);

      fs.writeFileSync(
        targetSqlPath,
        'CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL, note TEXT);\n',
        'utf-8',
      );
      fs.utimesSync(targetSqlPath, initialSqlStat.atime, initialSqlStat.mtime);
      expect(fs.statSync(drizzleDir).mtimeMs).toBe(initialDirMtimeMs);
      expect(
        readWorkerMigrationSnapshot(drizzleDir, dbPath, ['0000_init.sql', '0001_second.sql']),
      ).toBeNull();

      const beforeScriptEdit = createMigrationRuntimeManifest(drizzleDir);
      const initialScriptStat = fs.statSync(targetScriptPath);
      fs.writeFileSync(
        targetScriptPath,
        'module.exports = { run() { return 1; } };\n',
        'utf-8',
      );
      const bumpedScriptTime = new Date(initialScriptStat.mtimeMs + 2_000);
      fs.utimesSync(targetScriptPath, bumpedScriptTime, bumpedScriptTime);

      const afterScriptEdit = createMigrationRuntimeManifest(drizzleDir);
      expect(afterScriptEdit.migrations[1]?.scriptHash).toBe(hashMigrationFile(targetScriptPath));
      expect(afterScriptEdit.migrations[1]?.scriptHash).not.toBe(
        beforeScriptEdit.migrations[1]?.scriptHash,
      );
    } finally {
      scope.restore();
    }
  });

  it('reports missing and unreadable SQL files accurately without existsSync when uncached', () => {
    const { drizzleDir, dbPath } = createFixtureDir(tempDirs);
    fs.rmSync(path.join(drizzleDir, '0001_second.sql'));
    fs.rmSync(path.join(drizzleDir, '0000_init.sql'));
    fs.mkdirSync(path.join(drizzleDir, '0000_init.sql'));

    const db = new Database(dbPath);
    const existsSpy = vi.spyOn(fs, 'existsSync');
    const warnings: Array<{ kind: string; fileName?: string }> = [];
    try {
      const report = detectSchemaDriftInDir(db, drizzleDir, (warning) => {
        warnings.push({
          kind: warning.kind,
          fileName: warning.kind === 'hashFailed' ? warning.fileName : undefined,
        });
      });
      expect(existsSpy).not.toHaveBeenCalled();
      expect(report.status).toBe('drifted');
      expect(report.entries).toEqual([
        expect.objectContaining({ seq: 1, fileName: '0001_second.sql', kind: 'missing' }),
      ]);
      expect(warnings).toEqual([{ kind: 'hashFailed', fileName: '0000_init.sql' }]);
    } finally {
      db.close();
    }
  });
});

describe('cross-thread worker migration snapshot handoff', () => {
  let bundleDir: string;
  let workerScriptPath: string;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-worker-snapshot-bundle-'));
    workerScriptPath = await buildDbWorkerBundle(path.join(bundleDir, 'build'));
  });

  afterAll(() => {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  });

  afterEach(() => {
    clearWorkerMigrationSnapshot();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes published snapshot via worker_threads environment data to bundled dbWorker', async () => {
    const { drizzleDir, dbPath } = createFixtureDir(tempDirs);
    const scope = beginMigrationStartupSnapshotScope();
    try {
      prepareMigrationRuntimeManifest(dbPath, drizzleDir, 1);
      const captured = scope.scope.get(path.resolve(drizzleDir))!;
      publishWorkerMigrationSnapshot(captured, dbPath, true);
    } finally {
      scope.restore();
    }

    const logs: LogEvent[] = [];
    const transport = new WorkerThreadTransport({
      userId: 'test-user',
      dbPath,
      drizzleDir,
      workerScriptPath,
      betterSqliteModulePath: require.resolve('better-sqlite3'),
    });
    transport.on('log', (event) => logs.push(event));

    try {
      await transport.send('query', { sql: 'SELECT 1 AS ok' });
    } finally {
      await transport.close();
    }

    expect(
      logs.find((event) => (event.payload as { event?: string }).event === 'dbWorker.schemaDrift')
        ?.payload,
    ).toMatchObject({ status: 'clean', entryCount: 0 });
  });
});
