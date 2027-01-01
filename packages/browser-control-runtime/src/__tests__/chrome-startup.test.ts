import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MANAGED_CHROME_OWNER_FILE,
  launchOpenClawChrome,
  managedCommandHasExactArg,
  parseLinuxProcCmdline,
  pidIsManagedChromeForProfile,
  resolveOpenClawUserDataDir,
  stopOpenClawChrome,
} from '../_generated/extension/src/browser/chrome.js';
import { setBrowserLaunchDisplayEnvProvider } from '../shim/chrome-launch-env.js';
import { CHROME_STDERR_HINT_MAX_CHARS } from '../_generated/extension/src/browser/cdp-timeouts.js';
import {
  diagnoseChromeCdp,
  readChromeVersion,
  type ChromeVersion,
} from '../_generated/extension/src/browser/chrome.diagnostics.js';
import { resolveBrowserConfig, resolveProfile } from '../_generated/extension/src/browser/config.js';
import { ensureOutputDirectory } from '../_generated/extension/src/browser/output-directories.js';
import { ensurePortAvailable } from '../_generated/extension/src/infra/ports.js';
import { monitorChromeStartup, type WindowsChromeProcessControl } from '../shim/chrome-startup.js';
import { runWithManagedLaunchGuard } from '../shim/managed-launch-guard.js';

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
      readFileSync: vi.fn((...args: Parameters<typeof actual.readFileSync>) => actual.readFileSync(...args)),
      writeFileSync: vi.fn((...args: Parameters<typeof actual.writeFileSync>) => actual.writeFileSync(...args)),
      readdirSync: vi.fn((...args: Parameters<typeof actual.readdirSync>) => actual.readdirSync(...args)),
      readlinkSync: vi.fn(() => { throw new Error('no singleton lock'); }),
    },
  };
});
vi.mock('../_generated/extension/src/infra/ports.js', () => ({ ensurePortAvailable: vi.fn() }));
vi.mock('../shim/_local/tmp-dir.js', async () => {
  const { tmpdir } = await import('node:os');
  const nodePath = await import('node:path');
  const dir = nodePath.join(tmpdir(), 'openclaw-test');
  return {
    POSIX_OPENCLAW_TMP_DIR: dir,
    resolvePreferredOpenClawTmpDir: () => dir,
  };
});
vi.mock('../_generated/extension/src/browser/output-directories.js', () => ({ ensureOutputDirectory: vi.fn() }));
vi.mock('../_generated/extension/src/browser/chrome.profile-decoration.js', () => ({
  isProfileDecorated: () => true,
  ensureProfileCleanExit: vi.fn(),
  decorateOpenClawProfile: vi.fn(),
}));
vi.mock('../_generated/extension/src/browser/chrome.diagnostics.js', async (original) => ({
  ...await original<typeof import('../_generated/extension/src/browser/chrome.diagnostics.js')>(),
  readChromeVersion: vi.fn(),
  diagnoseChromeCdp: vi.fn(),
}));

const userChrome = path.win32.join('C:\\Users\\test\\AppData\\Local', 'Google', 'Chrome', 'Application', 'chrome.exe');
const systemChrome = path.win32.join('C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');
let executables: Set<string>;
let preferencesExist: boolean;
type StartupPlan = 'ready' | 'bootstrap' | 'ENOENT' | 'EACCES' | 'exit' | {
  exitCode: number;
  stderr?: string;
  stderrDelayMs?: number;
  keepStderrOpen?: boolean;
  removeExecutable?: boolean;
  createPreferences?: boolean;
};
let plans: StartupPlan[];
let statErrors: Map<string, string>;

class FakeChrome extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  stderr = new PassThrough();
  kill = vi.fn((signal: NodeJS.Signals) => {
    this.killed = true;
    this.signalCode = signal;
    this.emit('exit', null, signal);
    this.stderr.end();
    this.emit('close', null, signal);
    return true;
  });
}
let children: FakeChrome[];

function launch(executablePath?: string, profileExecutablePath?: string, headless = true, localLaunchTimeoutMs?: number) {
  const resolved = resolveBrowserConfig({
    headless,
    executablePath,
    localLaunchTimeoutMs,
    defaultProfile: 'Cindy',
    profiles: { Cindy: { cdpPort: 18800, color: '#00D9C5', executablePath: profileExecutablePath } },
  });
  const profile = resolveProfile(resolved, 'Cindy');
  if (!profile) throw new Error('test profile missing');
  return launchOpenClawChrome(resolved, profile);
}

const linuxChrome = path.posix.join('/usr', 'bin', 'google-chrome');
const linuxAlternative = path.posix.join('/usr', 'bin', 'chromium');
function useLinux() {
  vi.stubGlobal('process', { ...process, platform: 'linux' });
  vi.stubEnv('OPENCLAW_CHILD_OOM_SCORE_ADJ', '1');
  vi.stubEnv('DISPLAY', ':99');
  executables = new Set([linuxChrome, linuxAlternative]);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.stubGlobal('process', { ...process, platform: 'win32' });
  vi.stubEnv('LOCALAPPDATA', 'C:\\Users\\test\\AppData\\Local');
  vi.stubEnv('ProgramFiles', 'C:\\Program Files');
  vi.stubEnv('ProgramFiles(x86)', 'C:\\Program Files (x86)');
  executables = new Set([userChrome, systemChrome]);
  preferencesExist = true;
  plans = [];
  children = [];
  statErrors = new Map();
  vi.mocked(fs.statSync).mockImplementation((candidate) => {
    const file = String(candidate);
    const code = statErrors.get(file);
    if (code || (file !== '/bin/sh' && !executables.has(file))) {
      throw Object.assign(new Error(`stat ${file} ${code ?? 'ENOENT'}`), { code: code ?? 'ENOENT' });
    }
    return { isFile: () => true } as fs.Stats;
  });
  vi.mocked(fs.existsSync).mockImplementation((candidate) => {
    const file = String(candidate);
    if (file.endsWith('Local State') || file.endsWith('Preferences')) return preferencesExist;
    return executables.has(file);
  });
  vi.mocked(readChromeVersion).mockReset().mockResolvedValue({ webSocketDebuggerUrl: 'ws://127.0.0.1:18800/devtools/browser/test' });
  vi.mocked(ensureOutputDirectory).mockReset().mockResolvedValue(undefined);
  vi.mocked(spawn).mockReset().mockImplementation((command, args) => {
    const executable = command === '/bin/sh' ? args?.[2] : command;
    const proc = new FakeChrome();
    const plan = plans.shift() ?? 'ready';
    children.push(proc);
    queueMicrotask(() => {
      if (plan === 'ENOENT' || plan === 'EACCES') {
        if (plan === 'ENOENT') executables.delete(String(executable));
        proc.emit('error', Object.assign(new Error(`spawn ${command} ${plan}`), {
          code: plan, errno: plan === 'ENOENT' ? -2 : -13, syscall: 'spawn',
          path: executable, spawnargs: args,
        }));
        proc.emit('close', -2, null);
      } else {
        proc.pid = 1000 + children.length;
        proc.emit('spawn');
        if (plan === 'bootstrap') preferencesExist = true;
        if (plan === 'exit') {
          proc.exitCode = 1;
          proc.emit('exit', 1, null);
          proc.stderr.end();
          proc.emit('close', 1, null);
        }
        if (typeof plan === 'object') {
          if (plan.removeExecutable) executables.delete(String(executable));
          if (plan.createPreferences) preferencesExist = true;
          proc.exitCode = plan.exitCode;
          proc.emit('exit', plan.exitCode, null);
          const finish = () => {
            proc.stderr.end(plan.stderr);
            proc.emit('close', plan.exitCode, null);
          };
          if (!plan.keepStderrOpen) {
            if (plan.stderrDelayMs) setTimeout(finish, plan.stderrDelayMs);
            else finish();
          }
        }
      }
    });
    return proc as unknown as ChildProcess;
  });
});

