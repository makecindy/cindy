import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loggersByScope = vi.hoisted(() => new Map<string, { warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> }>());
const getLoggerMock = vi.hoisted(() => (scope: string) => {
  let entry = loggersByScope.get(scope);
  if (!entry) {
    entry = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
    loggersByScope.set(scope, entry);
  }
  return entry;
});
const pathMock = vi.hoisted(() => ({ homeDir: '' }));

vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return {
    ...actual,
    default: { ...actual, homedir: () => pathMock.homeDir },
    homedir: () => pathMock.homeDir,
  };
});

vi.mock('../logger.js', () => ({
  createLogger: (scope: string) => getLoggerMock(scope),
}));

import { __testing as lockTesting } from '../device-link/crossProcessLock.js';
import {
  __testing,
  withGhostSkillProjectionOwnerCommit,
  withSharedSkillRootsLock,
} from '../authBoundaryQuarantine.js';
import { isAllowedScope } from '../log-upload/sourceAllowlist.js';
import { configureUserDataDir } from '../userDataPath.js';
import { createDesktopReadyInitializer } from '../desktopStartupLifecycle.js';
import { RunMarkerStore } from '../startup-diagnostics.js';

let rootDir: string;
let userDataDir: string;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-boundary-lock-diag-'));
  pathMock.homeDir = rootDir;
  userDataDir = path.join(rootDir, 'profile');
  fs.mkdirSync(userDataDir, { recursive: true });
  configureUserDataDir(userDataDir);
  __testing.resetProcessQuarantine();
  __testing.setStrictLockWaitMs(80);
  for (const mock of loggersByScope.values()) {
    mock.warn.mockClear();
    mock.info.mockClear();
    mock.error.mockClear();
  }
});

afterEach(() => {
  __testing.setStrictLockWaitMs(null);
  lockTesting.setProcessIdentityProbeOverride(null);
  vi.restoreAllMocks();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

async function writeHeldLock(lockPath: string, stale: boolean): Promise<string> {
  const identity = await lockTesting.getProcessIdentity(process.pid);
  if (!identity) throw new Error('current process identity unavailable in test');
  lockTesting.setProcessIdentityProbeOverride(async () => ({ status: 'found', identity }));
  const nonce = '00000000-0000-4000-8000-000000000003';
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      startedAt: 1,
      nonce,
      processStartIdentity: identity.key,
      state: 'held',
    }),
    'utf8',
  );
  if (stale) {
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, old, old);
  }
  return nonce;
}

