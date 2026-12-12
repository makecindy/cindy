import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDbClient } from '../client/DbClient.js';
import type { LogEvent } from '../client/DbTransport.js';
import { WorkerThreadTransport } from '../client/WorkerThreadTransport.js';
import { queryOne } from '../worker/opHandlers/query.js';
import {
  createWorkerOptimizeController,
  WORKER_OPTIMIZE_INITIAL_DELAY_MS,
  WORKER_OPTIMIZE_INTERVAL_MS,
  WORKER_OPTIMIZE_STARTUP_MASK,
} from '../worker/runtime.js';
import { clearStatementCache, getStatementCacheStats } from '../worker/statementCache.js';
import { buildDbWorkerBundle, createMigratedSmokeDb } from './dbWorkerTestUtils.js';

describe('worker PRAGMA optimize controller', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('runs idle startup optimize=0x10002, periodic optimize, and pre-close optimize', async () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
      queryOne(db, { sql: 'SELECT id FROM items WHERE id = ?', params: [1] });
      expect(getStatementCacheStats(db).stmtCount).toBe(1);

      const pragmaSpy = vi.spyOn(db, 'pragma');
      const logs: LogEvent[] = [];
      const controller = createWorkerOptimizeController(db, {
        postLog: (event) => logs.push(event),
      });

      controller.start();
      expect(pragmaSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(WORKER_OPTIMIZE_INITIAL_DELAY_MS);
      expect(pragmaSpy).toHaveBeenCalledTimes(1);
      expect(pragmaSpy).toHaveBeenNthCalledWith(1, `optimize=${WORKER_OPTIMIZE_STARTUP_MASK}`);
      expect(getStatementCacheStats(db).stmtCount).toBe(0);

      await vi.advanceTimersByTimeAsync(WORKER_OPTIMIZE_INTERVAL_MS);
      expect(pragmaSpy).toHaveBeenCalledTimes(2);
      expect(pragmaSpy).toHaveBeenNthCalledWith(2, 'optimize');

      controller.runBeforeClose();
      expect(pragmaSpy).toHaveBeenCalledTimes(3);
      expect(pragmaSpy).toHaveBeenNthCalledWith(3, 'optimize');
      expect(vi.getTimerCount()).toBe(0);

      expect(
        logs.map((event) => (event.payload as { event?: string; mask?: unknown })),
      ).toEqual([
        expect.objectContaining({ event: 'dbWorker.optimize.ok', mask: WORKER_OPTIMIZE_STARTUP_MASK }),
        expect.objectContaining({ event: 'dbWorker.optimize.ok', mask: 'default' }),
        expect.objectContaining({ event: 'dbWorker.optimize.ok', mask: 'default' }),
      ]);
    } finally {
      clearStatementCache(db);
      db.close();
    }
  });

  it('stops timers and reports corruption without crashing when optimize hits SQLITE_CORRUPT', async () => {
    const db = new Database(':memory:');
    try {
      const corruption = Object.assign(new Error('database disk image is malformed'), {
        code: 'SQLITE_CORRUPT',
      });
      vi.spyOn(db, 'pragma').mockImplementation(() => {
        throw corruption;
      });
      const onCorruption = vi.fn();
      const logs: LogEvent[] = [];
      const controller = createWorkerOptimizeController(
        db,
        { postLog: (event) => logs.push(event) },
        { onCorruption },
      );

      controller.start();
      await vi.advanceTimersByTimeAsync(WORKER_OPTIMIZE_INITIAL_DELAY_MS);
      expect(onCorruption).toHaveBeenCalledWith(corruption);
      expect(vi.getTimerCount()).toBe(0);
      expect(logs[0]?.payload).toMatchObject({
        event: 'dbWorker.optimize.failed',
        mask: WORKER_OPTIMIZE_STARTUP_MASK,
      });
    } finally {
      db.close();
    }
  });

  it('skips optimize when quarantined as corrupt, in a transaction, or closed', async () => {
    const db = new Database(':memory:');
    try {
      let corrupt = true;
      const pragmaSpy = vi.spyOn(db, 'pragma');
      const controller = createWorkerOptimizeController(
        db,
        { postLog: () => {} },
        { isCorrupt: () => corrupt },
      );

      controller.start();
      await vi.advanceTimersByTimeAsync(WORKER_OPTIMIZE_INITIAL_DELAY_MS);
      controller.runBeforeClose();
      expect(pragmaSpy).not.toHaveBeenCalled();

      corrupt = false;
      const inTxController = createWorkerOptimizeController(db, { postLog: () => {} });
      db.exec('BEGIN');
      inTxController.runBeforeClose();
      expect(pragmaSpy).not.toHaveBeenCalled();
      db.exec('ROLLBACK');

      const nonFatalController = createWorkerOptimizeController(db, { postLog: () => {} });
      const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      pragmaSpy.mockImplementationOnce(() => {
        throw busy;
      });
      expect(() => nonFatalController.runBeforeClose()).not.toThrow();
    } finally {
      if (db.open) db.close();
    }
  });
});

