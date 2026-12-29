import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RunDbSlimmingMaintenanceOptions } from '../dbSlimmingMaintenance';
import { runPendingDbSlimmingAtStartup } from '../dbSlimmingStartup';
import * as sqliteVecLoader from '../sqliteVecLoader';
import {
  DbSlimmingCancelledError,
  DbSlimmingWorkerPreReplacementError,
  DbSlimmingWorkerStartupError,
  runDbSlimmingMaintenanceInWorker,
} from '../dbSlimmingWorkerClient';
import {
  cancelDbSlimmingStartupProgress,
  getDbSlimmingStartupProgress,
} from '../dbSlimmingStartupState';
import {
  readDbSlimmingRequest,
  readDbSlimmingResult,
  type DbSlimmingRequestRecord,
  writeDbSlimmingRequest,
} from '../maintenanceStore';

const REQUEST_ID = '9c5c7e99-6a6a-4d21-9152-4034a4959490';

let tmpDir: string;
let dbFilePath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-slimming-startup-'));
  dbFilePath = path.join(tmpDir, 'cindy-owner.db');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function request(overrides: Partial<DbSlimmingRequestRecord> = {}): DbSlimmingRequestRecord {
  return {
    version: 1,
    id: REQUEST_ID,
    ownerId: 'owner-1',
    createdAt: 2_000,
    scannedAt: 2_000,
    archivedBeforeMs: 1_000,
    archiveAgeMonths: 3,
    deletedTaskCount: 1,
    archivedTaskCount: 2,
    messageCount: 3,
    beforeBytes: 4_096,
    backupEnabled: true,
    phase: 'scheduled',
    ...overrides,
  };
}

const log = {
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
};