describe('ghost skill projection boundary lock failure diagnostics', () => {
  it.each([
    'stalled', 'fresh marker', 'fresh lock', 'resumed', 'suspended', 'reused pid', 'released', 'unknown',
  ])('warns before desktop initialization only for a verified stalled holder (%s)', async (kind) => {
    const pid = process.ppid;
    const startedAt = Date.now() - 3_600_000;
    const stoppedAt = new Date(Date.now() - 45_000);
    const dir = path.join(userDataDir, 'diagnostics', 'run-markers');
    let now = kind === 'fresh marker' ? new Date() : stoppedAt;
    const old = new RunMarkerStore({
      dir, pid, version: '0.1.198', processStartedAtMs: () => startedAt, now: () => now,
    });
    old.begin();
    if (kind === 'suspended') old.markSuspended();
    const file = __testing.lockPath();
    const record = JSON.stringify({
      pid, startedAt: stoppedAt.getTime(), state: 'held',
      nonce: '00000000-0000-4000-8000-000000000003', processStartIdentity: `start-ms:${startedAt}`,
    });
    fs.writeFileSync(file, record);
    if (kind !== 'fresh lock') fs.utimesSync(file, stoppedAt, stoppedAt);
    const reports = new RunMarkerStore({ dir, pid: process.pid, version: 'test' }).analyzePreviousRuns();
    expect(reports[0]?.kind).toBe('still-running');
    lockTesting.setProcessIdentityProbeOverride(async () => {
      if (kind === 'unknown') return { status: 'unavailable' };
      if (kind === 'released') fs.unlinkSync(file);
      if (kind === 'resumed') {
        now = new Date();
        old.heartbeat();
      }
      const start = kind === 'reused pid' ? startedAt + 30_000 : startedAt;
      return { status: 'found', identity: { key: `start-ms:${start}`, startedAtMs: start } };
    });
    const events: string[] = [];
    const ready = createDesktopReadyInitializer(
      { whenReady: async () => undefined }, () => true,
      async () => { events.push('initialize'); },
      { reports, warn: async () => {
        expect(fs.readFileSync(file, 'utf8')).toBe(record);
        events.push('warn');
        await Promise.resolve();
        events.push('continue');
      } },
    );
    await Promise.all([ready(), ready()]);
    expect(events).toEqual(kind === 'stalled' ? ['warn', 'continue', 'initialize'] : ['initialize']);
  });

  it.each(['verified', 'unknown', 'mismatch', 'dead'])('checks a %s holder before suggesting exit', async (kind) => {
    const file = __testing.lockPath();
    await writeHeldLock(file, true);
    const pid = process.ppid;
    const startedAt = Date.now() - 120_000;
    fs.writeFileSync(file, JSON.stringify({
      ...JSON.parse(fs.readFileSync(file, 'utf8')), pid, startedAt: startedAt + 1000,
      processStartIdentity: `start-ms:${startedAt}`,
    }));
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(file, old, old);
    const dir = path.join(userDataDir, 'diagnostics', 'run-markers');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `run-${pid}.json`), JSON.stringify({
      pid, state: 'running', startedAt: new Date(kind === 'mismatch' ? 1 : startedAt).toISOString(),
    }));
    lockTesting.setProcessIdentityProbeOverride(async () => {
      if (kind === 'unknown') return { status: 'unavailable' };
      if (kind === 'dead') return { status: 'missing' };
      return { status: 'found', identity: { key: `start-ms:${startedAt}`, startedAtMs: startedAt } };
    });
    const attempt = withGhostSkillProjectionOwnerCommit({
      previousOwnerId: null, nextOwnerId: 'original', prepareTransition: async () => {}, commit: () => true,
    });
    if (kind === 'dead') {
      await expect(attempt).resolves.toBe(true);
    } else {
      await expect(attempt).rejects.toMatchObject({
        localSessionBlock: kind === 'verified' ? 'other-instance' : 'unavailable',
      });
      expect(fs.existsSync(file)).toBe(true);
    }
  });

  it('logs a fixed stage and reason when a live owner stopped refreshing the lock', async () => {
    const nonce = await writeHeldLock(__testing.lockPath(), true);
    await expect(
      withGhostSkillProjectionOwnerCommit({
        previousOwnerId: null,
        nextOwnerId: 'account-owner',
        prepareTransition: async () => {},
        commit: () => undefined,
      }),
    ).rejects.toThrow('Ghost skill projection boundary lock is busy or unavailable');

    const lockLogger = getLoggerMock('auth-boundary:projection-lock');
    const boundaryLogger = getLoggerMock('ghost-skill-projection-boundary');
    expect(lockLogger.warn).toHaveBeenCalledExactlyOnceWith(
      'Ghost skill projection boundary lock failure',
      'stage=ghost-skill-projection-boundary',
      'reason=owner-active-stale-heartbeat',
    );
    expect(boundaryLogger.warn).not.toHaveBeenCalled();
    const formatted = lockLogger.warn.mock.calls[0]!.join(' ');
    expect(formatted).toBe(
      'Ghost skill projection boundary lock failure stage=ghost-skill-projection-boundary reason=owner-active-stale-heartbeat',
    );
    expect(formatted).not.toContain(userDataDir);
    expect(formatted).not.toContain(String(process.pid));
    expect(formatted).not.toContain(nonce);
    expect(formatted).not.toContain('account-owner');
  });

  it('distinguishes a fresh lock heartbeat from a stale one', async () => {
    await writeHeldLock(__testing.lockPath(), false);
    await expect(
      withGhostSkillProjectionOwnerCommit({
        previousOwnerId: null,
        nextOwnerId: 'account-owner',
        prepareTransition: async () => {},
        commit: () => undefined,
      }),
    ).rejects.toThrow('Ghost skill projection boundary lock is busy or unavailable');

    expect(getLoggerMock('auth-boundary:projection-lock').warn).toHaveBeenCalledExactlyOnceWith(
      'Ghost skill projection boundary lock failure',
      'stage=ghost-skill-projection-boundary',
      'reason=lock-fresh',
    );
    expect(getLoggerMock('ghost-skill-projection-boundary').warn).not.toHaveBeenCalled();
  });

  it('distinguishes the shared skill roots lock stage', async () => {
    await writeHeldLock(__testing.sharedSkillRootsLockPath(), false);
    await expect(withSharedSkillRootsLock(async () => undefined))
      .rejects.toThrow('Ghost skill projection boundary lock is busy or unavailable');

    expect(getLoggerMock('auth-boundary:projection-lock').warn).toHaveBeenCalledExactlyOnceWith(
      'Ghost skill projection boundary lock failure',
      'stage=shared-skill-roots',
      'reason=lock-fresh',
    );
    expect(getLoggerMock('ghost-skill-projection-boundary').warn).not.toHaveBeenCalled();
  });

  it('routes fixed-token lock failure diagnostics through an upload-allowlisted scope while keeping raw error logs excluded', () => {
    expect(loggersByScope.has('auth-boundary:projection-lock')).toBe(true);
    expect(loggersByScope.has('ghost-skill-projection-boundary')).toBe(true);
    expect(isAllowedScope('auth-boundary:projection-lock')).toBe(true);
    expect(isAllowedScope('ghost-skill-projection-boundary')).toBe(false);
  });
});