describe('dbWorker bundled PRAGMA optimize on closeDb', () => {
  let bundleDir: string;
  let workerScriptPath: string;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-worker-optimize-bundle-'));
    workerScriptPath = await buildDbWorkerBundle(path.join(bundleDir, 'build'));
  });

  afterAll(() => {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('emits dbWorker.optimize.ok before closing a file-backed worker database', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-worker-optimize-file-'));
    tempDirs.push(dir);
    const drizzleDir = path.join(dir, 'drizzle');
    const dbPath = path.join(dir, 'worker.db');
    fs.mkdirSync(drizzleDir);
    fs.writeFileSync(
      path.join(drizzleDir, '0000_init.sql'),
      'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);\n',
      'utf-8',
    );
    createMigratedSmokeDb(dbPath);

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
      const rows = await transport.send<Array<{ name: string }>>('query', {
        sql: 'SELECT name FROM worker_smoke',
      });
      expect(rows).toEqual([{ name: 'alice' }]);
    } finally {
      await transport.close();
    }

    expect(
      logs.some((event) => (event.payload as { event?: string }).event === 'dbWorker.optimize.ok'),
    ).toBe(true);
  });

  function writeCorruptOptimizeWrapper(dir: string, targetPragma: string): string {
    const wrapperPath = path.join(dir, 'corrupt-optimize-sqlite.cjs');
    const source = [
      `const RealDatabase = require(${JSON.stringify(require.resolve('better-sqlite3'))});`,
      'module.exports = function CorruptOptimizeDatabase(filename, options) {',
      '  const db = new RealDatabase(filename, options);',
      '  const originalPragma = db.pragma.bind(db);',
      '  db.pragma = function (pragmaSql, pragmaOptions) {',
      `    if (pragmaSql === ${JSON.stringify(targetPragma)}) {`,
      "      const err = new Error('database disk image is malformed');",
      "      err.code = 'SQLITE_CORRUPT';",
      '      throw err;',
      '    }',
      '    return originalPragma(pragmaSql, pragmaOptions);',
      '  };',
      '  return db;',
      '};',
      '',
    ].join('\n');
    fs.writeFileSync(wrapperPath, source, 'utf-8');
    return wrapperPath;
  }

  function setupFileFixture(): { dir: string; drizzleDir: string; dbPath: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-worker-optimize-corrupt-'));
    tempDirs.push(dir);
    const drizzleDir = path.join(dir, 'drizzle');
    const dbPath = path.join(dir, 'worker.db');
    fs.mkdirSync(drizzleDir);
    fs.writeFileSync(
      path.join(drizzleDir, '0000_init.sql'),
      'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);\n',
      'utf-8',
    );
    createMigratedSmokeDb(dbPath);
    return { dir, drizzleDir, dbPath };
  }

  it('quarantines and notifies main DbClient when background PRAGMA optimize hits SQLITE_CORRUPT', async () => {
    const { dir, drizzleDir, dbPath } = setupFileFixture();
    const wrapperPath = writeCorruptOptimizeWrapper(dir, `optimize=${WORKER_OPTIMIZE_STARTUP_MASK}`);
    const onCorruption = vi.fn();
    const client = await createDbClient({
      userId: 'test-user',
      dbPath,
      drizzleDir,
      workerScriptPath,
      betterSqliteModulePath: wrapperPath,
      optimizeInitialDelayMs: 30,
      onCorruption,
    });

    try {
      const rows = await client.query<{ name: string }>('SELECT name FROM worker_smoke');
      expect(rows).toEqual([{ name: 'alice' }]);

      await vi.waitFor(() => expect(onCorruption).toHaveBeenCalledTimes(1));
      expect(onCorruption).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'SQLITE_CORRUPT',
          message: 'database disk image is malformed',
        }),
      );
      expect(client.corruptionError).toMatchObject({ code: 'SQLITE_CORRUPT' });

      await expect(client.query('SELECT 1')).rejects.toMatchObject({
        code: 'DB_TRANSPORT_NOT_SENT',
        cause: expect.objectContaining({ code: 'SQLITE_CORRUPT' }),
      });
      await expect(
        client.drizzle.select({ n: sql<number>`1` }).from(sql`worker_smoke`),
      ).rejects.toMatchObject({
        code: 'DB_TRANSPORT_NOT_SENT',
        cause: expect.objectContaining({ code: 'SQLITE_CORRUPT' }),
      });
    } finally {
      await client.dispose();
    }

    expect(onCorruption).toHaveBeenCalledTimes(1);
  });

  it('propagates pre-close PRAGMA optimize SQLITE_CORRUPT on closeDb and client.dispose', async () => {
    const firstFixture = setupFileFixture();
    const firstWrapper = writeCorruptOptimizeWrapper(firstFixture.dir, 'optimize');
    const transportCorruption = vi.fn();
    const transport = new WorkerThreadTransport({
      userId: 'test-user',
      dbPath: firstFixture.dbPath,
      drizzleDir: firstFixture.drizzleDir,
      workerScriptPath,
      betterSqliteModulePath: firstWrapper,
      optimizeInitialDelayMs: 60_000,
      onCorruption: transportCorruption,
    });

    try {
      await expect(
        transport.send<Array<{ name: string }>>('query', { sql: 'SELECT name FROM worker_smoke' }),
      ).resolves.toEqual([{ name: 'alice' }]);
      await expect(transport.send('closeDb')).rejects.toMatchObject({
        code: 'SQLITE_CORRUPT',
        message: 'database disk image is malformed',
      });
      expect(transportCorruption).toHaveBeenCalledTimes(1);
      expect(transportCorruption).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'SQLITE_CORRUPT' }),
      );
      await expect(transport.send('query', { sql: 'SELECT 1' })).rejects.toMatchObject({
        code: 'DB_TRANSPORT_NOT_SENT',
        cause: expect.objectContaining({ code: 'SQLITE_CORRUPT' }),
      });
    } finally {
      await transport.close();
    }

    const secondFixture = setupFileFixture();
    const secondWrapper = writeCorruptOptimizeWrapper(secondFixture.dir, 'optimize');
    const clientCorruption = vi.fn();
    const client = await createDbClient({
      userId: 'test-user',
      dbPath: secondFixture.dbPath,
      drizzleDir: secondFixture.drizzleDir,
      workerScriptPath,
      betterSqliteModulePath: secondWrapper,
      optimizeInitialDelayMs: 60_000,
      onCorruption: clientCorruption,
    });

    await expect(client.query<{ name: string }>('SELECT name FROM worker_smoke')).resolves.toEqual([
      { name: 'alice' },
    ]);
    await expect(client.dispose()).resolves.toBeUndefined();
    expect(clientCorruption).toHaveBeenCalledTimes(1);
    expect(clientCorruption).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'SQLITE_CORRUPT' }),
    );
    expect(client.corruptionError).toMatchObject({ code: 'SQLITE_CORRUPT' });
  });
});
