import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loggerMock = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }));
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
  createLogger: () => loggerMock,
}));

import { __testing as lockTesting } from '../device-link/crossProcessLock.js';
import {
  __testing,
  withGhostSkillProjectionOwnerCommit,
  withSharedSkillRootsLock,
} from '../authBoundaryQuarantine.js';
import { configureUserDataDir } from '../userDataPath.js';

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
  loggerMock.warn.mockClear();
  loggerMock.info.mockClear();
  loggerMock.error.mockClear();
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

    expect(loggerMock.warn).toHaveBeenCalledExactlyOnceWith(
      'Ghost skill projection boundary lock failure',
      'stage=ghost-skill-projection-boundary',
      'reason=owner-active-stale-heartbeat',
    );
    const formatted = loggerMock.warn.mock.calls[0]!.join(' ');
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

    expect(loggerMock.warn).toHaveBeenCalledExactlyOnceWith(
      'Ghost skill projection boundary lock failure',
      'stage=ghost-skill-projection-boundary',
      'reason=lock-fresh',
    );
  });

  it('distinguishes the shared skill roots lock stage', async () => {
    await writeHeldLock(__testing.sharedSkillRootsLockPath(), false);
    await expect(withSharedSkillRootsLock(async () => undefined))
      .rejects.toThrow('Ghost skill projection boundary lock is busy or unavailable');

    expect(loggerMock.warn).toHaveBeenCalledExactlyOnceWith(
      'Ghost skill projection boundary lock failure',
      'stage=shared-skill-roots',
      'reason=lock-fresh',
    );
  });
});