describe('runPendingDbSlimmingAtStartup', () => {
  it('does not accept cancellation while a scheduled request is recovering its original database', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    fs.writeFileSync(`${dbFilePath}.slimming-${pending.id}.rollback`, 'original');
    const runMaintenance = vi.fn(async (options: RunDbSlimmingMaintenanceOptions) => {
      expect(getDbSlimmingStartupProgress()).toMatchObject({ cancellable: false });
      expect(cancelDbSlimmingStartupProgress(pending.ownerId)).toBe(false);
      expect(options.signal?.aborted).toBe(false);
      return {
        originalDatabaseReady: false,
        result: {
          id: pending.id,
          ownerId: pending.ownerId,
          finishedAt: 3_000,
          archiveAgeMonths: pending.archiveAgeMonths,
          status: 'failed' as const,
          reason: 'recovery-failed' as const,
          originalDatabaseRestored: false,
        },
      };
    });

    await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: () => false,
      runMaintenance,
      log,
    });

    expect(runMaintenance).toHaveBeenCalledOnce();
  });

  it('discards a marker only when its JSON is confirmed invalid', async () => {
    fs.writeFileSync(path.join(tmpDir, 'db-slimming-request.json'), '{invalid', 'utf8');

    await expect(
      runPendingDbSlimmingAtStartup({
        userDataDir: tmpDir,
        dbFilePath,
        ownerId: 'owner-1',
        leaseKind: 'writer',
        loadVectorExtension: vi.fn(() => true),
        log,
      }),
    ).resolves.toEqual({ handled: false, originalDatabaseReady: true });

    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
  });

  it('preserves the marker and fails closed when the marker cannot be read', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    const readError = Object.assign(new Error('marker is temporarily locked'), { code: 'EACCES' });

    await expect(
      runPendingDbSlimmingAtStartup({
        userDataDir: tmpDir,
        dbFilePath,
        ownerId: pending.ownerId,
        leaseKind: 'writer',
        loadVectorExtension: vi.fn(() => true),
        log,
        readRequest: () => {
          throw readError;
        },
      }),
    ).rejects.toBe(readError);

    expect(readDbSlimmingRequest(tmpDir)).toEqual(pending);
  });

  it('leaves another owner request untouched and never opens that owner database', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    const runMaintenance = vi.fn();

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath: path.join(tmpDir, 'cindy-owner-2.db'),
      ownerId: 'owner-2',
      leaseKind: 'writer',
      loadVectorExtension: vi.fn(() => true),
      log,
      runMaintenance,
    });

    expect(outcome).toEqual({ handled: false, originalDatabaseReady: true });
    expect(runMaintenance).not.toHaveBeenCalled();
    expect(readDbSlimmingRequest(tmpDir)).toEqual(pending);
  });

  it('runs the pending request only while holding the writer lease', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    const completed = {
      id: pending.id,
      ownerId: pending.ownerId,
      status: 'completed' as const,
      finishedAt: 3_000,
      archiveAgeMonths: 3 as const,
      deletedTaskCount: 1,
      archivedTaskCount: 2,
      messageCount: 3,
      beforeBytes: 4_096,
      afterBytes: 2_048,
      reclaimedBytes: 2_048,
      backupCreated: true,
      backupLocation: 'database-directory' as const,
      backupPath: `${dbFilePath}.slimming-backup`,
    };
    const runMaintenance = vi.fn(async () => ({
      result: completed,
      originalDatabaseReady: true,
    }));

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: vi.fn(() => true),
      log,
      runMaintenance,
    });

    expect(runMaintenance).toHaveBeenCalledWith(
      expect.objectContaining({
        userDataDir: tmpDir,
        dbFilePath,
        request: pending,
      }),
    );
    expect(outcome).toEqual({
      handled: true,
      result: completed,
      originalDatabaseReady: true,
    });
  });

  it('records database-in-use without running maintenance for a reader lease', async () => {
    writeDbSlimmingRequest(tmpDir, request());
    const runMaintenance = vi.fn();

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: 'owner-1',
      leaseKind: 'reader',
      loadVectorExtension: vi.fn(() => true),
      log,
      now: () => 3_000,
      runMaintenance,
    });

    expect(runMaintenance).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      handled: true,
      originalDatabaseReady: true,
      result: {
        status: 'failed',
        reason: 'database-in-use',
        originalDatabaseRestored: false,
      },
    });
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(readDbSlimmingResult(tmpDir)).toMatchObject({
      ownerId: 'owner-1',
      status: 'failed',
      reason: 'database-in-use',
    });
  });

  it('does not consume a reader-lease request while its marker is occupied', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    const requestPath = path.join(tmpDir, 'db-slimming-request.json');
    const originalRmSync = fs.rmSync.bind(fs);
    vi.spyOn(fs, 'rmSync').mockImplementation((candidate, options) => {
      if (String(candidate) === requestPath) {
        throw Object.assign(new Error('request marker is busy'), { code: 'EBUSY' });
      }
      return originalRmSync(candidate, options);
    });
    const runMaintenance = vi.fn();

    await expect(
      runPendingDbSlimmingAtStartup({
        userDataDir: tmpDir,
        dbFilePath,
        ownerId: pending.ownerId,
        leaseKind: 'reader',
        loadVectorExtension: vi.fn(() => true),
        log,
        runMaintenance,
      }),
    ).rejects.toThrow('database slimming request marker could not be cleared');

    expect(runMaintenance).not.toHaveBeenCalled();
    expect(readDbSlimmingRequest(tmpDir)).toEqual(pending);
    expect(readDbSlimmingResult(tmpDir)).toMatchObject({
      id: pending.id,
      status: 'failed',
      reason: 'database-in-use',
    });
  });

  it('keeps the request scheduled when the reader in-use result cannot be persisted', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    const resultPathPrefix = `${path.join(tmpDir, 'db-slimming-result.json')}.`;
    const originalOpenSync = fs.openSync.bind(fs);
    vi.spyOn(fs, 'openSync').mockImplementation((candidate, flags, mode) => {
      if (String(candidate).startsWith(resultPathPrefix)) {
        throw Object.assign(new Error('result marker is unavailable'), { code: 'EACCES' });
      }
      return originalOpenSync(candidate, flags, mode);
    });
    const runMaintenance = vi.fn();

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'reader',
      loadVectorExtension: vi.fn(() => true),
      log,
      runMaintenance,
    });

    expect(runMaintenance).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      handled: true,
      originalDatabaseReady: true,
      result: { status: 'failed', reason: 'database-in-use' },
    });
    expect(readDbSlimmingRequest(tmpDir)).toEqual(pending);
    expect(readDbSlimmingResult(tmpDir)).toBeNull();
  });

  it.each([
    ['swap-prepared', undefined],
    ['replacement-installed', undefined],
    ['rollback-completed', 'replacement-failed'],
    ['committed', undefined],
  ] as const)('preserves a %s recovery marker when only a reader lease is available', async (
    phase,
    rollbackFailureReason,
  ) => {
    const pending = request({
      phase,
      ...(rollbackFailureReason ? { rollbackFailureReason } : {}),
    });
    writeDbSlimmingRequest(tmpDir, pending);
    const runMaintenance = vi.fn();

    await expect(
      runPendingDbSlimmingAtStartup({
        userDataDir: tmpDir,
        dbFilePath,
        ownerId: pending.ownerId,
        leaseKind: 'reader',
        loadVectorExtension: vi.fn(() => true),
        log,
        runMaintenance,
      }),
    ).rejects.toThrow('database slimming recovery requires the writer lease');

    expect(runMaintenance).not.toHaveBeenCalled();
    expect(readDbSlimmingRequest(tmpDir)).toEqual(pending);
    expect(readDbSlimmingResult(tmpDir)).toBeNull();
  });

  it('propagates an unrecoverable maintenance outcome so startup can fail closed', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    const failed = {
      id: pending.id,
      ownerId: pending.ownerId,
      status: 'failed' as const,
      finishedAt: 3_000,
      archiveAgeMonths: 3 as const,
      reason: 'recovery-failed' as const,
      originalDatabaseRestored: false,
    };

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: vi.fn(() => true),
      log,
      runMaintenance: vi.fn(async () => ({
        result: failed,
        originalDatabaseReady: false,
      })),
    });

    expect(outcome).toEqual({
      handled: true,
      result: failed,
      originalDatabaseReady: false,
    });
  });

  it('records and clears a worker startup failure before any database work begins', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: vi.fn(() => true),
      log,
      now: () => 3_000,
      runMaintenance: vi.fn(async () => {
        throw new DbSlimmingWorkerStartupError('bundle missing');
      }),
    });

    expect(outcome).toMatchObject({
      handled: true,
      originalDatabaseReady: true,
      result: {
        status: 'failed',
        reason: 'cleanup-failed',
        originalDatabaseRestored: false,
      },
    });
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(readDbSlimmingResult(tmpDir)).toMatchObject({
      id: pending.id,
      status: 'failed',
      reason: 'cleanup-failed',
    });
  });

  it('continues startup when dispatching commit fails and the utility process exits', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    fs.writeFileSync(dbFilePath, 'original database');
    vi.spyOn(sqliteVecLoader, 'resolveSqliteVecExtPath').mockReturnValue(path.join(tmpDir, 'vec0'));
    const child = Object.assign(new EventEmitter(), {
      postMessage: vi.fn((message: { type: string }) => {
        if (message.type === 'commit') throw Object.assign(new Error('IPC pipe closed'), { code: 'EPIPE' });
      }),
      kill: vi.fn(() => true),
    });
    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir, dbFilePath, ownerId: pending.ownerId, leaseKind: 'writer',
      loadVectorExtension: () => false, log,
      runMaintenance: async options => {
        const result = runDbSlimmingMaintenanceInWorker(options, () => child);
        try {
          child.emit('message', { type: 'ready' });
          child.emit('message', { type: 'commit-ready' });
          child.emit('message', { type: 'commit-ready' });
        } finally {
          child.emit('exit', 1);
          void result.catch(() => undefined);
        }
        return result;
      },
    });
    expect(outcome).toMatchObject({
      handled: true, originalDatabaseReady: true,
      result: { status: 'failed', reason: 'cleanup-failed' },
    });
    expect(child.postMessage.mock.calls.filter(([message]) => message.type === 'commit')).toHaveLength(1);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(fs.readFileSync(dbFilePath, 'utf8')).toBe('original database');
  });

  it.each(['start', 'commit'] as const)(
    'logs whitelisted cause code and command stage once without paths when dispatching %s fails',
    async (stage) => {
      const pending = request();
      writeDbSlimmingRequest(tmpDir, pending);
      fs.writeFileSync(dbFilePath, 'original database');
      vi.spyOn(sqliteVecLoader, 'resolveSqliteVecExtPath').mockReturnValue(path.join(tmpDir, 'vec0'));
      if (stage === 'commit') {
        vi.spyOn(os, 'homedir').mockImplementation(() => {
          throw new Error('home unavailable');
        });
      }
      const stageLog = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
      const child = Object.assign(new EventEmitter(), {
        postMessage: vi.fn((message: { type: string }) => {
          if (message.type === stage) {
            throw Object.assign(
              new Error(`IPC pipe closed for ${dbFilePath} in ${tmpDir}`),
              { code: 'EPIPE' },
            );
          }
        }),
        kill: vi.fn(() => true),
      });

      const outcome = await runPendingDbSlimmingAtStartup({
        userDataDir: tmpDir,
        dbFilePath,
        ownerId: pending.ownerId,
        leaseKind: 'writer',
        loadVectorExtension: () => false,
        log: stageLog,
        runMaintenance: async (options) => {
          const result = runDbSlimmingMaintenanceInWorker(options, () => child);
          try {
            child.emit('message', { type: 'ready' });
            if (stage === 'commit') child.emit('message', { type: 'commit-ready' });
          } finally {
            child.emit('exit', 1);
            void result.catch(() => undefined);
          }
          return result;
        },
      });

      expect(outcome).toMatchObject({
        handled: true,
        originalDatabaseReady: true,
        result: { status: 'failed', reason: 'cleanup-failed' },
      });
      expect(stageLog.error).toHaveBeenCalledTimes(1);
      expect(stageLog.error).toHaveBeenCalledWith('database cleanup process failed before replacement', {
        requestId: pending.id,
        error: stage === 'start' ? 'worker-startup-failed' : 'worker-pre-replacement-failed',
        command: stage,
        causeCode: 'EPIPE',
      });
      expect(readDbSlimmingRequest(tmpDir)).toBeNull();
      expect(readDbSlimmingResult(tmpDir)).toMatchObject({ id: pending.id, status: 'failed', reason: 'cleanup-failed' });
      expect(fs.readFileSync(dbFilePath, 'utf8')).toBe('original database');
      const serialized = JSON.stringify(stageLog.error.mock.calls);
      expect(serialized).not.toContain(dbFilePath);
      expect(serialized).not.toContain(tmpDir);
      expect(serialized).not.toContain('IPC pipe closed');
    },
  );

  it.each<readonly [string, () => unknown]>([
    ['forward-slash path', () => `EPIPE ${dbFilePath}`],
    ['backslash path', () => `EPIPE ${dbFilePath.replaceAll('/', '\\')}`],
    ['case-variant path', () => dbFilePath.toUpperCase()],
    ['sqlite prefix with account', () => 'SQLITE_alice@example.com'],
    ['account string', () => 'alice@example.com'],
    ['object code', () => ({ account: 'alice@example.com', path: dbFilePath })],
  ])(
    'records UNKNOWN for non-whitelisted cause code (%s)',
    async (_label, makeBadCode) => {
      const pending = request();
      writeDbSlimmingRequest(tmpDir, pending);
      fs.writeFileSync(dbFilePath, 'original database');
      vi.spyOn(sqliteVecLoader, 'resolveSqliteVecExtPath').mockReturnValue(path.join(tmpDir, 'vec0'));
      const stageLog = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
      const child = Object.assign(new EventEmitter(), {
        postMessage: vi.fn((message: { type: string }) => {
          if (message.type === 'start') {
            throw Object.assign(new Error(`raw ${dbFilePath}`), { code: makeBadCode() });
          }
        }),
        kill: vi.fn(() => true),
      });

      const outcome = await runPendingDbSlimmingAtStartup({
        userDataDir: tmpDir,
        dbFilePath,
        ownerId: pending.ownerId,
        leaseKind: 'writer',
        loadVectorExtension: () => false,
        log: stageLog,
        runMaintenance: async (options) => {
          const result = runDbSlimmingMaintenanceInWorker(options, () => child);
          try {
            child.emit('message', { type: 'ready' });
          } finally {
            child.emit('exit', 1);
            void result.catch(() => undefined);
          }
          return result;
        },
      });

      expect(outcome).toMatchObject({
        handled: true,
        originalDatabaseReady: true,
        result: { status: 'failed', reason: 'cleanup-failed' },
      });
      expect(stageLog.error).toHaveBeenCalledTimes(1);
      expect(stageLog.error).toHaveBeenCalledWith('database cleanup process failed before replacement', {
        requestId: pending.id,
        error: 'worker-startup-failed',
        command: 'start',
        causeCode: 'UNKNOWN',
      });
      const serialized = JSON.stringify(stageLog.error.mock.calls);
      expect(serialized).not.toContain('cindy-owner.db');
      expect(serialized).not.toContain('alice@example.com');
    },
  );

  it('omits command and records UNKNOWN when error has no cause, and finds inner whitelisted code past unknown or throwing outer fields', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    const noCauseLog = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };

    const noCauseOutcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: () => false,
      log: noCauseLog,
      runMaintenance: async () => {
        throw new DbSlimmingWorkerPreReplacementError(`raw message ${dbFilePath}`);
      },
    });

    expect(noCauseOutcome).toMatchObject({
      handled: true,
      originalDatabaseReady: true,
      result: { status: 'failed', reason: 'cleanup-failed' },
    });
    expect(noCauseLog.error).toHaveBeenCalledTimes(1);
    expect(noCauseLog.error).toHaveBeenCalledWith('database cleanup process failed before replacement', {
      requestId: pending.id,
      error: 'worker-pre-replacement-failed',
      causeCode: 'UNKNOWN',
    });
    expect(JSON.stringify(noCauseLog.error.mock.calls)).not.toContain(dbFilePath);

    writeDbSlimmingRequest(tmpDir, pending);
    const nestedLog = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
    const innerCause = Object.assign(new Error(`inner ${dbFilePath}`), { code: 'EPIPE' });
    const outerCause = Object.assign(new Error('outer'), { code: 'SQLITE_alice', cause: innerCause });
    Object.defineProperty(outerCause, 'errno', {
      get() {
        throw new Error(`secret ${tmpDir}`);
      },
    });

    const nestedOutcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: () => false,
      log: nestedLog,
      runMaintenance: async () => {
        throw new DbSlimmingWorkerStartupError('raw outer message', {
          cause: outerCause,
          command: 'start',
        });
      },
    });

    expect(nestedOutcome).toMatchObject({
      handled: true,
      originalDatabaseReady: true,
      result: { status: 'failed', reason: 'cleanup-failed' },
    });
    expect(nestedLog.error).toHaveBeenCalledTimes(1);
    expect(nestedLog.error).toHaveBeenCalledWith('database cleanup process failed before replacement', {
      requestId: pending.id,
      error: 'worker-startup-failed',
      command: 'start',
      causeCode: 'EPIPE',
    });
  });

  it('preserves startup outcome and cleanup when cause getters or logger throw or cause chain cycles', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    fs.writeFileSync(dbFilePath, 'original database');
    const throwingLog = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
    const hostileCause = {};
    Object.defineProperty(hostileCause, 'code', {
      get() {
        throw new Error(`secret ${dbFilePath}`);
      },
    });
    Object.defineProperty(hostileCause, 'cause', {
      get() {
        throw new Error(`secret ${tmpDir}`);
      },
    });
    const throwingErr = new DbSlimmingWorkerPreReplacementError(
      'database cleanup process stopped before replacement',
      { command: 'commit' },
    );
    Object.defineProperty(throwingErr, 'cause', {
      get() {
        return hostileCause;
      },
    });

    const throwingOutcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: () => false,
      log: throwingLog,
      runMaintenance: async () => {
        throw throwingErr;
      },
    });

    expect(throwingOutcome).toMatchObject({
      handled: true,
      originalDatabaseReady: true,
      result: { status: 'failed', reason: 'cleanup-failed' },
    });
    expect(throwingLog.error).toHaveBeenCalledTimes(1);
    expect(throwingLog.error).toHaveBeenCalledWith('database cleanup process failed before replacement', {
      requestId: pending.id,
      error: 'worker-pre-replacement-failed',
      command: 'commit',
      causeCode: 'UNKNOWN',
    });

    writeDbSlimmingRequest(tmpDir, pending);
    const cycleA: { cause?: unknown; code?: string } = { code: 'EIO' };
    const cycleB: { cause?: unknown; code?: string } = { code: 'EPIPE', cause: cycleA };
    cycleA.cause = cycleB;
    const brokenLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(() => {
        throw new Error('logger sink failed');
      }),
    };

    const brokenLogOutcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: () => false,
      log: brokenLogger,
      runMaintenance: async () => {
        throw new DbSlimmingWorkerStartupError('raw', { cause: cycleA, command: 'start' });
      },
    });

    expect(brokenLogOutcome).toMatchObject({
      handled: true,
      originalDatabaseReady: true,
      result: { status: 'failed', reason: 'cleanup-failed' },
    });
    expect(brokenLogger.error).toHaveBeenCalledTimes(1);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(readDbSlimmingResult(tmpDir)).toMatchObject({ id: pending.id, status: 'failed', reason: 'cleanup-failed' });
    expect(fs.readFileSync(dbFilePath, 'utf8')).toBe('original database');
  });

  it('continues startup after a utility process failure before replacement', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: vi.fn(() => true),
      log,
      now: () => 3_000,
      runMaintenance: vi.fn(async () => {
        throw new DbSlimmingWorkerPreReplacementError('utility process crashed');
      }),
    });

    expect(outcome).toMatchObject({
      handled: true,
      originalDatabaseReady: true,
      result: {
        status: 'failed',
        reason: 'cleanup-failed',
        originalDatabaseRestored: false,
      },
    });
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(readDbSlimmingResult(tmpDir)).toMatchObject({
      id: pending.id,
      status: 'failed',
      reason: 'cleanup-failed',
    });
  });

  it('does not continue startup after a utility process failure while its request is occupied', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    const requestPath = path.join(tmpDir, 'db-slimming-request.json');
    const originalRmSync = fs.rmSync.bind(fs);
    vi.spyOn(fs, 'rmSync').mockImplementation((candidate, options) => {
      if (String(candidate) === requestPath) {
        throw Object.assign(new Error('request marker is busy'), { code: 'EBUSY' });
      }
      return originalRmSync(candidate, options);
    });

    await expect(
      runPendingDbSlimmingAtStartup({
        userDataDir: tmpDir,
        dbFilePath,
        ownerId: pending.ownerId,
        leaseKind: 'writer',
        loadVectorExtension: vi.fn(() => true),
        log,
        now: () => 3_000,
        runMaintenance: vi.fn(async () => {
          throw new DbSlimmingWorkerPreReplacementError('utility process crashed');
        }),
      }),
    ).rejects.toThrow('database slimming request marker could not be cleared');

    expect(readDbSlimmingRequest(tmpDir)).toEqual(pending);
    expect(readDbSlimmingResult(tmpDir)).toMatchObject({
      id: pending.id,
      status: 'failed',
      reason: 'cleanup-failed',
    });
  });

  it('discards the working copy and continues startup when the user cancels', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: vi.fn(() => true),
      log,
      runMaintenance: vi.fn(async (options) => {
        options.onProgress?.({ phase: 'cleaning', progress: 52, cancellable: true });
        expect(cancelDbSlimmingStartupProgress()).toBe(true);
        expect(options.signal?.aborted).toBe(true);
        throw new DbSlimmingCancelledError();
      }),
    });

    expect(outcome).toEqual({ handled: false, originalDatabaseReady: true });
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(getDbSlimmingStartupProgress()).toBeNull();
  });

  it('does not report cancellation complete while the request marker is occupied', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    const requestPath = path.join(tmpDir, 'db-slimming-request.json');
    const originalRmSync = fs.rmSync.bind(fs);
    vi.spyOn(fs, 'rmSync').mockImplementation((candidate, options) => {
      if (String(candidate) === requestPath) {
        throw Object.assign(new Error('request marker is busy'), { code: 'EBUSY' });
      }
      return originalRmSync(candidate, options);
    });

    await expect(
      runPendingDbSlimmingAtStartup({
        userDataDir: tmpDir,
        dbFilePath,
        ownerId: pending.ownerId,
        leaseKind: 'writer',
        loadVectorExtension: vi.fn(() => true),
        log,
        runMaintenance: vi.fn(async () => {
          throw new DbSlimmingCancelledError();
        }),
      }),
    ).rejects.toThrow('database slimming request marker could not be cleared');

    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
    expect(getDbSlimmingStartupProgress()).toBeNull();
  });
});
