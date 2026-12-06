import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { launchOpenClawChrome } from '../_generated/extension/src/browser/chrome.js';
import { resolveBrowserConfig, resolveProfile } from '../_generated/extension/src/browser/config.js';
import { ensureOutputDirectory } from '../_generated/extension/src/browser/output-directories.js';
import { createBrowserControlRuntime } from '../runtime.js';
import {
  assertManagedLaunchAllowed,
  consumeManagedLaunchRefusal,
  ManagedLaunchRefusedError,
  runWithManagedLaunchGuard,
} from '../shim/managed-launch-guard.js';

// The host threads its write/owner guard through the runtime so a launch that
// was admitted before an async probe cannot still write the managed profile or
// start a process afterwards. These tests exercise the real guard shim and the
// vendored launcher's guard calls; Chrome itself is never started (the guard
// refuses first, and fs/spawn are in-memory fakes in the positive control).

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: vi.fn(),
  execFileSync: vi.fn(() => { throw new Error('no registered default browser'); }),
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      existsSync: vi.fn(),
      mkdirSync: vi.fn(),
      rmSync: vi.fn(),
      statSync: vi.fn(),
      readlinkSync: vi.fn(() => { throw new Error('no singleton lock'); }),
    },
  };
});
vi.mock('../_generated/extension/src/infra/ports.js', () => ({ ensurePortAvailable: vi.fn() }));
vi.mock('../_generated/extension/src/browser/output-directories.js', () => ({ ensureOutputDirectory: vi.fn() }));
vi.mock('../_generated/extension/src/browser/chrome.profile-decoration.js', () => ({
  isProfileDecorated: () => true,
  ensureProfileCleanExit: vi.fn(),
  decorateOpenClawProfile: vi.fn(),
}));
vi.mock('../_generated/extension/src/browser/chrome.diagnostics.js', async (original) => ({
  ...await original<typeof import('../_generated/extension/src/browser/chrome.diagnostics.js')>(),
  readChromeVersion: vi.fn(async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:18800/devtools/browser/test' })),
}));

// Mocked dispatch: runs the production guard boundary exactly like the vendored
// start path (a throw inside becomes a 500 response), so runtime.call can be
// checked for carrying the guard and restoring the host's original error.
const dispatchMock = vi.hoisted(() => vi.fn());
vi.mock('../_generated/extension/src/browser/local-dispatch.runtime.js', () => ({
  dispatchBrowserControlRequest: dispatchMock,
}));

const userChrome = path.win32.join('C:\\Users\\test\\AppData\\Local', 'Google', 'Chrome', 'Application', 'chrome.exe');
const systemChrome = path.win32.join('C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');
let executables: Set<string>;
let children: FakeChrome[];

class FakeChrome extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  stderr = new PassThrough();
  kill = vi.fn(() => true);
}

function launch() {
  const resolved = resolveBrowserConfig({
    headless: true,
    defaultProfile: 'Cindy',
    profiles: { Cindy: { cdpPort: 18800, color: '#00D9C5' } },
  });
  const profile = resolveProfile(resolved, 'Cindy');
  if (!profile) throw new Error('test profile missing');
  return launchOpenClawChrome(resolved, profile);
}

beforeEach(() => {
  vi.stubGlobal('process', { ...process, platform: 'win32' });
  vi.stubEnv('LOCALAPPDATA', 'C:\\Users\\test\\AppData\\Local');
  vi.stubEnv('ProgramFiles', 'C:\\Program Files');
  vi.stubEnv('ProgramFiles(x86)', 'C:\\Program Files (x86)');
  executables = new Set([userChrome, systemChrome]);
  children = [];
  vi.mocked(fs.statSync).mockImplementation((candidate) => {
    const file = String(candidate);
    if (file !== '/bin/sh' && !executables.has(file)) {
      throw Object.assign(new Error(`stat ${file} ENOENT`), { code: 'ENOENT' });
    }
    return { isFile: () => true } as fs.Stats;
  });
  vi.mocked(fs.existsSync).mockImplementation((candidate) => {
    const file = String(candidate);
    if (file.endsWith('Local State') || file.endsWith('Preferences')) return true;
    return executables.has(file);
  });
  vi.mocked(ensureOutputDirectory).mockReset().mockResolvedValue(undefined);
  vi.mocked(spawn).mockReset().mockImplementation(() => {
    const proc = new FakeChrome();
    children.push(proc);
    queueMicrotask(() => {
      proc.pid = 1000 + children.length;
      proc.emit('spawn');
    });
    return proc as unknown as ChildProcess;
  });
  dispatchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.mocked(fs.readlinkSync).mockReset().mockImplementation(() => { throw new Error('no singleton lock'); });
});