afterEach(() => {
  for (const proc of children) {
    if (proc.pid && proc.exitCode == null && proc.signalCode == null) proc.kill('SIGTERM');
    proc.stderr.destroy();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.mocked(fs.readlinkSync).mockReset().mockImplementation(() => { throw new Error('no singleton lock'); });
});

it('keeps waiting for Windows Chrome discovery after the launcher exits cleanly', async () => {
  const proc = new FakeChrome();
  const startup = monitorChromeStartup(proc as unknown as ChildProcess);
  const discovery = Promise.withResolvers<string>();
  try {
    const ready = startup.wait(discovery.promise);
    proc.exitCode = 0;
    proc.emit('exit', 0, null);
    discovery.resolve('CDP ready');
    await expect(ready).resolves.toBe('CDP ready');
  } finally {
    startup.dispose();
    proc.stderr.destroy();
  }
});

describe('Windows Chrome launcher handoff', () => {
  function withProcessControl(control: WindowsChromeProcessControl, timeoutMs?: number) {
    return runWithManagedLaunchGuard(undefined, () => launch(undefined, undefined, true, timeoutMs), control);
  }

  const listener = { pid: 2001, createdAt: 1 };

  it('records the verified listener after delayed discovery and stops that process only', async () => {
    plans = [{ exitCode: 0 }];
    vi.mocked(readChromeVersion).mockRejectedValueOnce(new Error('discovery pending'));
    const find = vi.fn<WindowsChromeProcessControl['find']>().mockResolvedValue(listener);
    const close = vi.fn<WindowsChromeProcessControl['close']>().mockResolvedValue(true);
    const started = withProcessControl({ find, close });
    await vi.advanceTimersByTimeAsync(200);
    const running = await started;
    expect(running.pid).toBe(listener.pid);
    expect(running.pid).not.toBe(children[0].pid);
    expect(find).toHaveBeenCalledWith(expect.objectContaining({
      cdpPort: 18800,
      userDataDir: running.userDataDir,
      executablePath: userChrome,
    }), expect.any(Number));

    await running.confirmWindowsLaunch?.();
    await stopOpenClawChrome(running);
    expect(close).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ userDataDir: running.userDataDir }), listener);
    expect(children[0].kill).not.toHaveBeenCalled();
  });

  it('verifies a launcher that exits between HTTP discovery and final readiness', async () => {
    const find = vi.fn<WindowsChromeProcessControl['find']>().mockResolvedValue(listener);
    const close = vi.fn<WindowsChromeProcessControl['close']>().mockResolvedValue(true);
    const running = await withProcessControl({ find, close });
    expect(find).not.toHaveBeenCalled();
    children[0].exitCode = 0;
    children[0].emit('exit', 0, null);
    await running.confirmWindowsLaunch?.();
    expect(running.pid).toBe(listener.pid);
    expect(running.windowsHandoff?.listener).toEqual(listener);
  });

  it('rejects HTTP discovery with an unverified owner and never tries to close it', async () => {
    plans = [{ exitCode: 0 }];
    const find = vi.fn<WindowsChromeProcessControl['find']>().mockResolvedValue(null);
    const close = vi.fn<WindowsChromeProcessControl['close']>();
    await expect(withProcessControl({ find, close })).rejects.toThrow('listener ownership could not be verified');
    expect(find).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(children[0].kill).not.toHaveBeenCalled();
  });

  it('fails closed when the listener changes before final readiness', async () => {
    plans = [{ exitCode: 0 }];
    const find = vi.fn<WindowsChromeProcessControl['find']>()
      .mockResolvedValueOnce(listener)
      .mockResolvedValue({ ...listener, createdAt: listener.createdAt + 1 });
    const close = vi.fn<WindowsChromeProcessControl['close']>();
    const running = await withProcessControl({ find, close });
    await expect(running.confirmWindowsLaunch?.()).rejects.toThrow('listener ownership could not be verified');
    expect(close).not.toHaveBeenCalled();
    expect(children[0].kill).not.toHaveBeenCalled();
  });

  it.each(['discovery', 'ownership'])('uses the same startup deadline for %s after a clean exit', async (phase) => {
    plans = [{ exitCode: 0 }];
    const timeoutMs = 1_000;
    if (phase === 'discovery') vi.mocked(readChromeVersion).mockRejectedValue(new Error('not ready'));
    const blocked = Promise.withResolvers<null>();
    const find = vi.fn<WindowsChromeProcessControl['find']>(() => blocked.promise);
    const close = vi.fn<WindowsChromeProcessControl['close']>();
    const failed = expect(withProcessControl({ find, close }, timeoutMs)).rejects.toThrow(
      phase === 'discovery' ? 'Timed out waiting for Chrome CDP' : 'listener ownership could not be verified',
    );
    await vi.advanceTimersByTimeAsync(timeoutMs);
    await failed;
    expect(find).toHaveBeenCalledTimes(phase === 'discovery' ? 0 : 1);
    expect(close).not.toHaveBeenCalled();
    expect(children[0].kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops an owned bootstrap listener before spawning the main browser', async () => {
    preferencesExist = false;
    plans = [{ exitCode: 0, createPreferences: true }, 'ready'];
    const find = vi.fn<WindowsChromeProcessControl['find']>().mockResolvedValue(listener);
    const close = vi.fn<WindowsChromeProcessControl['close']>(async () => {
      expect(children).toHaveLength(1);
      return true;
    });
    const running = await withProcessControl({ find, close });
    expect(close).toHaveBeenCalledOnce();
    expect(running.pid).toBe(children[1].pid);
    expect(children[0].kill).not.toHaveBeenCalled();
  });

  it('confirms a previously verified Windows handoff after the initial launch deadline expires', async () => {
    plans = [{ exitCode: 0 }];
    const timeoutMs = 1_000;
    const find = vi.fn<WindowsChromeProcessControl['find']>().mockResolvedValue(listener);
    const close = vi.fn<WindowsChromeProcessControl['close']>().mockResolvedValue(true);
    const running = await withProcessControl({ find, close }, timeoutMs);
    await vi.advanceTimersByTimeAsync(timeoutMs + 100);
    await expect(running.confirmWindowsLaunch?.()).resolves.toBeUndefined();
    expect(find).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('verifies a launcher that exits cleanly after the initial launch deadline expires', async () => {
    plans = ['ready'];
    const timeoutMs = 1_000;
    const find = vi.fn<WindowsChromeProcessControl['find']>().mockResolvedValue(listener);
    const close = vi.fn<WindowsChromeProcessControl['close']>().mockResolvedValue(true);
    const running = await withProcessControl({ find, close }, timeoutMs);
    await vi.advanceTimersByTimeAsync(timeoutMs + 100);
    children[0].exitCode = 0;
    children[0].emit('exit', 0, null);
    await expect(running.confirmWindowsLaunch?.()).resolves.toBeUndefined();
    expect(running.pid).toBe(listener.pid);
    expect(running.windowsHandoff?.listener).toEqual(listener);
    expect(find).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds Windows handoff confirmation with its own 5s deadline after launch deadline expiry', async () => {
    plans = [{ exitCode: 0 }];
    const timeoutMs = 1_000;
    const blocked = Promise.withResolvers<null>();
    const find = vi.fn<WindowsChromeProcessControl['find']>()
      .mockResolvedValueOnce(listener)
      .mockImplementationOnce(() => blocked.promise);
    const close = vi.fn<WindowsChromeProcessControl['close']>();
    const running = await withProcessControl({ find, close }, timeoutMs);
    await vi.advanceTimersByTimeAsync(timeoutMs + 100);
    const failed = expect(running.confirmWindowsLaunch?.()).rejects.toThrow('listener ownership could not be verified');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    expect(find).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('verifies Windows handoff when final diagnostic confirms HTTP discovery after the launch deadline', async () => {
    plans = ['ready'];
    const timeoutMs = 1_000;
    vi.mocked(readChromeVersion).mockRejectedValue(new Error('not ready'));
    vi.mocked(diagnoseChromeCdp).mockImplementationOnce(async () => {
      children[0].exitCode = 0;
      children[0].emit('exit', 0, null);
      return {
        ok: false,
        code: 'websocket_handshake_failed',
        cdpUrl: 'http://127.0.0.1:18800',
        message: 'ws pending',
        elapsedMs: 10,
      };
    });
    const find = vi.fn<WindowsChromeProcessControl['find']>().mockResolvedValue(listener);
    const close = vi.fn<WindowsChromeProcessControl['close']>().mockResolvedValue(true);
    const started = withProcessControl({ find, close }, timeoutMs);
    await vi.advanceTimersByTimeAsync(timeoutMs);
    const running = await started;
    expect(running.pid).toBe(listener.pid);
    expect(running.windowsHandoff?.listener).toEqual(listener);
    expect(find).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('verifies and tears down a bootstrapped Windows Chrome even when prefs readiness hits the bootstrap deadline', async () => {
    preferencesExist = false;
    plans = [{ exitCode: 0 }, 'ready'];
    const find = vi.fn<WindowsChromeProcessControl['find']>().mockResolvedValue(listener);
    const close = vi.fn<WindowsChromeProcessControl['close']>().mockResolvedValue(true);
    const started = withProcessControl({ find, close });
    await vi.advanceTimersByTimeAsync(9_900);
    preferencesExist = true;
    await vi.advanceTimersByTimeAsync(200);
    const running = await started;
    expect(find).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(running.pid).toBe(children[1].pid);
    expect(children[0].kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still aborts on a termination signal during discovery', async () => {
    const probe = Promise.withResolvers<ChromeVersion>();
    vi.mocked(readChromeVersion).mockImplementation(() => probe.promise);
    const find = vi.fn<WindowsChromeProcessControl['find']>();
    const close = vi.fn<WindowsChromeProcessControl['close']>();
    const pending = withProcessControl({ find, close });
    const failed = expect(pending).rejects.toMatchObject({ signal: 'SIGTERM' });
    await vi.advanceTimersByTimeAsync(0);
    children[0].signalCode = 'SIGTERM';
    children[0].emit('exit', null, 'SIGTERM');
    children[0].stderr.end();
    children[0].emit('close', null, 'SIGTERM');
    await failed;
    expect(find).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });
});

describe('managed Chrome startup failures', () => {
  it.each([false, true])('returns bootstrap=%s ENOENT promptly and permits a later operation', async (bootstrap) => {
    preferencesExist = !bootstrap;
    executables.delete(systemChrome);
    plans = ['ENOENT'];
    const startedAt = Date.now();
    await expect(launch()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(Date.now()).toBe(startedAt);
    expect(readChromeVersion).not.toHaveBeenCalled();
    expect(children[0].eventNames()).toEqual([]);
    expect(children[0].stderr.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    executables.add(systemChrome);
    if (bootstrap) plans = ['bootstrap', 'ready'];
    const retried = await launch();
    expect(retried.exe.path).toBe(systemChrome);
    expect(retried.pid).toBeGreaterThan(0);
  });

  it.each([false, true])('rediscovers the system installation after bootstrap=%s spawn race', async (bootstrap) => {
    preferencesExist = !bootstrap;
    plans = bootstrap ? ['ENOENT', 'bootstrap', 'ready'] : ['ENOENT', 'ready'];
    const running = await launch();
    expect(running.exe.path).toBe(systemChrome);
    expect(vi.mocked(spawn).mock.calls.map(([command]) => command)).toEqual(
      bootstrap ? [userChrome, systemChrome, systemChrome] : [userChrome, systemChrome],
    );
    expect(children[0].eventNames()).toEqual([]);
    if (bootstrap) {
      expect(children[1].eventNames()).toEqual([]);
      expect(children[1].stderr.destroyed).toBe(true);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('revalidates an automatic candidate immediately before spawning', async () => {
    vi.mocked(ensureOutputDirectory).mockImplementation(async () => { executables.delete(userChrome); });
    const running = await launch();
    expect(running.exe.path).toBe(systemChrome);
    expect(vi.mocked(spawn).mock.calls.map(([command]) => command)).toEqual([systemChrome]);
  });

  it.each(['global', 'profile'] as const)('does not override an explicit %s path after ENOENT', async (scope) => {
    plans = ['ENOENT'];
    await expect(scope === 'global' ? launch(userChrome) : launch(undefined, userChrome))
      .rejects.toMatchObject({ code: 'ENOENT', message: expect.stringContaining(userChrome) });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('reports a configured path removed before spawn without choosing another installation', async () => {
    vi.mocked(ensureOutputDirectory).mockImplementation(async () => { executables.delete(userChrome); });
    await expect(launch(userChrome)).rejects.toThrow(`browser.executablePath not found: ${userChrome}`);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('does not turn a permission failure into a fallback launch', async () => {
    plans = ['EACCES'];
    await expect(launch()).rejects.toMatchObject({
      code: 'EACCES', errno: -13, syscall: 'spawn', path: userChrome,
      cause: expect.objectContaining({ code: 'EACCES', errno: -13, path: userChrome }),
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(children[0].eventNames()).toEqual([]);
  });

  it('bounds rediscovery when the alternative installation also disappears', async () => {
    plans = ['ENOENT', 'ENOENT'];
    await expect(launch()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(children.every((proc) => proc.eventNames().length === 0)).toBe(true);
  });

  it.each([false, true])('rejects an early bootstrap=%s exit without a readiness timeout', async (bootstrap) => {
    preferencesExist = !bootstrap;
    plans = ['exit'];
    await expect(launch()).rejects.toThrow('Chrome exited before startup completed');
    expect(vi.getTimerCount()).toBe(0);
    expect(children[0].eventNames()).toEqual([]);
  });

  it('interrupts an in-flight CDP probe and clears polling resources on a process error', async () => {
    const probeStarted = Promise.withResolvers<void>();
    const probe = Promise.withResolvers<ChromeVersion>();
    vi.mocked(readChromeVersion).mockImplementation(() => { probeStarted.resolve(); return probe.promise; });
    const launching = launch();
    const failed = expect(launching).rejects.toThrow('Chrome startup failed');
    await probeStarted.promise;
    children[0].emit('error', new Error('Chrome startup failed'));
    await failed;
    probe.reject(new Error('CDP closed'));
    expect(children[0].killed).toBe(true);
    expect(children[0].stderr.destroyed).toBe(true);
    expect(children[0].eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['bootstrap', 'cdp'] as const)('cancels the %s polling timer on a startup error', async (phase) => {
    preferencesExist = phase !== 'bootstrap';
    vi.mocked(readChromeVersion).mockRejectedValue(new Error('CDP not ready'));
    const failed = expect(launch()).rejects.toThrow('startup interrupted');
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    children[0].emit('error', new Error('startup interrupted'));
    await failed;
    expect(vi.getTimerCount()).toBe(0);
    expect(children[0].stderr.destroyed).toBe(true);
    expect(children[0].eventNames()).toEqual([]);
  });

  it('preserves stale-singleton recovery when Chrome exits before CDP is ready', async () => {
    vi.mocked(fs.readlinkSync).mockReturnValue('another-host-42');
    plans = [{
      exitCode: 1,
      stderr: 'profile appears to be in use by another chromium process',
      stderrDelayMs: 20,
    }, 'ready'];
    const launching = launch();
    await vi.advanceTimersByTimeAsync(19);
    expect(children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const running = await launching;
    expect(running.pid).toBe(children[1].pid);
    expect(children[0].stderr.destroyed).toBe(true);
    expect(children[0].eventNames()).toEqual([]);
  });

  it('bounds a stderr pipe that stays open after process exit and releases drain listeners', async () => {
    plans = [{ exitCode: 1, keepStderrOpen: true }];
    let failure: unknown;
    const launching = launch().catch((err: unknown) => { failure = err; });
    await vi.advanceTimersByTimeAsync(249);
    expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await launching;
    expect(failure).toMatchObject({ exitCode: 1, cause: expect.objectContaining({ exitCode: 1 }) });
    expect(children[0].stderr.destroyed).toBe(true);
    expect(children[0].stderr.listenerCount('end')).toBe(0);
    expect(children[0].stderr.listenerCount('close')).toBe(0);
    expect(children[0].stderr.listenerCount('error')).toBe(0);
    children[0].emit('close', 1, null);
    expect(children[0].eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])('retains redacted, bounded library diagnostics for bootstrap=%s', async (bootstrap) => {
    useLinux();
    preferencesExist = !bootstrap;
    plans = [{
      exitCode: 1,
      stderr: `error while loading shared libraries: libmissing.so\nBearer sensitive-token-12345\n${'x'.repeat(4000)}DIAGNOSTIC_TAIL`,
      stderrDelayMs: 20,
    }];
    let captured: Error | undefined;
    const launching = launch().catch((err: Error) => { captured = err; throw err; });
    const failed = expect(launching).rejects.toMatchObject({
      exitCode: 1,
      cause: expect.objectContaining({ exitCode: 1 }),
      message: expect.stringContaining(bootstrap ? 'profile bootstrap' : 'Chrome CDP'),
    });
    await vi.advanceTimersByTimeAsync(20);
    await failed;
    expect(captured?.message).toContain('libmissing.so');
    expect(captured?.message).toContain('port 18800 for profile "Cindy"');
    expect(captured?.message).toContain('Hint: If running in a container or as root');
    expect(captured?.message).toContain('Bearer [redacted]');
    expect(captured?.message).not.toContain('sensitive-token-12345');
    expect(captured?.message).not.toContain('DIAGNOSTIC_TAIL');
    const stderr = captured?.message.split('Chrome stderr:\n')[1];
    expect(stderr).toBeTypeOf('string');
    expect(stderr?.length).toBeLessThanOrEqual(CHROME_STDERR_HINT_MAX_CHARS);
  });

  it.each([false, true])('keeps display hints and full failure context for bootstrap=%s', async (bootstrap) => {
    useLinux();
    preferencesExist = !bootstrap;
    plans = [{ exitCode: 1, stderr: 'Missing X server or $DISPLAY', stderrDelayMs: 20 }];
    const failed = expect(launch(undefined, undefined, false)).rejects.toMatchObject({
      message: expect.stringMatching(/profile "Cindy".*[\s\S]*No DISPLAY\/X server/),
      exitCode: 1,
      cause: expect.objectContaining({ exitCode: 1 }),
    });
    await vi.advanceTimersByTimeAsync(20);
    await failed;
  });

  it.each([false, true])('rediscovers a disappeared Linux wrapped executable for bootstrap=%s', async (bootstrap) => {
    useLinux();
    preferencesExist = !bootstrap;
    plans = [{ exitCode: 127, removeExecutable: true, stderr: 'exec: Chrome: not found', stderrDelayMs: 20 }];
    if (bootstrap) plans.push('bootstrap');
    plans.push('ready');
    const launching = launch();
    await vi.advanceTimersByTimeAsync(20);
    const running = await launching;
    expect(running.exe.path).toBe(linuxAlternative);
    expect(vi.mocked(spawn).mock.calls.map(([command]) => command)).toEqual(
      bootstrap ? ['/bin/sh', '/bin/sh', '/bin/sh'] : ['/bin/sh', '/bin/sh'],
    );
    expect(vi.mocked(spawn).mock.calls[1][1]?.[2]).toBe(linuxAlternative);
    expect(children[0].stderr.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { exitCode: 127, removeExecutable: false, statError: undefined },
    { exitCode: 126, removeExecutable: true, statError: undefined },
    { exitCode: 1, removeExecutable: true, statError: undefined },
    { exitCode: 127, removeExecutable: true, statError: 'EACCES' },
  ])('does not infer missing Chrome from wrapped $exitCode with stat=$statError', async (input) => {
    useLinux();
    if (input.statError) statErrors.set(linuxChrome, input.statError);
    plans = [{ ...input, stderr: 'exec failed' }];
    await expect(launch()).rejects.toMatchObject({
      exitCode: input.exitCode,
      cause: expect.objectContaining({ exitCode: input.exitCode }),
    });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('passes Linux Xvfb DISPLAY and XAUTHORITY only to the spawned Chrome child without mutating process.env', async () => {
    useLinux();
    vi.stubEnv('DISPLAY', ':0');
    vi.stubEnv('XAUTHORITY', '/tmp/main-session-xauth');
    setBrowserLaunchDisplayEnvProvider(() => ({
      DISPLAY: ':99',
      XAUTHORITY: '/tmp/cindy-xvfb-99/Xauthority',
    }));
    try {
      plans = ['ready'];
      let unrelatedSpawnEnv: NodeJS.ProcessEnv | undefined;
      const launching = launch(undefined, undefined, false);
      unrelatedSpawnEnv = { ...process.env };
      const running = await launching;
      expect(running.exe.path).toBe(linuxChrome);

      const chromeSpawnOptions = vi.mocked(spawn).mock.calls[0]?.[2] as {
        env?: NodeJS.ProcessEnv;
      };
      expect(chromeSpawnOptions?.env?.DISPLAY).toBe(':99');
      expect(chromeSpawnOptions?.env?.XAUTHORITY).toBe('/tmp/cindy-xvfb-99/Xauthority');

      expect(unrelatedSpawnEnv.DISPLAY).toBe(':0');
      expect(unrelatedSpawnEnv.XAUTHORITY).toBe('/tmp/main-session-xauth');
      expect(process.env.DISPLAY).toBe(':0');
      expect(process.env.XAUTHORITY).toBe('/tmp/main-session-xauth');
    } finally {
      setBrowserLaunchDisplayEnvProvider(null);
    }
  });

  it.each([
    { label: 'explicit headed', headless: false as boolean | undefined },
    { label: 'auto mode', headless: undefined as boolean | undefined },
  ])(
    'sees active Xvfb in startup pre-check and reported headless state when parent host has no DISPLAY/WAYLAND_DISPLAY ($label)',
    async ({ headless }) => {
      useLinux();
      vi.stubEnv('DISPLAY', '');
      vi.stubEnv('WAYLAND_DISPLAY', '');
      vi.stubEnv('XAUTHORITY', '');
      setBrowserLaunchDisplayEnvProvider(() => ({
        DISPLAY: ':99',
        XAUTHORITY: '/tmp/cindy-xvfb-99/Xauthority',
      }));
      try {
        plans = ['ready'];
        const resolved = resolveBrowserConfig({
          ...(headless !== undefined ? { headless } : {}),
          defaultProfile: 'Cindy',
          profiles: { Cindy: { cdpPort: 18800, color: '#00D9C5' } },
        });
        const profile = resolveProfile(resolved, 'Cindy');
        if (!profile) throw new Error('test profile missing');

        const launching = launchOpenClawChrome(resolved, profile);
        const unrelatedSpawnEnv = { ...process.env };
        const running = await launching;

        expect(running.headless).toBe(false);
        const [spawnCmd, spawnArgs, spawnOpts] = vi.mocked(spawn).mock.calls[0] as [
          string,
          string[],
          { env?: NodeJS.ProcessEnv },
        ];
        expect(spawnCmd).toBeTruthy();
        expect(spawnArgs).toContain('--no-startup-window');
        expect(spawnArgs).not.toContain('--headless=new');
        expect(spawnOpts.env?.DISPLAY).toBe(':99');
        expect(spawnOpts.env?.XAUTHORITY).toBe('/tmp/cindy-xvfb-99/Xauthority');

        expect(unrelatedSpawnEnv.DISPLAY).toBe('');
        expect(unrelatedSpawnEnv.XAUTHORITY).toBe('');
        expect(process.env.DISPLAY).toBe('');
        expect(process.env.XAUTHORITY).toBe('');
      } finally {
        setBrowserLaunchDisplayEnvProvider(null);
      }
    },
  );

  it('aborts Chrome launch without spawning when the Linux virtual display exits during async preparation', async () => {
    useLinux();
    vi.stubEnv('DISPLAY', ':0');
    vi.stubEnv('XAUTHORITY', path.join(os.tmpdir(), 'main-session-xauth'));
    let calls = 0;
    setBrowserLaunchDisplayEnvProvider(() => {
      calls += 1;
      if (calls === 1) {
        return {
          DISPLAY: ':99',
          XAUTHORITY: path.join(os.tmpdir(), 'cindy-xvfb-99', 'Xauthority'),
        };
      }
      return null;
    });
    try {
      plans = ['ready'];
      await expect(launch(undefined, undefined, false)).rejects.toThrow(
        /AI virtual display exited before Chrome started/i,
      );
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      setBrowserLaunchDisplayEnvProvider(null);
    }
  });

  it('aborts Chrome launch when live virtual display endpoint verification fails right before spawn', async () => {
    useLinux();
    vi.stubEnv('DISPLAY', ':0');
    let verifyCalls = 0;
    setBrowserLaunchDisplayEnvProvider(() => ({
      DISPLAY: ':99',
      XAUTHORITY: path.join(os.tmpdir(), 'cindy-xvfb-99', 'Xauthority'),
      verify: async () => {
        verifyCalls += 1;
        return false;
      },
    }));
    try {
      plans = ['ready'];
      await expect(launch(undefined, undefined, false)).rejects.toThrow(
        /AI virtual display endpoint is no longer valid/i,
      );
      expect(verifyCalls).toBe(1);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      setBrowserLaunchDisplayEnvProvider(null);
    }
  });

  it('uses the refreshed live DISPLAY and XAUTHORITY when the virtual display changes before spawn', async () => {
    useLinux();
    vi.stubEnv('DISPLAY', '');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('XAUTHORITY', '');
    const staleAuth = path.join(os.tmpdir(), 'cindy-xvfb-99', 'Xauthority');
    const freshAuth = path.join(os.tmpdir(), 'cindy-xvfb-100', 'Xauthority');
    let providerCalls = 0;
    setBrowserLaunchDisplayEnvProvider(() => {
      providerCalls += 1;
      if (providerCalls === 1) {
        return { DISPLAY: ':99', XAUTHORITY: staleAuth, verify: async () => true };
      }
      return { DISPLAY: ':100', XAUTHORITY: freshAuth, verify: async () => true };
    });
    try {
      plans = ['ready'];
      const running = await launch(undefined, undefined, false);
      expect(running.headless).toBe(false);
      const chromeSpawnOptions = vi.mocked(spawn).mock.calls[0]?.[2] as {
        env?: NodeJS.ProcessEnv;
      };
      expect(chromeSpawnOptions?.env?.DISPLAY).toBe(':100');
      expect(chromeSpawnOptions?.env?.XAUTHORITY).toBe(freshAuth);
    } finally {
      setBrowserLaunchDisplayEnvProvider(null);
    }
  });

  it('re-verifies the virtual display before retrying after async ENOENT executable rediscovery and does not spawn a second process when Xvfb exits', async () => {
    useLinux();
    vi.stubEnv('OPENCLAW_CHILD_OOM_SCORE_ADJ', '0');
    vi.stubEnv('DISPLAY', ':0');
    vi.stubEnv('XAUTHORITY', path.join(os.tmpdir(), 'main-session-xauth'));
    const xvfbAuth = path.join(os.tmpdir(), 'cindy-xvfb-99', 'Xauthority');
    setBrowserLaunchDisplayEnvProvider(() => {
      if (vi.mocked(spawn).mock.calls.length === 0) {
        return {
          DISPLAY: ':99',
          XAUTHORITY: xvfbAuth,
          verify: async () => vi.mocked(spawn).mock.calls.length === 0,
        };
      }
      return null;
    });
    try {
      plans = ['ENOENT', 'ready'];
      await expect(launch(undefined, undefined, false)).rejects.toThrow(
        /AI virtual display exited before Chrome started/i,
      );
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      setBrowserLaunchDisplayEnvProvider(null);
    }
  });

  it('latches virtual display requirement when Xvfb appears after preflight and refuses to fall back to physical DISPLAY on ENOENT retry', async () => {
    useLinux();
    vi.stubEnv('OPENCLAW_CHILD_OOM_SCORE_ADJ', '0');
    vi.stubEnv('DISPLAY', ':0');
    vi.stubEnv('XAUTHORITY', path.join(os.tmpdir(), 'main-session-xauth'));
    const xvfbAuth = path.join(os.tmpdir(), 'cindy-xvfb-99', 'Xauthority');
    let providerCalls = 0;
    setBrowserLaunchDisplayEnvProvider(() => {
      providerCalls += 1;
      if (providerCalls === 1) return null;
      if (vi.mocked(spawn).mock.calls.length === 0) {
        return {
          DISPLAY: ':99',
          XAUTHORITY: xvfbAuth,
          verify: async () => vi.mocked(spawn).mock.calls.length === 0,
        };
      }
      return null;
    });
    try {
      plans = ['ENOENT', 'ready'];
      await expect(launch(undefined, undefined, false)).rejects.toThrow(
        /AI virtual display exited before Chrome started/i,
      );
      expect(spawn).toHaveBeenCalledTimes(1);
      const firstSpawnEnv = (vi.mocked(spawn).mock.calls[0]?.[2] as { env?: NodeJS.ProcessEnv })?.env;
      expect(firstSpawnEnv?.DISPLAY).toBe(':99');
      expect(firstSpawnEnv?.XAUTHORITY).toBe(xvfbAuth);
    } finally {
      setBrowserLaunchDisplayEnvProvider(null);
    }
  });

  it('uses explicit launchOptions.env consistently for headless calculation, args, and spawn without leaking virtual display env', async () => {
    useLinux();
    vi.stubEnv('DISPLAY', ':0');
    const verifySpy = vi.fn(async () => true);
    setBrowserLaunchDisplayEnvProvider(() => ({
      DISPLAY: ':99',
      XAUTHORITY: path.join(os.tmpdir(), 'cindy-xvfb-99', 'Xauthority'),
      verify: verifySpy,
    }));
    try {
      plans = ['ready'];
      const resolved = resolveBrowserConfig({
        defaultProfile: 'Cindy',
        profiles: { Cindy: { cdpPort: 18800, color: '#00D9C5' } },
      });
      const profile = resolveProfile(resolved, 'Cindy');
      if (!profile) throw new Error('test profile missing');
      const customAuth = path.join(os.tmpdir(), 'custom-caller-xauth');
      const running = await launchOpenClawChrome(resolved, profile, {
        env: { DISPLAY: ':42', XAUTHORITY: customAuth },
      });
      expect(running.headless).toBe(false);
      expect(verifySpy).not.toHaveBeenCalled();
      const chromeSpawnOptions = vi.mocked(spawn).mock.calls[0]?.[2] as {
        env?: NodeJS.ProcessEnv;
      };
      expect(chromeSpawnOptions?.env?.DISPLAY).toBe(':42');
      expect(chromeSpawnOptions?.env?.XAUTHORITY).toBe(customAuth);
    } finally {
      setBrowserLaunchDisplayEnvProvider(null);
    }
  });

  it('pins headed Linux Chrome to Ozone X11 and strips host Wayland env/overriding flags when targeting managed Xvfb', async () => {
    useLinux();
    vi.stubEnv('OPENCLAW_CHILD_OOM_SCORE_ADJ', '0');
    vi.stubEnv('DISPLAY', ':0');
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
    vi.stubEnv('WAYLAND_SOCKET', '7');
    vi.stubEnv('OZONE_PLATFORM', 'wayland');
    vi.stubEnv('ELECTRON_OZONE_PLATFORM_HINT', 'auto');
    const xvfbAuth = path.join(os.tmpdir(), 'cindy-xvfb-99', 'Xauthority');
    setBrowserLaunchDisplayEnvProvider(() => ({
      DISPLAY: ':99',
      XAUTHORITY: xvfbAuth,
      verify: async () => true,
    }));
    try {
      plans = ['ready'];
      const resolved = resolveBrowserConfig({
        headless: false,
        extraArgs: [
          '--ozone-platform=wayland',
          '--ozone-platform-hint',
          'auto',
          '--display=:0',
          '--disable-gpu-vsync',
        ],
        defaultProfile: 'Cindy',
        profiles: { Cindy: { cdpPort: 18800, color: '#00D9C5' } },
      });
      const profile = resolveProfile(resolved, 'Cindy');
      if (!profile) throw new Error('test profile missing');

      const running = await launchOpenClawChrome(resolved, profile);
      expect(running.headless).toBe(false);

      const [, spawnArgs, spawnOpts] = vi.mocked(spawn).mock.calls[0] as [
        string,
        string[],
        { env?: NodeJS.ProcessEnv },
      ];
      expect(spawnOpts.env?.DISPLAY).toBe(':99');
      expect(spawnOpts.env?.XAUTHORITY).toBe(xvfbAuth);
      expect(spawnOpts.env?.XDG_SESSION_TYPE).toBe('x11');
      expect(spawnOpts.env?.WAYLAND_DISPLAY).toBeUndefined();
      expect(spawnOpts.env?.WAYLAND_SOCKET).toBeUndefined();
      expect(spawnOpts.env?.OZONE_PLATFORM).toBeUndefined();
      expect(spawnOpts.env?.ELECTRON_OZONE_PLATFORM_HINT).toBeUndefined();

      expect(process.env.WAYLAND_DISPLAY).toBe('wayland-0');
      expect(process.env.XDG_SESSION_TYPE).toBe('wayland');

      expect(spawnArgs).not.toContain('--ozone-platform=wayland');
      expect(spawnArgs).not.toContain('--ozone-platform-hint');
      expect(spawnArgs).not.toContain('auto');
      expect(spawnArgs).not.toContain('--display=:0');
      expect(spawnArgs).toContain('--disable-gpu-vsync');
      expect(spawnArgs).toContain('--ozone-platform=x11');
      expect(spawnArgs).toContain('--ozone-platform-hint=x11');
      expect(spawnArgs).toContain('--display=:99');
    } finally {
      setBrowserLaunchDisplayEnvProvider(null);
    }
  });

  it('preserves Wayland env and extraArgs when no managed virtual display is active or when launchOptions.env is explicit', async () => {
    useLinux();
    vi.stubEnv('OPENCLAW_CHILD_OOM_SCORE_ADJ', '0');
    vi.stubEnv('DISPLAY', '');
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
    setBrowserLaunchDisplayEnvProvider(null);

    plans = ['ready', 'ready'];
    const resolved = resolveBrowserConfig({
      headless: false,
      extraArgs: ['--ozone-platform=wayland'],
      defaultProfile: 'Cindy',
      profiles: { Cindy: { cdpPort: 18800, color: '#00D9C5' } },
    });
    const profile = resolveProfile(resolved, 'Cindy');
    if (!profile) throw new Error('test profile missing');

    await launchOpenClawChrome(resolved, profile);
    const [, firstArgs, firstOpts] = vi.mocked(spawn).mock.calls[0] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv },
    ];
    expect(firstOpts.env?.WAYLAND_DISPLAY).toBe('wayland-0');
    expect(firstOpts.env?.XDG_SESSION_TYPE).toBe('wayland');
    expect(firstArgs).toContain('--ozone-platform=wayland');
    expect(firstArgs).not.toContain('--ozone-platform=x11');

    setBrowserLaunchDisplayEnvProvider(() => ({
      DISPLAY: ':99',
      XAUTHORITY: path.join(os.tmpdir(), 'cindy-xvfb-99', 'Xauthority'),
    }));
    try {
      await launchOpenClawChrome(resolved, profile, {
        env: { WAYLAND_DISPLAY: 'wayland-1', XDG_SESSION_TYPE: 'wayland' },
      });
      const [, secondArgs, secondOpts] = vi.mocked(spawn).mock.calls[1] as [
        string,
        string[],
        { env?: NodeJS.ProcessEnv },
      ];
      expect(secondOpts.env?.WAYLAND_DISPLAY).toBe('wayland-1');
      expect(secondOpts.env?.XDG_SESSION_TYPE).toBe('wayland');
      expect(secondOpts.env?.DISPLAY).toBeUndefined();
      expect(secondArgs).toContain('--ozone-platform=wayland');
      expect(secondArgs).not.toContain('--ozone-platform=x11');
    } finally {
      setBrowserLaunchDisplayEnvProvider(null);
    }
  });

  it.each(['global', 'profile'] as const)('keeps explicit Linux %s preference after wrapped disappearance', async (scope) => {
    useLinux();
    plans = [{ exitCode: 127, removeExecutable: true, stderr: 'exec: Chrome: not found' }];
    await expect(scope === 'global' ? launch(linuxChrome) : launch(undefined, linuxChrome))
      .rejects.toMatchObject({ exitCode: 127 });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('does not interpret an unwrapped application exit 127 as a shell exec failure', async () => {
    useLinux();
    vi.stubEnv('OPENCLAW_CHILD_OOM_SCORE_ADJ', '0');
    plans = [{ exitCode: 127, removeExecutable: true, stderr: 'application failed after launch' }];
    await expect(launch()).rejects.toMatchObject({ exitCode: 127 });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spawn).mock.calls[0][0]).toBe(linuxChrome);
  });

  it('bounds rediscovery when the second Linux wrapped installation disappears too', async () => {
    useLinux();
    plans = [
      { exitCode: 127, removeExecutable: true, stderr: 'exec: Chrome: not found' },
      { exitCode: 127, removeExecutable: true, stderr: 'exec: Chromium: not found' },
    ];
    await expect(launch()).rejects.toMatchObject({ exitCode: 127 });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(children.every((proc) => proc.stderr.destroyed)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('removes startup listeners on success but consumes later process errors until close', async () => {
    const running = await launch();
    const proc = children[0];
    expect(proc.listenerCount('exit')).toBe(0);
    expect(proc.listenerCount('spawn')).toBe(0);
    expect(proc.stderr.listenerCount('data')).toBe(0);
    proc.emit('error', new Error('late kill failure'));
    expect(running.pid).toBe(proc.pid);
    proc.kill('SIGTERM');
    expect(proc.eventNames()).toEqual([]);
  });
});

describe('Linux /proc/<pid>/cmdline exact managed Chrome matching', () => {
  it('matches both NUL-delimited argv and Chrome 157 space-collapsed single-string /proc/<pid>/cmdline', () => {
    const userDataDir = '/tmp/cindy-xvfb/browser/Cindy/user-data';

    const nulCmdline = Buffer.from(
      [
        '/opt/google/chrome/chrome',
        '--remote-debugging-port=18800',
        `--user-data-dir=${userDataDir}`,
        '--no-first-run',
        '--no-startup-window',
        '',
      ].join('\0'),
      'utf8',
    );
    const parsedNul = parseLinuxProcCmdline(nulCmdline);
    expect(parsedNul?.argv).not.toBeNull();
    expect(managedCommandHasExactArg(parsedNul!, '--remote-debugging-port=18800')).toBe(true);
    expect(managedCommandHasExactArg(parsedNul!, `--user-data-dir=${userDataDir}`)).toBe(true);

    const chrome157Collapsed = Buffer.from(
      `/opt/google/chrome/chrome --remote-debugging-port=18800 --user-data-dir=${userDataDir} --no-first-run --no-startup-window\0`,
      'utf8',
    );
    const parsedCollapsed = parseLinuxProcCmdline(chrome157Collapsed);
    expect(parsedCollapsed).not.toBeNull();
    expect(parsedCollapsed!.argv).toBeNull();
    expect(managedCommandHasExactArg(parsedCollapsed!, '--remote-debugging-port=18800')).toBe(true);
    expect(managedCommandHasExactArg(parsedCollapsed!, `--user-data-dir=${userDataDir}`)).toBe(true);

    const rawCollapsed = {
      argv: [
        `/opt/google/chrome/chrome --remote-debugging-port=18800 --user-data-dir=${userDataDir} --no-startup-window`,
      ],
      text: `/opt/google/chrome/chrome --remote-debugging-port=18800 --user-data-dir=${userDataDir} --no-startup-window`,
    };
    expect(managedCommandHasExactArg(rawCollapsed, `--user-data-dir=${userDataDir}`)).toBe(true);
    expect(managedCommandHasExactArg(rawCollapsed, '--remote-debugging-port=18800')).toBe(true);

    const spacedDir = '/home/user/My Cindy Profile/user-data';
    const spacedCollapsed = parseLinuxProcCmdline(
      `/opt/google/chrome/chrome --remote-debugging-port=18801 --user-data-dir=${spacedDir} --no-first-run\0`,
    )!;
    expect(managedCommandHasExactArg(spacedCollapsed, `--user-data-dir=${spacedDir}`)).toBe(true);
    expect(managedCommandHasExactArg(spacedCollapsed, '--remote-debugging-port=18801')).toBe(true);
  });

  it('rejects prefix collisions and unrelated paths in collapsed Linux cmdlines', () => {
    const userDataDir = '/tmp/cindy-xvfb/user-data';

    const backupProfile = parseLinuxProcCmdline(
      `/opt/google/chrome/chrome --remote-debugging-port=18800 --user-data-dir=${userDataDir}-backup --no-startup-window\0`,
    )!;
    expect(managedCommandHasExactArg(backupProfile, `--user-data-dir=${userDataDir}`)).toBe(false);

    const childProfile = parseLinuxProcCmdline(
      `/opt/google/chrome/chrome --remote-debugging-port=18800 --user-data-dir=${userDataDir}/nested --no-startup-window\0`,
    )!;
    expect(managedCommandHasExactArg(childProfile, `--user-data-dir=${userDataDir}`)).toBe(false);

    const spaceSuffixProfile = parseLinuxProcCmdline(
      `/opt/google/chrome/chrome --remote-debugging-port=18800 --user-data-dir=${userDataDir} 2 --no-startup-window\0`,
    )!;
    expect(managedCommandHasExactArg(spaceSuffixProfile, `--user-data-dir=${userDataDir}`)).toBe(
      false,
    );

    const dashSuffixProfile = parseLinuxProcCmdline(
      `/opt/google/chrome/chrome --remote-debugging-port=18800 --user-data-dir=${userDataDir} - copy --no-startup-window\0`,
    )!;
    expect(managedCommandHasExactArg(dashSuffixProfile, `--user-data-dir=${userDataDir}`)).toBe(
      false,
    );

    const nulWithFlagLikeDir = parseLinuxProcCmdline(
      [
        '/opt/google/chrome/chrome',
        '--remote-debugging-port=18800',
        `--user-data-dir=${userDataDir} --v2`,
        '--no-startup-window',
        '',
      ].join('\0'),
    )!;
    expect(nulWithFlagLikeDir.argv).not.toBeNull();
    expect(managedCommandHasExactArg(nulWithFlagLikeDir, `--user-data-dir=${userDataDir}`)).toBe(
      false,
    );

    const wrongPort = parseLinuxProcCmdline(
      `/opt/google/chrome/chrome --remote-debugging-port=188001 --user-data-dir=${userDataDir} --no-startup-window\0`,
    )!;
    expect(managedCommandHasExactArg(wrongPort, '--remote-debugging-port=18800')).toBe(false);
  });

  it('does not signal a sibling-profile Chrome during unresponsive recovery on collapsed or NUL-delimited Linux cmdlines', async () => {
    useLinux();
    const expectedDir = resolveOpenClawUserDataDir('Cindy');
    const ownerFilePath = path.join(expectedDir, MANAGED_CHROME_OWNER_FILE);
    const siblingPid = 4242;
    const portHex = (18800).toString(16).toUpperCase().padStart(4, '0');
    const procStat = `${siblingPid} (chrome) S 1 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0\n`;
    const newChildStat = `1001 (chrome) S 1 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 1000001 0 0\n`;
    const tcpTable = `sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n0: 0100007F:${portHex} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 99999 1 0\n`;

    const siblingCases: Array<{ label: string; raw: Buffer; ownerJson?: string }> = [
      {
        label: 'collapsed prefix-backup sibling',
        raw: Buffer.from(
          `${linuxChrome} --remote-debugging-port=18800 --user-data-dir=${expectedDir}-backup --no-startup-window\0`,
          'utf8',
        ),
      },
      {
        label: 'collapsed space-suffix sibling',
        raw: Buffer.from(
          `${linuxChrome} --remote-debugging-port=18800 --user-data-dir=${expectedDir} 2 --no-startup-window\0`,
          'utf8',
        ),
      },
      {
        label: 'collapsed dash-suffix sibling',
        raw: Buffer.from(
          `${linuxChrome} --remote-debugging-port=18800 --user-data-dir=${expectedDir} - copy --no-startup-window\0`,
          'utf8',
        ),
      },
      {
        label: 'collapsed ambiguous flag-like sibling directory with no owner record',
        raw: Buffer.from(
          `${linuxChrome} --remote-debugging-port=18800 --user-data-dir=${expectedDir} --v2 --no-startup-window\0`,
          'utf8',
        ),
      },
      {
        label: 'collapsed ambiguous flag-like sibling directory with stale recycled-PID owner record (different startTime)',
        raw: Buffer.from(
          `${linuxChrome} --remote-debugging-port=18800 --user-data-dir=${expectedDir} --v2 --no-startup-window\0`,
          'utf8',
        ),
        ownerJson: JSON.stringify({
          pid: siblingPid,
          startTime: '111111',
          cdpPort: 18800,
          userDataDir: expectedDir,
          hostname: os.hostname(),
        }),
      },
      {
        label: 'NUL-delimited argv with space + flag-like suffix',
        raw: Buffer.from(
          [
            linuxChrome,
            '--remote-debugging-port=18800',
            `--user-data-dir=${expectedDir} --v2`,
            '--no-startup-window',
            '',
          ].join('\0'),
          'utf8',
        ),
      },
    ];

    const sentSignals: Array<{ pid: number; signal: string | number | undefined }> = [];
    const writtenOwnerFiles: Array<{ file: string; body: string }> = [];
    const killMock = vi.fn((pid: number, signal?: string | number) => {
      if (pid === siblingPid && signal === 0) return true;
      sentSignals.push({ pid, signal });
      return true;
    });
    vi.stubGlobal('process', { ...process, platform: 'linux', kill: killMock });
    vi.mocked(diagnoseChromeCdp).mockResolvedValue({
      ok: false,
      code: 'websocket_health_command_timeout',
      cdpUrl: 'http://127.0.0.1:18800',
      httpReachable: true,
      wsReachable: false,
      detail: 'timeout',
    } as never);
    vi.mocked(ensurePortAvailable).mockRejectedValue(
      Object.assign(new Error('Port 18800 already in use'), { code: 'EADDRINUSE' }),
    );
    vi.mocked(fs.readlinkSync).mockImplementation((target) => {
      const p = String(target);
      if (p.endsWith('SingletonLock')) return `${os.hostname()}-${siblingPid}`;
      if (p === `/proc/${siblingPid}/fd/3`) return 'socket:[99999]';
      throw new Error(`unexpected readlink ${p}`);
    });
    vi.mocked(fs.readdirSync).mockImplementation(((target: fs.PathLike) => {
      if (String(target) === `/proc/${siblingPid}/fd`) return ['3'];
      return [];
    }) as typeof fs.readdirSync);
    vi.mocked(fs.writeFileSync).mockImplementation(((target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView) => {
      writtenOwnerFiles.push({ file: String(target), body: String(data) });
    }) as typeof fs.writeFileSync);

    try {
      for (const { raw, ownerJson } of siblingCases) {
        vi.mocked(fs.readFileSync).mockImplementation(((target: fs.PathOrFileDescriptor) => {
          const p = String(target);
          if (p === '/proc/net/tcp') return tcpTable;
          if (p === '/proc/net/tcp6') return '';
          if (p === `/proc/${siblingPid}/stat`) return procStat;
          if (p === `/proc/${siblingPid}/cmdline`) return raw;
          if (p === ownerFilePath && ownerJson !== undefined) return ownerJson;
          throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
        }) as typeof fs.readFileSync);

        expect(
          pidIsManagedChromeForProfile({ pid: siblingPid, cdpPort: 18800, userDataDir: expectedDir }),
        ).toBe(false);
        await expect(launch()).rejects.toMatchObject({ code: 'EADDRINUSE' });
      }
      expect(sentSignals).toEqual([]);

      let alive = true;
      killMock.mockImplementation((pid: number, signal?: string | number) => {
        if (pid === siblingPid && signal === 0) {
          if (!alive) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          return true;
        }
        sentSignals.push({ pid, signal });
        if (pid === siblingPid && signal === 'SIGTERM') alive = false;
        return true;
      });
      const validOwnerJson = JSON.stringify({
        pid: siblingPid,
        startTime: '987654',
        cdpPort: 18800,
        userDataDir: expectedDir,
        hostname: os.hostname(),
      });
      vi.mocked(fs.readFileSync).mockImplementation(((target: fs.PathOrFileDescriptor) => {
        const p = String(target);
        if (p === '/proc/net/tcp') return tcpTable;
        if (p === '/proc/net/tcp6') return '';
        if (p === `/proc/${siblingPid}/stat`) return procStat;
        if (p === '/proc/1001/stat') return newChildStat;
        if (p === `/proc/${siblingPid}/cmdline`) {
          return Buffer.from(
            `${linuxChrome} --remote-debugging-port=18800 --user-data-dir=${expectedDir} --no-startup-window\0`,
            'utf8',
          );
        }
        if (p === ownerFilePath) return validOwnerJson;
        throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
      }) as typeof fs.readFileSync);
      vi.mocked(ensurePortAvailable)
        .mockRejectedValueOnce(
          Object.assign(new Error('Port 18800 already in use'), { code: 'EADDRINUSE' }),
        )
        .mockResolvedValue(undefined);

      expect(
        pidIsManagedChromeForProfile({ pid: siblingPid, cdpPort: 18800, userDataDir: expectedDir }),
      ).toBe(true);
      const recovered = await launch();
      expect(sentSignals).toEqual([{ pid: siblingPid, signal: 'SIGTERM' }]);
      expect(recovered.pid).toBe(1001);
      expect(writtenOwnerFiles).toContainEqual({
        file: ownerFilePath,
        body: JSON.stringify({
          pid: 1001,
          startTime: '1000001',
          cdpPort: 18800,
          userDataDir: expectedDir,
          hostname: os.hostname(),
        }),
      });
    } finally {
      vi.mocked(ensurePortAvailable).mockReset().mockResolvedValue(undefined);
      vi.mocked(diagnoseChromeCdp).mockReset();
      vi.mocked(fs.readFileSync).mockReset();
      vi.mocked(fs.writeFileSync).mockReset();
      vi.mocked(fs.readdirSync).mockReset();
    }
  });

  it('requires independent launch-time owner proof on Darwin flat ps command lines', () => {
    const expectedDir = '/Users/test/Library/Application Support/Cindy/browser/Cindy/user-data';
    const ownerFilePath = path.join(expectedDir, MANAGED_CHROME_OWNER_FILE);
    const candidatePid = 7777;
    const liveStartTime = 'Fri Dec  4 12:00:00 2026';

    vi.stubGlobal('process', {
      ...process,
      platform: 'darwin',
      kill: vi.fn((pid: number, signal?: string | number) => pid === candidatePid && signal === 0),
    });
    vi.mocked(execFileSync).mockImplementation(((file: string, args?: readonly string[]) => {
      if (file === 'ps' && args?.includes('command=')) {
        return `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=18800 --user-data-dir=${expectedDir} --v2 --silent-launch\n`;
      }
      if (file === 'ps' && args?.includes('lstart=')) {
        return `${liveStartTime}\n`;
      }
      throw new Error(`unexpected execFileSync ${file}`);
    }) as typeof execFileSync);

    try {
      vi.mocked(fs.readFileSync).mockImplementation(((target: fs.PathOrFileDescriptor) => {
        throw Object.assign(new Error(`ENOENT ${String(target)}`), { code: 'ENOENT' });
      }) as typeof fs.readFileSync);
      expect(
        pidIsManagedChromeForProfile({ pid: candidatePid, cdpPort: 18800, userDataDir: expectedDir }),
      ).toBe(false);

      vi.mocked(fs.readFileSync).mockImplementation(((target: fs.PathOrFileDescriptor) => {
        if (String(target) === ownerFilePath) {
          return JSON.stringify({
            pid: candidatePid,
            startTime: 'Thu Dec  3 09:00:00 2026',
            cdpPort: 18800,
            userDataDir: expectedDir,
            hostname: os.hostname(),
          });
        }
        throw Object.assign(new Error(`ENOENT ${String(target)}`), { code: 'ENOENT' });
      }) as typeof fs.readFileSync);
      expect(
        pidIsManagedChromeForProfile({ pid: candidatePid, cdpPort: 18800, userDataDir: expectedDir }),
      ).toBe(false);

      vi.mocked(fs.readFileSync).mockImplementation(((target: fs.PathOrFileDescriptor) => {
        if (String(target) === ownerFilePath) {
          return JSON.stringify({
            pid: candidatePid,
            startTime: liveStartTime,
            cdpPort: 18800,
            userDataDir: expectedDir,
            hostname: os.hostname(),
          });
        }
        throw Object.assign(new Error(`ENOENT ${String(target)}`), { code: 'ENOENT' });
      }) as typeof fs.readFileSync);
      expect(
        pidIsManagedChromeForProfile({ pid: candidatePid, cdpPort: 18800, userDataDir: expectedDir }),
      ).toBe(true);
    } finally {
      vi.mocked(execFileSync).mockReset().mockImplementation(() => {
        throw new Error('no registered default browser');
      });
      vi.mocked(fs.readFileSync).mockReset();
    }
  });
});