describe('managed launch guard', () => {
  it('is a no-op outside a guarded runtime call', () => {
    expect(() => assertManagedLaunchAllowed()).not.toThrow();
    expect(consumeManagedLaunchRefusal()).toBeUndefined();
  });

  it('exposes the host error once and keeps concurrent calls isolated', async () => {
    const held = new Error('PROFILE_HELD');
    const ownerChanged = new Error('OWNER_CHANGED');
    const seen = await Promise.all([
      runWithManagedLaunchGuard(() => { throw held; }, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        let error: unknown;
        try { assertManagedLaunchAllowed(); } catch (err) { error = err; }
        return { error, refusal: consumeManagedLaunchRefusal(), again: consumeManagedLaunchRefusal() };
      }),
      runWithManagedLaunchGuard(() => { throw ownerChanged; }, async () => {
        let error: unknown;
        try { assertManagedLaunchAllowed(); } catch (err) { error = err; }
        return { error, refusal: consumeManagedLaunchRefusal() };
      }),
    ]);
    expect(seen[0].error).toBeInstanceOf(ManagedLaunchRefusedError);
    expect((seen[0].error as ManagedLaunchRefusedError).cause).toBe(held);
    expect(seen[0].refusal).toBe(held);
    expect(seen[0].again).toBeUndefined();
    expect((seen[1].error as ManagedLaunchRefusedError).cause).toBe(ownerChanged);
    expect(seen[1].refusal).toBe(ownerChanged);
  });

  it('refuses before the managed profile write when the host guard is already revoked', async () => {
    const revoked = new Error('PROFILE_HELD');
    await expect(runWithManagedLaunchGuard(() => { throw revoked; }, launch))
      .rejects.toBeInstanceOf(ManagedLaunchRefusedError);
    expect(vi.mocked(fs.mkdirSync)).not.toHaveBeenCalled();
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  });

  it('refuses each new process when the guard changes after the profile-write check', async () => {
    const revoked = new Error('OWNER_CHANGED');
    let calls = 0;
    const guard = () => {
      calls += 1;
      // 1: profile write allowed; 2: decoration check; 3: first spawn refused.
      if (calls >= 3) throw revoked;
    };
    await expect(runWithManagedLaunchGuard(guard, launch)).rejects.toBeInstanceOf(ManagedLaunchRefusedError);
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalled();
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  });

  it('leaves ordinary launches unchanged without a guard', async () => {
    await expect(launch()).resolves.toMatchObject({ pid: 1001 });
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  });

  it('threads the guard through runtime.call and rethrows the host error after dispatch', async () => {
    const refused = new Error('OWNER_CHANGED');
    dispatchMock.mockImplementation(async () => {
      try {
        assertManagedLaunchAllowed();
      } catch (err) {
        // The vendored dispatcher converts throws into a generic 500 body.
        return { status: 500, body: { error: String(err) } };
      }
      return { status: 200, body: { ok: true } };
    });

    const runtime = createBrowserControlRuntime({});
    await expect(runtime.call({ action: 'start' }, { assertBeforeStart: () => { throw refused; } }))
      .rejects.toBe(refused);
    expect(dispatchMock).toHaveBeenCalledTimes(1);

    await expect(runtime.call({ action: 'status' })).resolves.toMatchObject({ ok: true });
  });
});
