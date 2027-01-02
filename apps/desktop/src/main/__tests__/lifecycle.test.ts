import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { EventEmitter } from 'node:events';
import { resolveBusinessUserDataDir } from '../attachedClientDataCore.js';

const scanFork = vi.hoisted(() => vi.fn());
const electronPaths = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({
  utilityProcess: { fork: scanFork },
  app: {
    on: vi.fn(),
    isReady: () => false,
    quit: vi.fn(),
    exit: vi.fn(),
    getPath: () => electronPaths.userData,
    getVersion: () => '0.0.0-test',
  },
  BrowserWindow: { getAllWindows: () => [] },
  crashReporter: { start: vi.fn() },
}));

const nativePopupWebContentsIds = vi.hoisted(() => new Set<number>());
const resourceUsageWebContentsIds = vi.hoisted(() => new Set<number>());
const rsbWindowWebContentsIds = vi.hoisted(() => new Set<number>());
const reviewArtifactConfirmWebContentsIds = vi.hoisted(() => new Set<number>());

vi.mock('../rsb-browser-bridge/native-popup-surfaces', () => ({
  isRsbNativePopupWebContentsId: (webContentsId: number) =>
    nativePopupWebContentsIds.has(webContentsId),
}));

vi.mock('../resource-usage-window/registry.js', () => ({
  isResourceUsageWebContentsId: (webContentsId: number) =>
    resourceUsageWebContentsIds.has(webContentsId),
}));

vi.mock('../right-sidebar-window/registry.js', () => ({
  isRsbWindowWebContentsId: (webContentsId: number) => rsbWindowWebContentsIds.has(webContentsId),
}));


vi.mock('../reviewer/reviewArtifactConfirmWindowRegistry.js', () => ({
  isReviewArtifactConfirmWebContentsId: (webContentsId: number) =>
    reviewArtifactConfirmWebContentsIds.has(webContentsId),
}));

vi.mock('../cindy-brain/runtime/electronSandboxAdapter', () => ({
  isGhostSandboxWebContentsId: () => false,
}));

const mocks = vi.hoisted(() => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  disableDevTerminalMirror: vi.fn(),
  flushMainLogSync: vi.fn(),
  spawn: vi.fn(() => ({ unref: vi.fn() })),
}));

vi.mock('node:child_process', () => ({
  spawn: mocks.spawn,
}));

vi.mock('../logger', async () => {
  const actual = await vi.importActual<typeof import('../logger')>('../logger');
  return {
    ...actual,
    createLogger: () => mocks.logger,
    disableDevTerminalMirror: mocks.disableDevTerminalMirror,
    flushMainLogSync: mocks.flushMainLogSync,
  };
});

let watchdogTmpDir: string;
beforeEach(() => {
  watchdogTmpDir = mkdtempSync(join(tmpdir(), 'lifecycle-wd-'));
});
afterEach(() => {
  rmSync(watchdogTmpDir, { recursive: true, force: true });
});

async function freshLifecycle() {
  vi.resetModules();
  const lifecycle = await import('../lifecycle');
  lifecycle.prepareShutdownWatchdogScript({ tmpDir: watchdogTmpDir });
  return lifecycle;
}

type ProcessEventName =
  | 'SIGINT'
  | 'SIGTERM'
  | 'SIGBREAK'
  | 'exit'
  | 'uncaughtException'
  | 'unhandledRejection';

function snapshotProcessListeners(events: ProcessEventName[]) {
  const before = new Map(events.map((event) => [event, new Set(process.listeners(event))]));

  return {
    added(event: ProcessEventName) {
      const previous = before.get(event) ?? new Set();
      return process.listeners(event).filter((listener) => !previous.has(listener));
    },
    restore() {
      for (const event of events) {
        const previous = before.get(event) ?? new Set();
        for (const listener of process.listeners(event)) {
          if (!previous.has(listener)) {
            process.removeListener(event, listener);
          }
        }
      }
    },
  };
}

describe('runQuitDisposers', () => {
  it('disposes pending Skill discovery through the real quit registry', async () => {
    const lifecycle = await freshLifecycle();
    const child = new EventEmitter();
    const kill = vi.fn(() => true);
    scanFork.mockReturnValue(Object.assign(child, { kill, postMessage: vi.fn() }));
    const { scanLocalCustomizations } = await import('../skillhub/customizationScanHost');
    const scan = scanLocalCustomizations('pi', {});
    expect(kill).not.toHaveBeenCalled();
    await lifecycle.runQuitDisposers();
    expect((await scan).errors[0].message).toContain('stopped');
    expect(kill).toHaveBeenCalledOnce();
    expect((await scanLocalCustomizations('pi', {})).errors[0].message).toContain('stopped');
    expect(scanFork).toHaveBeenCalledOnce();
  });

  it('keeps the bootstrap quit budget open for an in-flight mode write and restoration', async () => {
    vi.useFakeTimers();
    const { onQuit, runQuitDisposers, SHUTDOWN_HARD_KILL_GRACE_SECONDS } = await freshLifecycle();
    const source = readFileSync(join(__dirname, '../bootstrap-electron.ts'), 'utf8');
    const budget = Number(source.match(/installQuitHandler\((\d+)(?:,|\);)/)?.[1]);
    expect(budget).toBeLessThan(SHUTDOWN_HARD_KILL_GRACE_SECONDS * 1000);
    const events: string[] = [];
    onQuit('remote-desktop-restore', async () => {
      for (const step of ['in-flight-write', 'restore-mode', 'display-projection']) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        events.push(step);
      }
    }, 'async');
    onQuit('after-restoration', () => { events.push('post-async'); }, 'post-async');
    const quitting = runQuitDisposers(budget);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(events).toEqual(['in-flight-write', 'restore-mode']);
    await vi.advanceTimersByTimeAsync(1);
    await quitting;
    expect(events).toEqual(['in-flight-write', 'restore-mode', 'display-projection', 'post-async']);
  });

  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs sync → async → post-async in order', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    const log: string[] = [];

    onQuit('a-sync', () => { log.push('a-sync'); }, 'sync');
    onQuit('b-async', async () => {
      await new Promise((r) => setTimeout(r, 10));
      log.push('b-async');
    }, 'async');
    onQuit('c-post', async () => {
      await new Promise((r) => setTimeout(r, 5));
      log.push('c-post');
    }, 'post-async');

    await runQuitDisposers(1000);

    expect(log).toEqual(['a-sync', 'b-async', 'c-post']);
  });

  it('tells the quit observer about each step that did not finish cleanly', async () => {
    const { onQuit, runQuitDisposers, observeQuitSteps } = await freshLifecycle();
    const observer = { fault: vi.fn(), completed: vi.fn() };
    observeQuitSteps(observer);
    await runQuitDisposers(20);
    expect(observer.fault).not.toHaveBeenCalled();
    onQuit('sync-throws', () => { throw new Error('sync'); }, 'sync');
    onQuit('sync-promise', (() => Promise.resolve()) as never, 'sync');
    onQuit('async-throws', async () => { throw new Error('async'); }, 'async');
    onQuit('async-hangs', () => new Promise<void>(() => {}), 'async');
    onQuit('post-throws', async () => { throw new Error('post'); }, 'post-async');
    onQuit('post-hangs', () => new Promise<void>(() => {}), 'post-async');
    onQuit('post-throws-sync', () => { throw new Error('post sync'); }, 'post-async');
    await runQuitDisposers(20);
    expect(observer.fault).toHaveBeenCalledTimes(7);
    expect(observer.completed).not.toHaveBeenCalled();
  });

  let imRegistration: string | undefined;
  function imQuitRegistration() {
    if (imRegistration) return imRegistration;
    const source = ts.createSourceFile('bootstrap-electron.ts', readFileSync(join(__dirname, '../bootstrap-electron.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
    const registration = source.statements.find(node => ts.isExpressionStatement(node)
      && ts.isCallExpression(node.expression) && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === 'onQuit' && ts.isStringLiteral(node.expression.arguments[0]!)
      && node.expression.arguments[0].text === 'im');
    if (!registration) throw new Error('Missing IM quit handler');
    imRegistration = ts.transpileModule(registration.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    return imRegistration;
  }

  it.each(['recheck', 'both', 'mismatch', 'legacy', 'routines', 'custom-version', 'postponed', 'outside-applications', 'success', 'retire', 'launch', 'withdrawn', 'withdrawn-late'])(
    'settles IM once before post-async cleanup during handover (%s)', async mode => {
      vi.useFakeTimers();
      const { onQuit, runQuitDisposers, observeQuitSteps } = await freshLifecycle();
      const fault = vi.fn(), after = vi.fn(), launch = vi.fn();
      observeQuitSteps({ fault, completed: vi.fn() });
      const refused = new Error('Invalid managed Host release');
      const disconnectError = new Error('IM disconnect failed');
      const restoreSelection = vi.fn();
      const proceed = Object.assign(
        vi.fn(async () => {
          if (mode === 'launch') throw refused;
          launch();
        }),
        { restoreCustomVersionSelection: restoreSelection },
      );
      const reopenAfterFailedSwitch = vi.fn();
      let withdrawn = mode === 'withdrawn';
      const pendingManagedRetirement = vi.fn(() => {
        if (mode === 'recheck' || mode === 'both') throw refused;
        return ['mismatch', 'legacy', 'routines', 'custom-version', 'postponed', 'outside-applications'].includes(mode) ? undefined : proceed;
      });
      let finish!: () => void;
      const closed = new Promise<void>(resolve => { finish = resolve; });
      const stopImConnection = vi.fn(async (_reason: string) => {
        await closed;
        if (mode === 'both') throw disconnectError;
      });
      const retireDesktopTransports = vi.fn(async (_profile, _owner, mayRetire: () => boolean, close: () => Promise<void>) => {
        expect(mayRetire()).toBe(true);
        await close();
        withdrawn = mode === 'withdrawn-late';
        if (mode === 'retire' || !mayRetire()) throw refused;
      });
      const cliRestoreSelection = vi.fn();
      const deps = {
        onQuit, resolveBusinessUserDataDir, pendingManagedRetirement, stopImConnection, retireDesktopTransports,
        hasManagedRetirement: () => !['legacy', 'routines', 'custom-version', 'postponed', 'outside-applications'].includes(mode),
        managedSwitchPostponed: () => mode === 'postponed',
        prepareCustomVersionForHandoverWithRollback: () => ({
          ready: mode !== 'custom-version',
          restoreIfAborted: cliRestoreSelection,
        }),
        routineHandover: { blocked: async () => mode === 'routines' },
        process: { platform: 'darwin', argv: ['--handover-to-host'], env: {} },
        app: { isPackaged: true, getPath: () => watchdogTmpDir, hasSingleInstanceLock: () => true },
        isAppSessionBoundaryPending: () => false,
        installedHandoverSwitch: () => ({ withdrawn: () => withdrawn, outsideApplications: () => mode === 'outside-applications' }), reopenAfterFailedSwitch,
        getActiveAppSession: () => ({ dataOwnerId: 'synthetic', generation: 1 }),
        fs: { existsSync: () => mode === 'launch' },
        path: { join },
        CURRENT_CINDY_REGION: 'global',
        linuxCutoverPaths: () => ({ receipt: join(watchdogTmpDir, 'linux-receipt') }),
      };
      new Function(...Object.keys(deps), imQuitRegistration())(...Object.values(deps));
      onQuit('after-im', after, 'post-async');
      const quitting = runQuitDisposers();
      await vi.advanceTimersByTimeAsync(0);
      const ordinary = ['recheck', 'both', 'mismatch', 'routines', 'custom-version', 'postponed', 'outside-applications', 'withdrawn'].includes(mode);
      expect(stopImConnection.mock.calls).toEqual([[ordinary ? 'quit' : 'profile-handover']]);
      expect(after).not.toHaveBeenCalled();
      expect(proceed).not.toHaveBeenCalled();
      finish();
      await quitting;
      expect(after).toHaveBeenCalledOnce();
      expect(stopImConnection).toHaveBeenCalledOnce();
      expect(retireDesktopTransports).toHaveBeenCalledTimes(ordinary ? 0 : 1);
      expect(proceed).toHaveBeenCalledTimes(mode === 'success' || mode === 'launch' ? 1 : 0);
      expect(launch).toHaveBeenCalledTimes(mode === 'success' ? 1 : 0);
      expect(pendingManagedRetirement).toHaveBeenCalledTimes(mode === 'withdrawn' ? 0 : 1);
      expect(restoreSelection).toHaveBeenCalledTimes(mode === 'retire' || mode === 'withdrawn-late' ? 1 : 0);
      expect(reopenAfterFailedSwitch).toHaveBeenCalledTimes(['recheck', 'both', 'retire', 'withdrawn-late'].includes(mode) ? 1 : 0);
      expect(cliRestoreSelection).not.toHaveBeenCalled();
      expect(fault).toHaveBeenCalledTimes(['recheck', 'both', 'retire', 'launch', 'withdrawn-late'].includes(mode) ? 1 : 0);
      if (mode === 'both') expect(mocks.logger.error.mock.calls[0]?.[1].errors).toEqual([refused, disconnectError]);
      else if (mode === 'recheck') expect(mocks.logger.error.mock.calls[0]?.[1]).toBe(refused);
    },
  );

  it.each([false, true])('keeps real bootstrap usage reporting, Codex and DB dependencies until Maker settles or times out (timeout=%s)', async (timesOut) => {
    vi.useFakeTimers();
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    const source = ts.createSourceFile('bootstrap-electron.ts', readFileSync(join(__dirname, '../bootstrap-electron.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
    const names = new Set(['shutdown-maker', 'lsp-pool', 'pi-subagent-final-sweep', 'codex-env', 'codex-proxy', 'remote-ssh-pool', 'message-persistence', 'db-client', 'local-db-close', 'company-reporting']);
    const registrations: Array<{ name: string; phase: 'sync' | 'async' | 'post-async' }> = [];
    const startupRegistrations: typeof registrations = [];
    function collect(node: ts.Node): void {
      ts.forEachChild(node, collect);
      if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'onQuit') return;
      const [name, handler, phase] = node.arguments;
      if (!name || !ts.isStringLiteral(name) || !names.has(name.text)) return;
      if (name.text === 'message-persistence') expect(handler?.getText(source)).toBe('drainPersistQueue');
      const value = phase ? (ts.isStringLiteral(phase) ? phase.text : null) : 'sync';
      if (value !== 'sync' && value !== 'async' && value !== 'post-async') throw new Error('invalid quit phase');
      const target = ts.isSourceFile(node.parent.parent) ? registrations : startupRegistrations;
      target.push({ name: name.text, phase: value });
    }
    collect(source);
    registrations.push(...startupRegistrations);
    const events: string[] = [];
    let finish!: () => void;
    const maker = new Promise<void>((resolve) => { finish = resolve; });
    let finishWrite!: () => void;
    const pendingWrite = new Promise<void>((resolve) => { finishWrite = resolve; });
    for (const { name, phase } of registrations) {
      onQuit(name, async () => {
        if (name === 'shutdown-maker') await maker;
        events.push(name);
        if (name === 'message-persistence') await pendingWrite;
      }, phase);
    }
    const quit = runQuitDisposers(100);
    await vi.advanceTimersByTimeAsync(10);
    expect(events).toEqual(['lsp-pool']);
    if (timesOut) await vi.advanceTimersByTimeAsync(100);
    else finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).not.toContain('db-client');
    expect(events).not.toContain('local-db-close');
    expect(events.at(-1)).toBe('message-persistence');
    finishWrite();
    await quit;
    expect(registrations).toHaveLength(names.size);
    expect(events).toEqual([
      'lsp-pool', ...(timesOut ? [] : ['shutdown-maker']), 'pi-subagent-final-sweep',
      'codex-env', 'codex-proxy', 'remote-ssh-pool', 'message-persistence', 'db-client', 'local-db-close', 'company-reporting',
    ]);
    finish();
  });

  it('sync disposer that throws does not block subsequent disposers', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    const log: string[] = [];

    onQuit('throws', () => { throw new Error('boom'); }, 'sync');
    onQuit('after', () => { log.push('after'); }, 'sync');

    await runQuitDisposers(1000);

    expect(log).toEqual(['after']);
  });

  it('async disposers run concurrently', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    const start = Date.now();

    onQuit('one', () => new Promise<void>((r) => setTimeout(r, 50)), 'async');
    onQuit('two', () => new Promise<void>((r) => setTimeout(r, 50)), 'async');

    await runQuitDisposers(1000);

    expect(Date.now() - start).toBeLessThan(90);
  });

  it('async phase honors timeout — post-async still runs after timeout', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    let postRan = false;

    onQuit('hang', () => new Promise(() => { }), 'async');
    onQuit('post', () => { postRan = true; }, 'post-async');

    const start = Date.now();
    await runQuitDisposers(50);
    const elapsed = Date.now() - start;

    expect(postRan).toBe(true);
    expect(elapsed).toBeLessThan(200);
  });

  it('post-async disposer that never resolves is bounded by timeout — later post-async still runs', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    let laterRan = false;

    onQuit('hang-post', () => new Promise(() => { }), 'post-async');
    onQuit('later-post', () => { laterRan = true; }, 'post-async');

    const start = Date.now();
    await runQuitDisposers(50);
    const elapsed = Date.now() - start;

    expect(laterRan).toBe(true);
    expect(elapsed).toBeLessThan(500);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('post-async disposer "hang-post" timed out after 50ms'),
    );
  });

  it('rejected async disposer does not break the chain', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    let postRan = false;

    onQuit('rejects', async () => { throw new Error('async-boom'); }, 'async');
    onQuit('ok', async () => { }, 'async');
    onQuit('post', () => { postRan = true; }, 'post-async');

    await runQuitDisposers(500);

    expect(postRan).toBe(true);
  });

  it('logs sync, async and post-async phases with disposer progress', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    onQuit('sync-one', () => {}, 'sync');
    onQuit('async-one', async () => {}, 'async');
    onQuit('post-one', () => {}, 'post-async');

    await runQuitDisposers(1000);

    const info = mocks.logger.info.mock.calls.map(([message]) => String(message));
    expect(info).toEqual([
      'quitDisposers sync phase start count=1',
      'quitDisposers sync disposer "sync-one" begin',
      'quitDisposers sync phase done completed=1/1',
      'quitDisposers async phase start count=1 names=["async-one"]',
      'quitDisposers async disposer "async-one" settled completed=1/1 pending=[]',
      'quitDisposers async phase done completed=1/1',
      'quitDisposers post-async phase start count=1',
      'quitDisposers post-async disposer "post-one" begin',
      'quitDisposers post-async disposer "post-one" done',
      'quitDisposers post-async phase done completed=1/1',
    ]);
  });

  it('lists only pending async disposers in the timeout warning and completion progress', async () => {
    vi.useFakeTimers();
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    onQuit('fast', async () => {}, 'async');
    onQuit('slow', () => new Promise<void>(() => {}), 'async');
    onQuit('slower', () => new Promise<void>(() => {}), 'async');

    const quitting = runQuitDisposers(50);
    await vi.advanceTimersByTimeAsync(50);
    await quitting;

    const info = mocks.logger.info.mock.calls.map(([message]) => String(message));
    expect(info).toContain(
      'quitDisposers async disposer "fast" settled completed=1/3 pending=["slow", "slower"]',
    );
    expect(info).toContain('quitDisposers async phase start count=3 names=["fast", "slow", "slower"]');
    const warnings = mocks.logger.warn.mock.calls.map(([message]) => String(message));
    expect(warnings).toEqual([
      'async disposers timed out after 50ms — proceeding to post-async pending=["slow", "slower"]',
    ]);
  });

  it('keeps logging later disposers and fault counts when disposers throw or time out', async () => {
    vi.useFakeTimers();
    const { onQuit, runQuitDisposers, observeQuitSteps } = await freshLifecycle();
    const observer = { fault: vi.fn(), completed: vi.fn() };
    observeQuitSteps(observer);
    onQuit('sync-throw', () => { throw new Error('sync'); }, 'sync');
    onQuit('sync-after', () => {}, 'sync');
    onQuit('async-throw', async () => { throw new Error('async'); }, 'async');
    onQuit('async-hang', () => new Promise<void>(() => {}), 'async');
    onQuit('post-hang', () => new Promise<void>(() => {}), 'post-async');
    onQuit('post-after', () => {}, 'post-async');

    const quitting = runQuitDisposers(5);
    await vi.advanceTimersByTimeAsync(5);
    await vi.advanceTimersByTimeAsync(5);
    await quitting;

    expect(observer.fault).toHaveBeenCalledTimes(4);
    const info = mocks.logger.info.mock.calls.map(([message]) => String(message));
    expect(info).toContain('quitDisposers sync disposer "sync-after" begin');
    expect(info).toContain('quitDisposers sync phase done completed=1/2');
    expect(info).toContain(
      'quitDisposers async disposer "async-throw" settled completed=1/2 pending=["async-hang"]',
    );
    expect(info).toContain('quitDisposers post-async disposer "post-after" begin');
    expect(info).toContain('quitDisposers post-async disposer "post-after" done');
    expect(info).toContain('quitDisposers post-async phase done completed=1/2');
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'post-async disposer "post-hang" timed out after 5ms — continuing',
    );
  });

  it('sanitizes and redacts disposer names in progress logs', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    onQuit('svc\napi_key=sk-abcdefghijk\x07', () => {}, 'sync');
    onQuit('', () => {}, 'post-async');

    await runQuitDisposers(1000);

    const info = mocks.logger.info.mock.calls.map(([message]) => String(message));
    expect(info).toContain('quitDisposers sync disposer "svc api_key=[REDACTED_KEY]" begin');
    expect(info).toContain('quitDisposers post-async disposer "unnamed" begin');
    for (const line of info) {
      expect(line).not.toMatch(/[\r\n\x00-\x1f\x7f]/);
      expect(line).not.toContain('sk-abcdefghijk');
    }
  });
});

describe('armShutdownHardKillWatchdog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function fakeSpawn() {
    const child = { once: vi.fn(), unref: vi.fn() };
    const spawn = vi.fn(() => child);
    return { spawn, child };
  }

  it('POSIX (darwin): /bin/sh 捕获 lstart → sleep → lstart+command 双校验后 kill -9 — detached + ignore + unref', async () => {
    const { armShutdownHardKillWatchdog, SHUTDOWN_HARD_KILL_GRACE_SECONDS } =
      await freshLifecycle();
    const { spawn, child } = fakeSpawn();

    armShutdownHardKillWatchdog({
      spawn,
      pid: 12345,
      platform: 'darwin',
      execPath: '/Apps/Cindy Test/Electron',
    });

    expect(spawn).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawn.mock.calls[0] as unknown as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(cmd).toBe('/bin/sh');
    expect(args).toEqual([
      '-c',
      'started="$(ps -p 12345 -o lstart= 2>/dev/null)"; '
      + '[ -n "$started" ] || exit 0; '
      + `sleep ${SHUTDOWN_HARD_KILL_GRACE_SECONDS}; `
      + '[ "$(ps -p 12345 -o lstart= 2>/dev/null)" = "$started" ] && '
      + "ps -p 12345 -o command= 2>/dev/null | grep -qF '/Apps/Cindy Test/Electron' && "
      + 'kill -9 12345 2>/dev/null',
    ]);
    expect(opts).toEqual({ detached: true, stdio: 'ignore' });
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(mocks.logger.info).toHaveBeenCalledWith(
      expect.stringContaining(`grace=${SHUTDOWN_HARD_KILL_GRACE_SECONDS}s`),
    );
  });

  it('win32: wscript 单进程 watchdog — CreationDate+ExecutablePath 双校验, 无 PowerShell、无子进程', async () => {
    const { armShutdownHardKillWatchdog, prepareShutdownWatchdogScript, SHUTDOWN_HARD_KILL_GRACE_SECONDS } =
      await freshLifecycle();
    const { spawn, child } = fakeSpawn();
    const scriptPath = prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir })!;

    armShutdownHardKillWatchdog({
      spawn,
      pid: 67890,
      platform: 'win32',
      execPath: 'C:\\Cindy\\Cindy.exe',
      tmpDir: watchdogTmpDir,
    });

    expect(spawn).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawn.mock.calls[0] as unknown as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(cmd).toBe(
      `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\wscript.exe`,
    );
    expect(scriptPath).toMatch(/cindy-wd-/);
    expect(scriptPath).toMatch(/watchdog\.js$/);
    expect(args).toEqual([
      '//B',
      '//E:JScript',
      scriptPath,
      '67890',
      String(SHUTDOWN_HARD_KILL_GRACE_SECONDS * 1000),
      'C:\\Cindy\\Cindy.exe',
    ]);
    expect(opts).toEqual({ detached: true, windowsHide: true, stdio: 'ignore' });
    expect(child.unref).toHaveBeenCalledTimes(1);

    expect(existsSync(scriptPath)).toBe(true);
    const content = readFileSync(scriptPath, 'utf8');
    expect(content).toContain('CreationDate');
    expect(content).toContain('ExecutablePath');
    expect(content).toContain('WScript.Sleep(graceMs)');
    expect(content).toContain('.Terminate()');
    expect(content.toLowerCase()).not.toContain('powershell');
    expect(content).toMatch(/^[\x00-\x7f]*$/);
    expect(content).not.toMatch(/\b(const|let)\b|=>/);
  });

  it('prepareShutdownWatchdogScript: 非 win32 no-op; win32 幂等复用同一路径 (mkdtemp 唯一目录)', async () => {
    const { prepareShutdownWatchdogScript } = await freshLifecycle();

    expect(
      prepareShutdownWatchdogScript({ platform: 'darwin', tmpDir: watchdogTmpDir }),
    ).toBeNull();

    const first = prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir });
    expect(first).not.toBeNull();
    expect(first!).toMatch(/cindy-wd-/);
    expect(first!).toMatch(/watchdog\.js$/);
    expect(existsSync(first!)).toBe(true);
    expect(
      prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: join(watchdogTmpDir, 'other') }),
    ).toBe(first);
  });

  it('win32: 缓存路径被外部删除后重新生成到新目录', async () => {
    const { prepareShutdownWatchdogScript } = await freshLifecycle();
    const first = prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir })!;
    expect(existsSync(first)).toBe(true);
    rmSync(first);
    const second = prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir })!;
    expect(second).not.toBe(first);
    expect(existsSync(second)).toBe(true);
    expect(second).toMatch(/watchdog\.js$/);
  });

  it('win32: watchdog 脚本写盘失败 → 共享 spawn 失败预算, 耗尽打缺席标记, 不 throw', async () => {
    vi.resetModules();
    const { armShutdownHardKillWatchdog } = await import('../lifecycle');
    const child = { once: vi.fn(), unref: vi.fn() };
    const spawn = vi.fn(() => child);

    expect(() =>
      armShutdownHardKillWatchdog({
        spawn,
        pid: 1,
        platform: 'win32',
        execPath: 'C:\\Cindy\\Cindy.exe',
        tmpDir: join(watchdogTmpDir, 'missing', 'deep'),
      }),
    ).not.toThrow();

    expect(spawn).not.toHaveBeenCalled();
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('external kill backstop ABSENT'),
      expect.any(Error),
    );
  });

  it('is idempotent — a second arm does not spawn again', async () => {
    const { armShutdownHardKillWatchdog } = await freshLifecycle();
    const { spawn } = fakeSpawn();

    armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' });
    armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' });

    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('async spawn "error" event is warn-logged, not an uncaughtException (review P1)', async () => {
    const { armShutdownHardKillWatchdog } = await freshLifecycle();
    const { spawn, child } = fakeSpawn();

    armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' });

    expect(child.once).toHaveBeenCalledWith('error', expect.any(Function));
    const errorListener = child.once.mock.calls[0][1] as (err: Error) => void;
    expect(() => errorListener(new Error('ENOENT'))).not.toThrow();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('watchdog process failed to start'),
      expect.any(Error),
    );
  });

  it('tolerates fake spawn children without once() (listener attach is optional)', async () => {
    const { armShutdownHardKillWatchdog } = await freshLifecycle();
    const child = { unref: vi.fn() };
    const spawn = vi.fn(() => child);

    expect(() =>
      armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' }),
    ).not.toThrow();
    expect(child.unref).toHaveBeenCalledTimes(1);
  });

  it('spawn throwing does not propagate (watchdog failure must not block shutdown)', async () => {
    const { armShutdownHardKillWatchdog } = await freshLifecycle();
    const spawn = vi.fn(() => {
      throw new Error('spawn-boom');
    });

    expect(() =>
      armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' }),
    ).not.toThrow();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('watchdog process failed to start'),
      expect.any(Error),
    );
  });

  it('async spawn "error" retries within the 3-attempt budget, then marks the backstop ABSENT (review ×2)', async () => {
    const { armShutdownHardKillWatchdog } = await freshLifecycle();
    const children: Array<{ once: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn> }> = [];
    const spawn = vi.fn(() => {
      const child = { once: vi.fn(), unref: vi.fn() };
      children.push(child);
      return child;
    });

    armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' });
    expect(spawn).toHaveBeenCalledTimes(1);
    (children[0].once.mock.calls[0][1] as (err: Error) => void)(new Error('EACCES'));
    expect(spawn).toHaveBeenCalledTimes(2);
    (children[1].once.mock.calls[0][1] as (err: Error) => void)(new Error('EACCES'));
    expect(spawn).toHaveBeenCalledTimes(3);
    (children[2].once.mock.calls[0][1] as (err: Error) => void)(new Error('EACCES'));
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('external kill backstop ABSENT'),
      expect.any(Error),
    );
    armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' });
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it('sync spawn failure consumes the shared budget and marks ABSENT on exhaustion (review)', async () => {
    const { armShutdownHardKillWatchdog } = await freshLifecycle();
    const failingSpawn = vi.fn(() => {
      throw new Error('spawn-boom');
    });
    armShutdownHardKillWatchdog({ spawn: failingSpawn, pid: 1, platform: 'darwin' });
    expect(failingSpawn).toHaveBeenCalledTimes(3);
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('external kill backstop ABSENT'),
      expect.any(Error),
    );

    const { spawn } = fakeSpawn();
    armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' });
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('installQuitHandler render-process-gone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativePopupWebContentsIds.clear();
    resourceUsageWebContentsIds.clear();
    rsbWindowWebContentsIds.clear();
    reviewArtifactConfirmWebContentsIds.clear();
  });

  type RenderGoneHandler = (
    event: unknown,
    webContents: {
      id: number;
      isDestroyed(): boolean;
      getType(): string;
      reload?: () => void;
      getOSProcessId?: () => number;
    },
    details: { reason: string; exitCode: number },
  ) => void;

  const expectedElectronVersion = () => process.versions.electron ?? 'unknown';

  async function installAndGrabHandler(mainContents?: object) {
    const snapshot = snapshotProcessListeners([
      'SIGINT',
      'SIGTERM',
      'SIGBREAK',
      'exit',
      'uncaughtException',
      'unhandledRejection',
    ]);
    const { installQuitHandler, trackMainWindow, onFatalShutdown } = await freshLifecycle();
    const fatal = vi.fn();
    onFatalShutdown(fatal);
    function openWindow(contents: object, isQuitting = () => false) {
      const window = Object.assign(new EventEmitter(), { webContents: contents });
      trackMainWindow(window as unknown as Electron.BrowserWindow, isQuitting);
      return window;
    }
    if (mainContents) openWindow(mainContents);
    installQuitHandler(50);
    const { app } = await import('electron');
    const onMock = vi.mocked(app.on);
    const call = (onMock.mock.calls as unknown as Array<[string, unknown]>).find(
      ([event]) => event === 'render-process-gone',
    );
    expect(call).toBeDefined();
    return {
      openWindow, fatal,
      handler: call![1] as unknown as RenderGoneHandler,
      app,
      restore: () => snapshot.restore(),
    };
  }

  it.each(['cleanup first', 'crash first'])('preserves the main crash reason with %s', async (order) => {
    const { openWindow, handler, fatal, app, restore } = await installAndGrabHandler();
    try {
      const contents = { id: 42, isDestroyed: () => true, getType: () => 'window' };
      const window = openWindow(contents);
      window.emit('close');
      if (order === 'cleanup first') window.emit('closed');
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      if (order === 'crash first') window.emit('closed');
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(fatal.mock.calls).toEqual([['render-process-gone:oom']]);
    } finally {
      restore();
    }
  });

  it.each(['replaced', 'expected close'])('isolates late events from a %s main window', async (reason) => {
    const { openWindow, handler, fatal, app, restore } = await installAndGrabHandler();
    try {
      const old = { id: 42, isDestroyed: () => false, getType: () => 'window' };
      const window = openWindow(old, () => reason === 'expected close');
      if (reason === 'expected close') window.emit('close');
      const replacement = { ...old, id: 43 };
      if (reason === 'replaced') openWindow(replacement);
      window.emit('closed');
      handler(undefined, old, { reason: 'crashed', exitCode: 5 });
      expect(fatal).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
      if (reason === 'replaced') {
        handler(undefined, replacement, { reason: 'oom', exitCode: 9 });
        await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
        expect(fatal.mock.calls).toEqual([['render-process-gone:oom']]);
      }
    } finally {
      restore();
    }
  });

  it.each(['unknown', 'destroyed', 'main'] as const)('handles inaccessible %s contents', async (role) => {
    const contents = {
      id: 42,
      isDestroyed: () => role === 'destroyed',
      getType(): never { throw new TypeError('Object has been destroyed'); },
    };
    const { handler, app, restore } = await installAndGrabHandler(role === 'main' ? contents : undefined);
    try {
      const { onFatalShutdown } = await import('../lifecycle');
      const fatal = vi.fn();
      onFatalShutdown(fatal);
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      if (role === 'main') {
        await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
        expect(fatal).toHaveBeenCalledWith('render-process-gone:oom');
      } else {
        expect(mocks.spawn).not.toHaveBeenCalled();
        expect(fatal).not.toHaveBeenCalled();
        expect(app.exit).not.toHaveBeenCalled();
      }
    } finally {
      restore();
    }
  });

  it('ignores a late renderer exit notification after its window has closed (#12758)', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(
        undefined,
        {
          id: 41,
          isDestroyed: () => true,
          getType: () => {
            throw new TypeError('Object has been destroyed');
          },
        },
        { reason: 'crashed', exitCode: 5 },
      );
      await Promise.resolve();
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('webview guest crash (e.g. OOM) does NOT shut the app down', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(
        undefined,
        { id: 42, isDestroyed: () => false, getType: () => 'webview' },
        { reason: 'oom', exitCode: 1 },
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('webview guest render-process-gone'),
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('tracked quota panel crash (e.g. OOM) does NOT shut the app down', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      const lifecycle = await import('../lifecycle');
      const contents = { id: 47, isDestroyed: () => false, getType: () => 'window' };
      lifecycle.trackIsolatedRenderer(contents as unknown as Electron.WebContents, 'Windows quota panel');
      handler(undefined, contents, { reason: 'oom', exitCode: 1 });
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Windows quota panel render-process-gone (isolated, no shutdown)'),
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('isolated auxiliary renderer tracked via registry does NOT shut the app down on crash', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      const { trackIsolatedRenderer } = await import('../isolatedRendererRegistry');
      const contents = { id: 2, isDestroyed: () => false, getType: () => 'window' };
      trackIsolatedRenderer(contents as unknown as Electron.WebContents, 'Global voice input overlay');
      handler(undefined, contents, { reason: 'crashed', exitCode: 143 });
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Global voice input overlay render-process-gone (isolated, no shutdown)'),
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('main-owned popup crash does NOT shut the app down', async () => {
    nativePopupWebContentsIds.add(43);
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(undefined, { id: 43, isDestroyed: () => false, getType: () => 'window' }, { reason: 'crashed', exitCode: 5 });
      await new Promise((r) => setTimeout(r, 20));
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('native popup render-process-gone'),
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('recoverable auxiliary renderer crashes do NOT shut the app down', async () => {
    resourceUsageWebContentsIds.add(44);
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(undefined, { id: 44, isDestroyed: () => false, getType: () => 'window' }, { reason: 'crashed', exitCode: 5 });
      await new Promise((r) => setTimeout(r, 20));
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('resource usage render-process-gone'),
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
      const { markCaptureWindowWebContents } = await import('../remote-desktop/captureWindowRegistry');
      const capture = { id: 46, isDestroyed: () => false, getType: () => 'window' };
      markCaptureWindowWebContents(capture as unknown as Electron.WebContents);
      handler(undefined, capture, { reason: 'crashed', exitCode: 5 });
      await Promise.resolve();
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('capture transport render-process-gone'),
      );
    } finally {
      restore();
    }
  });

  it('right sidebar renderer crash does NOT shut the app down', async () => {
    rsbWindowWebContentsIds.add(45);
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(undefined, { id: 45, isDestroyed: () => false, getType: () => 'window' }, { reason: 'crashed', exitCode: 5 });
      await new Promise((r) => setTimeout(r, 20));
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('right sidebar render-process-gone'),
      );
    } finally {
      restore();
    }
  });

  it('Review artifact consent renderer crash denies locally without shutting the app down', async () => {
    reviewArtifactConfirmWebContentsIds.add(47);
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(undefined, { id: 47, isDestroyed: () => false, getType: () => 'window' }, { reason: 'oom', exitCode: 5 });
      await new Promise((r) => setTimeout(r, 20));
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Review artifact consent render-process-gone'),
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('main window renderer crash still shuts the app down with exit(1)', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(
        undefined,
        { id: 1, isDestroyed: () => false, getType: () => 'window' },
        { reason: 'crashed', exitCode: 5 },
      );
      await vi.waitFor(() => {
        expect(app.exit).toHaveBeenCalledWith(1);
      });
      expect(mocks.spawn).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it('reloads the main renderer after an external kill without shutting down', async () => {
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      reload: vi.fn(),
    });
    const { handler, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      contents.emit('did-finish-load');
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('retries from main-frame load failures and shuts down after the recovery budget', async () => {
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      reload: vi.fn(),
    });
    const { handler, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      contents.emit('did-fail-load', undefined, -2, 'ERR_FAILED', 'http://localhost', true);
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(app.exit).not.toHaveBeenCalled();
      contents.emit('did-fail-load', undefined, -2, 'ERR_FAILED', 'http://localhost', true);
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(mocks.spawn).toHaveBeenCalledOnce();
    } finally {
      restore();
    }
  });

  it('retries from a recovery timeout and shuts down when the retry budget is exhausted', async () => {
    vi.useFakeTimers();
    const contents = { id: 1, isDestroyed: () => false, getType: () => 'window', reload: vi.fn() };
    const { handler, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(app.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(app.exit).toHaveBeenCalledWith(1);
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(mocks.spawn).toHaveBeenCalledOnce();
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it('falls back to app shutdown after repeated main renderer kills', async () => {
    const contents = { id: 1, isDestroyed: () => false, getType: () => 'window', reload: vi.fn() };
    const { handler, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(mocks.spawn).toHaveBeenCalledOnce();
    } finally {
      restore();
    }
  });

  it('logs sanitized diagnostics with a main window fatal crash', async () => {
    const contents = {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getOSProcessId: () => 4242,
    };
    const { handler, fatal, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'crashed', exitCode: 5 });
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(mocks.logger.error).toHaveBeenCalledWith(
        `render-process-gone: reason=crashed exitCode=5 role=main webContentsId=1 rendererPid=4242 electron=${expectedElectronVersion()}`,
      );
      expect(fatal.mock.calls).toEqual([['render-process-gone:crashed']]);
    } finally {
      restore();
    }
  });

  it('logs sanitized diagnostics with a secondary window fatal crash', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      const registry = await import('../secondaryWindowRegistry');
      const contents = {
        id: 501,
        isDestroyed: () => false,
        getType: () => 'window',
        getOSProcessId: () => 5150,
        getURL: () => 'https://sensitive.invalid/chat?token=secret',
        getTitle: () => 'Private chat title',
      };
      const win = Object.assign(new EventEmitter(), {
        webContents: contents,
        isDestroyed: () => false,
      });
      registry.registerSecondaryAppWindow(win as unknown as Electron.BrowserWindow, {
        bootSession: 'synthetic-boot',
        bootDeviceId: null,
      });
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      const logged = mocks.logger.error.mock.calls.at(-1)?.[0] as string;
      expect(logged).toBe(
        `render-process-gone: reason=oom exitCode=9 role=secondary webContentsId=501 rendererPid=5150 electron=${expectedElectronVersion()}`,
      );
      expect(logged).not.toContain('sensitive.invalid');
      expect(logged).not.toContain('secret');
      expect(logged).not.toContain('Private chat title');
    } finally {
      restore();
    }
  });

  it('logs sanitized diagnostics with an unregistered window fatal crash', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      const contents = {
        id: 77,
        isDestroyed: () => false,
        getType: () => 'window',
        getOSProcessId: () => 7777,
      };
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(mocks.logger.error).toHaveBeenCalledWith(
        `render-process-gone: reason=oom exitCode=9 role=unregistered webContentsId=77 rendererPid=7777 electron=${expectedElectronVersion()}`,
      );
    } finally {
      restore();
    }
  });

  it('logs sanitized diagnostics for isolated webview renderers', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      const contents = {
        id: 42,
        isDestroyed: () => false,
        getType: () => 'webview',
        getOSProcessId: () => 4343,
        getURL: () => 'https://sensitive.invalid/webview',
      };
      handler(undefined, contents, { reason: 'oom', exitCode: 1 });
      const logged = mocks.logger.warn.mock.calls.at(-1)?.[0] as string;
      expect(logged).toBe(
        `webview guest render-process-gone (isolated, no shutdown): reason=oom exitCode=1 role=webview webContentsId=42 rendererPid=4343 electron=${expectedElectronVersion()}`,
      );
      expect(logged).not.toContain('sensitive.invalid');
      expect(mocks.logger.error).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('logs sanitized diagnostics for tracked isolated renderers', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      const lifecycle = await import('../lifecycle');
      const contents = {
        id: 47,
        isDestroyed: () => false,
        getType: () => 'window',
        getOSProcessId: () => 4747,
      };
      lifecycle.trackIsolatedRenderer(contents as unknown as Electron.WebContents, 'Windows quota panel');
      handler(undefined, contents, { reason: 'oom', exitCode: 1 });
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        `Windows quota panel render-process-gone (isolated, no shutdown): reason=oom exitCode=1 role=tracked-isolated webContentsId=47 rendererPid=4747 electron=${expectedElectronVersion()}`,
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('logs sanitized diagnostics for a retired main renderer', async () => {
    const { openWindow, handler, app, restore } = await installAndGrabHandler();
    try {
      const old = {
        id: 41,
        isDestroyed: () => false,
        getType: () => 'window',
        getOSProcessId: () => 4141,
      };
      openWindow(old);
      openWindow({ ...old, id: 42, getOSProcessId: () => 4242 });
      handler(undefined, old, { reason: 'crashed', exitCode: 5 });
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        `retired main renderer render-process-gone (isolated, no shutdown): reason=crashed exitCode=5 role=retired-main webContentsId=41 rendererPid=4141 electron=${expectedElectronVersion()}`,
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('logs sanitized diagnostics when an external kill reloads the main renderer', async () => {
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getOSProcessId: () => 1111,
      reload: vi.fn(),
    });
    const { handler, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      contents.emit('did-finish-load');
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        `main renderer was killed externally; reloading (1/2) role=main webContentsId=1 rendererPid=1111 electron=${expectedElectronVersion()}`,
      );
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        `main renderer was killed externally; reloading (2/2) role=main webContentsId=1 rendererPid=1111 electron=${expectedElectronVersion()}`,
      );
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(mocks.logger.error).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('logs the killed renderer pid before reload swaps in a new process', async () => {
    let pid = 1111;
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getOSProcessId: () => pid,
      reload: vi.fn(() => {
        pid = 2222;
      }),
    });
    const { handler, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      expect(mocks.logger.warn).toHaveBeenNthCalledWith(
        1,
        `main renderer was killed externally; reloading (1/2) role=main webContentsId=1 rendererPid=1111 electron=${expectedElectronVersion()}`,
      );
      expect(mocks.logger.warn).toHaveBeenNthCalledWith(
        2,
        `main renderer was killed externally; reloading (2/2) role=main webContentsId=1 rendererPid=2222 electron=${expectedElectronVersion()}`,
      );
    } finally {
      restore();
    }
  });

  it('logs diagnostics when repeated reload timeouts shut the main renderer down', async () => {
    vi.useFakeTimers();
    const contents = {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getOSProcessId: () => 4242,
      reload: vi.fn(),
    };
    const { handler, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(app.exit).toHaveBeenCalledWith(1);
      expect(mocks.logger.error).toHaveBeenCalledWith(
        `main renderer did not recover after external kill — shutting down role=main webContentsId=1 rendererPid=4242 electron=${expectedElectronVersion()}`,
      );
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it('logs sanitized diagnostics when an external kill closes a secondary window', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      const registry = await import('../secondaryWindowRegistry');
      const contents = {
        id: 601,
        isDestroyed: () => false,
        getType: () => 'window',
        getOSProcessId: () => 6161,
        getURL: () => '',
      };
      let destroyed = false;
      const win = Object.assign(new EventEmitter(), {
        webContents: contents,
        isDestroyed: () => destroyed,
        destroy: vi.fn(() => {
          destroyed = true;
        }),
      });
      registry.registerSecondaryAppWindow(win as unknown as Electron.BrowserWindow, {
        bootSession: 'synthetic-boot',
        bootDeviceId: null,
      });
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      await vi.waitFor(() => expect(win.destroy).toHaveBeenCalledOnce());
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        `secondary window renderer was killed externally; closing the window role=secondary webContentsId=601 rendererPid=6161 electron=${expectedElectronVersion()}`,
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('degrades rendererPid when a destroyed webContents still has readable metadata', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      const getOSProcessId = vi.fn(() => 4242);
      const contents = {
        id: 42,
        isDestroyed: () => true,
        getType: () => 'webview',
        getOSProcessId,
      };
      expect(() => handler(undefined, contents, { reason: 'crashed', exitCode: 5 })).not.toThrow();
      expect(getOSProcessId).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        `unidentified render-process-gone (isolated, no shutdown): reason=crashed exitCode=5 role=unidentified webContentsId=42 rendererPid=unavailable electron=${expectedElectronVersion()}`,
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('degrades rendererPid when getOSProcessId is missing', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      const contents = { id: 43, isDestroyed: () => false, getType: () => 'webview' };
      expect(() => handler(undefined, contents, { reason: 'oom', exitCode: 1 })).not.toThrow();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        `webview guest render-process-gone (isolated, no shutdown): reason=oom exitCode=1 role=webview webContentsId=43 rendererPid=unavailable electron=${expectedElectronVersion()}`,
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it.each([0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'degrades rendererPid for invalid pid %s',
    async (pid) => {
      const { handler, app, restore } = await installAndGrabHandler();
      try {
        const contents = {
          id: 44,
          isDestroyed: () => false,
          getType: () => 'webview',
          getOSProcessId: () => pid,
        };
        handler(undefined, contents, { reason: 'oom', exitCode: 1 });
        expect(mocks.logger.warn).toHaveBeenCalledWith(
          `webview guest render-process-gone (isolated, no shutdown): reason=oom exitCode=1 role=webview webContentsId=44 rendererPid=unavailable electron=${expectedElectronVersion()}`,
        );
        expect(app.exit).not.toHaveBeenCalled();
      } finally {
        restore();
      }
    },
  );

  it.each([
    {
      accessor: 'id',
      role: 'main',
      details: { reason: 'crashed', exitCode: 5 },
      prefix: 'render-process-gone: reason=crashed exitCode=5',
      webContentsId: 'unavailable',
      rendererPid: '4242',
      exits: true,
    },
    {
      accessor: 'isDestroyed',
      role: 'unidentified',
      details: { reason: 'oom', exitCode: 1 },
      prefix: 'unidentified render-process-gone (isolated, no shutdown): reason=oom exitCode=1',
      webContentsId: '42',
      rendererPid: 'unavailable',
      exits: false,
    },
    {
      accessor: 'getOSProcessId',
      role: 'webview',
      details: { reason: 'oom', exitCode: 1 },
      prefix: 'webview guest render-process-gone (isolated, no shutdown): reason=oom exitCode=1',
      webContentsId: '42',
      rendererPid: 'unavailable',
      exits: false,
    },
  ] as const)(
    'degrades safely when reading $accessor throws',
    async ({ accessor, role, details, prefix, webContentsId, rendererPid, exits }) => {
      const contents: {
        id: number;
        isDestroyed: () => boolean;
        getType: () => string;
        getOSProcessId: () => number;
      } = {
        id: 42,
        isDestroyed: () => false,
        getType: () => (accessor === 'id' ? 'window' : 'webview'),
        getOSProcessId: () => 4242,
      };
      if (accessor === 'id') {
        Object.defineProperty(contents, 'id', {
          get(): number {
            throw new TypeError('Object has been destroyed');
          },
        });
      } else if (accessor === 'isDestroyed') {
        contents.isDestroyed = () => {
          throw new TypeError('Object has been destroyed');
        };
      } else {
        contents.getOSProcessId = () => {
          throw new TypeError('Object has been destroyed');
        };
      }
      const { handler, app, restore } = await installAndGrabHandler(accessor === 'id' ? contents : undefined);
      try {
        expect(() => handler(undefined, contents, details)).not.toThrow();
        const expected = `${prefix} role=${role} webContentsId=${webContentsId} rendererPid=${rendererPid} electron=${expectedElectronVersion()}`;
        if (exits) {
          await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
          expect(mocks.logger.error).toHaveBeenCalledWith(expected);
        } else {
          expect(mocks.logger.warn).toHaveBeenCalledWith(expected);
          expect(mocks.logger.error).not.toHaveBeenCalled();
          expect(app.exit).not.toHaveBeenCalled();
        }
      } finally {
        restore();
      }
    },
  );

  it('logs the Electron runtime version when process.versions.electron is present', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'electron');
    try {
      Object.defineProperty(process.versions, 'electron', {
        value: '37.2.1',
        configurable: true,
        writable: true,
      });
      const contents = {
        id: 45,
        isDestroyed: () => false,
        getType: () => 'webview',
        getOSProcessId: () => 4545,
      };
      handler(undefined, contents, { reason: 'oom', exitCode: 1 });
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'webview guest render-process-gone (isolated, no shutdown): reason=oom exitCode=1 role=webview webContentsId=45 rendererPid=4545 electron=37.2.1',
      );
      expect(app.exit).not.toHaveBeenCalled();
    } finally {
      restore();
      if (descriptor) Object.defineProperty(process.versions, 'electron', descriptor);
      else delete (process.versions as Record<string, string | undefined>).electron;
    }
  });

  it('reloads the main renderer after crashes within the budget, logs sanitized diagnostics with crashed pid, and shuts down once budget is exhausted', async () => {
    vi.useFakeTimers();
    let pid = 4141;
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getOSProcessId: () => pid,
      reload: vi.fn(() => {
        pid += 1000;
      }),
    });
    const { handler, fatal, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'crashed', exitCode: -1073741819 });
      expect(contents.reload).toHaveBeenCalledTimes(1);
      expect(app.exit).not.toHaveBeenCalled();
      expect(fatal).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        `render-process-gone: reason=crashed exitCode=-1073741819 role=main webContentsId=1 rendererPid=4141 electron=${expectedElectronVersion()} — reloading main renderer (1/2)`,
      );

      contents.emit('did-finish-load');
      await vi.advanceTimersByTimeAsync(35_000);
      expect(contents.reload).toHaveBeenCalledTimes(1);
      expect(app.exit).not.toHaveBeenCalled();

      handler(undefined, contents, { reason: 'crashed', exitCode: -1073741819 });
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        `render-process-gone: reason=crashed exitCode=-1073741819 role=main webContentsId=1 rendererPid=5141 electron=${expectedElectronVersion()} — reloading main renderer (2/2)`,
      );
      contents.emit('did-finish-load');

      handler(undefined, contents, { reason: 'crashed', exitCode: -1073741819 });
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(fatal.mock.calls).toEqual([['render-process-gone:crashed']]);
      expect(mocks.spawn).toHaveBeenCalledOnce();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.stringContaining('main renderer crash recovery budget exhausted'),
      );
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it('allows main renderer crash recovery again after the ten-minute budget window expires', async () => {
    vi.useFakeTimers();
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      reload: vi.fn(),
    });
    const { handler, fatal, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'crashed', exitCode: 5 });
      contents.emit('did-finish-load');
      handler(undefined, contents, { reason: 'crashed', exitCode: 5 });
      contents.emit('did-finish-load');
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
      handler(undefined, contents, { reason: 'crashed', exitCode: 5 });
      expect(contents.reload).toHaveBeenCalledTimes(3);
      expect(fatal).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
      contents.emit('did-finish-load');
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it('retries main renderer crash recovery on main-frame load failure and shuts down after budget exhaustion', async () => {
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      reload: vi.fn(),
    });
    const { handler, fatal, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'crashed', exitCode: 5 });
      expect(contents.reload).toHaveBeenCalledTimes(1);
      contents.emit('did-fail-load', undefined, -3, 'ERR_ABORTED', 'http://localhost', true);
      contents.emit('did-fail-load', undefined, -2, 'ERR_FAILED', 'http://localhost', false);
      expect(contents.reload).toHaveBeenCalledTimes(1);
      contents.emit('did-fail-load', undefined, -2, 'ERR_FAILED', 'http://localhost', true);
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(app.exit).not.toHaveBeenCalled();
      contents.emit('did-fail-load', undefined, -2, 'ERR_FAILED', 'http://localhost', true);
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(fatal.mock.calls).toEqual([['render-process-gone:crashed']]);
      expect(mocks.spawn).toHaveBeenCalledOnce();
    } finally {
      restore();
    }
  });

  it('retries main renderer crash recovery after reload timeout and shuts down when budget is exhausted', async () => {
    vi.useFakeTimers();
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getOSProcessId: () => 4242,
      reload: vi.fn(),
    });
    const { handler, fatal, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'crashed', exitCode: 5 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(app.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(fatal.mock.calls).toEqual([['render-process-gone:crashed']]);
      expect(mocks.logger.error).toHaveBeenCalledWith(
        `main renderer did not recover after crash — shutting down role=main webContentsId=1 rendererPid=4242 electron=${expectedElectronVersion()}`,
      );
      expect(mocks.spawn).toHaveBeenCalledOnce();
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it('falls back to shutdown immediately when main renderer crash reload throws', async () => {
    const throwingContents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getOSProcessId: () => 4242,
      reload: vi.fn(() => {
        throw new Error('reload failed');
      }),
    });
    const { handler, fatal, app, restore } = await installAndGrabHandler(throwingContents);
    try {
      handler(undefined, throwingContents, { reason: 'crashed', exitCode: 5 });
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(fatal.mock.calls).toEqual([['render-process-gone:crashed']]);
      expect(mocks.logger.error).toHaveBeenCalledWith(
        `failed to reload main renderer after crash role=main webContentsId=1 rendererPid=4242 electron=${expectedElectronVersion()}`,
        expect.any(Error),
      );
    } finally {
      restore();
    }
  });

  it('does not reload a crashed main renderer when the app is already quitting', async () => {
    const quittingContents = Object.assign(new EventEmitter(), {
      id: 2,
      isDestroyed: () => false,
      getType: () => 'window',
      reload: vi.fn(),
    });
    const { openWindow, handler, fatal, app, restore } = await installAndGrabHandler();
    try {
      openWindow(quittingContents, () => true);
      handler(undefined, quittingContents, { reason: 'crashed', exitCode: 5 });
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(quittingContents.reload).not.toHaveBeenCalled();
      expect(fatal.mock.calls).toEqual([['render-process-gone:crashed']]);
    } finally {
      restore();
    }
  });

  it('clears a pending external-kill reload timer when crash recovery starts and stops retrying once shutdown begins', async () => {
    vi.useFakeTimers();
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      reload: vi.fn(),
    });
    const { handler, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      expect(contents.reload).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(25_000);
      handler(undefined, contents, { reason: 'crashed', exitCode: 5 });
      expect(contents.reload).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(app.exit).not.toHaveBeenCalled();

      const beforeQuitCall = (
        vi.mocked(app.on).mock.calls as unknown as Array<[string, (e: { preventDefault(): void }) => void]>
      ).find(([event]) => event === 'before-quit');
      expect(beforeQuitCall).toBeDefined();
      beforeQuitCall![1]({ preventDefault: vi.fn() });
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(0));
      await vi.advanceTimersByTimeAsync(35_000);
      expect(contents.reload).toHaveBeenCalledTimes(2);
      expect(app.exit).toHaveBeenCalledTimes(1);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it('logs sanitized diagnostics when a crash closes a secondary window without shutting down', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      const registry = await import('../secondaryWindowRegistry');
      const contents = {
        id: 602,
        isDestroyed: () => false,
        getType: () => 'window',
        getOSProcessId: () => 6262,
        getURL: () => 'https://sensitive.invalid/chat?token=secret',
        getTitle: () => 'Private chat title',
      };
      let destroyed = false;
      const win = Object.assign(new EventEmitter(), {
        webContents: contents,
        isDestroyed: () => destroyed,
        destroy: vi.fn(() => {
          destroyed = true;
        }),
      });
      registry.registerSecondaryAppWindow(win as unknown as Electron.BrowserWindow, {
        bootSession: 'synthetic-boot',
        bootDeviceId: null,
      });
      handler(undefined, contents, { reason: 'crashed', exitCode: 5 });
      await vi.waitFor(() => expect(win.destroy).toHaveBeenCalledOnce());
      const logged = mocks.logger.error.mock.calls.at(-1)?.[0] as string;
      expect(logged).toBe(
        `render-process-gone: reason=crashed exitCode=5 role=secondary webContentsId=602 rendererPid=6262 electron=${expectedElectronVersion()} — closing secondary window`,
      );
      expect(logged).not.toContain('sensitive.invalid');
      expect(logged).not.toContain('secret');
      expect(logged).not.toContain('Private chat title');
      expect(app.exit).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('clears a pending external-kill reload before starting OOM recovery', async () => {
    vi.useFakeTimers();
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getURL: () => 'file:///app/index.html#/cc-agent/session',
      reload: vi.fn(),
      loadURL: vi.fn(() => Promise.resolve()),
      send: vi.fn(),
    });
    const { handler, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'killed', exitCode: 15 });
      expect(contents.reload).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(25_000);
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(contents.reload).toHaveBeenCalledTimes(1);
      expect(app.exit).not.toHaveBeenCalled();
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it('loads a bounded safe view for the first two main renderer OOMs and sends only route metadata', async () => {
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getURL: () => 'file:///app/index.html#/cc-agent/large-session',
      loadURL: vi.fn(() => Promise.resolve()),
      send: vi.fn(),
    });
    const { handler, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      expect(contents.loadURL).toHaveBeenCalledWith(expect.stringContaining('#/cc-agent/new'));
      expect(contents.loadURL).toHaveBeenCalledWith(expect.stringContaining('oomRecovery=1'));
      contents.emit('did-finish-load');
      expect(contents.send).toHaveBeenCalledWith('main-renderer:oom-recovered', {
        reason: 'oom',
        route: '/cc-agent/large-session',
      });
      contents.emit('did-fail-load', undefined, -2, 'ERR_FAILED', 'http://localhost', true);
      expect(app.exit).not.toHaveBeenCalled();
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      expect(contents.loadURL).toHaveBeenCalledTimes(2);
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('reason=oom'));
    } finally {
      restore();
    }
  });

  it.each([
    ['still on the recovery page', '/cc-agent/new', false, '/cc-agent/original'],
    ['navigated to another task', '/cc-agent/other', false, '/cc-agent/other'],
    ['dismissed the recovery notice', '/cc-agent/new', true, '/cc-agent/new'],
  ] as const)('returns to the right task after a second OOM when %s', async (_, route, dismissed, expected) => {
    let url = new URL('file:///app/index.html#/cc-agent/original');
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getURL: () => url.href,
      loadURL: vi.fn(async (target: string) => { url = new URL(target); }),
      send: vi.fn(),
    });
    const { handler, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      contents.emit('did-finish-load');
      expect(url.hash).toBe('#/cc-agent/new');
      url.hash = route;
      if (dismissed) url.search = '';

      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      contents.emit('did-finish-load');
      expect(contents.loadURL).toHaveBeenCalledTimes(2);
      expect(url.searchParams.get('oomRoute')).toBe(expected);
      expect(contents.send).toHaveBeenLastCalledWith('main-renderer:oom-recovered', { reason: 'oom', route: expected });
      expect(app.exit).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('allows OOM recovery again after the ten-minute budget window expires', async () => {
    vi.useFakeTimers();
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getURL: () => 'file:///app/index.html#/cc-agent/session',
      loadURL: vi.fn(() => Promise.resolve()),
      send: vi.fn(),
    });
    const { handler, app, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      contents.emit('did-finish-load');
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      contents.emit('did-finish-load');
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      expect(contents.loadURL).toHaveBeenCalledTimes(3);
      expect(app.exit).not.toHaveBeenCalled();
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it('shuts down with reason=oom when the safe view fails to load', async () => {
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getURL: () => 'file:///app/index.html#/cc-agent/session',
      loadURL: vi.fn(() => Promise.reject(new Error('load failed'))),
      send: vi.fn(),
    });
    const { handler, app, fatal, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(fatal).toHaveBeenCalledWith('render-process-gone:oom');
    } finally {
      restore();
    }
  });

  it('ignores an aborted safe-view navigation after a newer OOM recovery attempt starts', async () => {
    const deferredLoads: Array<{ reject(error: unknown): void }> = [];
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getURL: () => 'file:///app/index.html#/cc-agent/session',
      loadURL: vi.fn(() => new Promise<void>((_resolve, reject) => deferredLoads.push({ reject }))),
      send: vi.fn(),
    });
    const { handler, app, fatal, restore } = await installAndGrabHandler(contents);
    try {
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      deferredLoads[0].reject(Object.assign(new Error('navigation replaced'), { code: 'ERR_ABORTED' }));
      await Promise.resolve();
      expect(app.exit).not.toHaveBeenCalled();
      expect(fatal).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });
});

describe('installQuitHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps one quit listener and runs each cleanup once across repeated quit requests', async () => {
    const snapshot = snapshotProcessListeners(['SIGINT', 'SIGTERM', 'SIGBREAK', 'exit', 'uncaughtException', 'unhandledRejection']);
    try {
      const { installQuitHandler, onQuit } = await freshLifecycle();
      const { app } = await import('electron');
      const disposers = Array.from({ length: 12 }, () => vi.fn(() => {}));
      for (const [index, dispose] of disposers.entries()) {
        onQuit('service-' + index, dispose, index % 2 ? 'async' : 'sync');
        installQuitHandler();
      }
      const listeners = vi.mocked(app.on).mock.calls as unknown as Array<[string, (event: { preventDefault(): void }) => void]>;
      const before = listeners.filter(([name]) => name === 'before-quit');
      expect(before).toHaveLength(1);
      expect(listeners.some(([name]) => name === 'will-quit')).toBe(false);
      const event = { preventDefault: vi.fn() };
      before[0][1](event);
      before[0][1](event);
      expect(event.preventDefault).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledOnce());
      expect(app.exit).toHaveBeenCalledWith(0);
      for (const dispose of disposers) expect(dispose).toHaveBeenCalledOnce();
    } finally {
      snapshot.restore();
    }
  });

  it('disables terminal mirroring before logging broken stdio errors once', async () => {
    const snapshot = snapshotProcessListeners([
      'SIGINT',
      'SIGTERM',
      'exit',
      'uncaughtException',
      'unhandledRejection',
    ]);

    try {
      const { installQuitHandler } = await freshLifecycle();
      installQuitHandler();

      const [handleUncaughtException] = snapshot.added('uncaughtException');
      expect(handleUncaughtException).toBeTypeOf('function');

      const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      handleUncaughtException(err, 'uncaughtException');
      handleUncaughtException(err, 'uncaughtException');

      expect(mocks.disableDevTerminalMirror).toHaveBeenCalledTimes(2);
      expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'disabled dev terminal log mirror after broken stdio',
        err,
      );
    } finally {
      snapshot.restore();
    }
  });

  it.each([
    { platform: 'darwin', type: 'browser', syscall: 'connect', recover: true },
    { platform: 'darwin', type: 'browser', syscall: 'bind', recover: false },
    { platform: 'darwin', type: 'browser', syscall: 'listen', recover: false },
    { platform: 'darwin', type: 'browser', syscall: undefined, recover: false },
    { platform: 'darwin', type: 'renderer', syscall: 'connect', recover: false },
    { platform: 'linux', type: 'browser', syscall: 'connect', recover: false },
  ])('handles EADDRNOTAVAIL on $platform in $type for syscall=$syscall', async ({ platform, type, syscall, recover }) => {
    const snapshot = snapshotProcessListeners([
      'SIGINT', 'SIGTERM', 'SIGBREAK', 'exit', 'uncaughtException', 'unhandledRejection',
    ]);
    const { app, BrowserWindow } = await import('electron');
    const send = vi.fn();
    const win = Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents: { send } });
    const windows = vi.spyOn(BrowserWindow, 'getAllWindows').mockReturnValue([win as unknown as Electron.BrowserWindow]);
    try {
      const { installQuitHandler, onFatalShutdown } = await freshLifecycle();
      const fatal = vi.fn();
      onFatalShutdown(fatal);
      installQuitHandler();
      const [uncaught] = snapshot.added('uncaughtException');
      const err = Object.assign(new Error('connect EADDRNOTAVAIL PRIVATE_MESSAGE'), {
        code: 'EADDRNOTAVAIL', errno: -49, syscall, address: 'PRIVATE_ADDRESS', port: 443, marker: 'PRIVATE_MARKER',
      });
      vi.stubGlobal('process', Object.create(process, { platform: { value: platform }, type: { value: type } }));
      uncaught(err, 'uncaughtException');
      if (recover) {
        expect(send.mock.calls).toStrictEqual([['system:transient-network-error', { code: 'EADDRNOTAVAIL' }]]);
        expect(mocks.logger.error).not.toHaveBeenCalled();
        expect(mocks.logger.warn).not.toHaveBeenCalled();
        expect(mocks.spawn).not.toHaveBeenCalled();
        expect(fatal).not.toHaveBeenCalled();
        expect(app.exit).not.toHaveBeenCalled();
      } else {
        expect(send).not.toHaveBeenCalled();
        expect(fatal.mock.calls).toEqual([['uncaughtException']]);
        await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      }
    } finally {
      vi.unstubAllGlobals();
      windows.mockRestore();
      snapshot.restore();
    }
  });

  it('keeps running when a channel reports a ws handshake timeout without an error code', async () => {
    const snapshot = snapshotProcessListeners([
      'SIGINT',
      'SIGTERM',
      'exit',
      'uncaughtException',
      'unhandledRejection',
    ]);
    try {
      const { installQuitHandler } = await freshLifecycle();
      installQuitHandler();
      const [handleUncaughtException] = snapshot.added('uncaughtException');
      expect(handleUncaughtException).toBeTypeOf('function');

      const err = new Error('Opening handshake has timed out');
      expect((err as NodeJS.ErrnoException).code).toBeUndefined();
      handleUncaughtException(err, 'uncaughtException');
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(mocks.logger.error).toHaveBeenCalledWith(
        'ignored transient network error (no shutdown)',
        err,
      );
      expect(mocks.logger.error).not.toHaveBeenCalledWith(
        'uncaughtException — shutting down',
        err,
      );
      const { app } = await import('electron');
      expect(app.quit).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
    } finally {
      snapshot.restore();
    }
  });

  it('still shuts down for an uncoded WebSocket error that is not a handshake timeout', async () => {
    const snapshot = snapshotProcessListeners([
      'SIGINT',
      'SIGTERM',
      'exit',
      'uncaughtException',
      'unhandledRejection',
    ]);
    try {
      const { installQuitHandler } = await freshLifecycle();
      installQuitHandler(50);
      const [handleUncaughtException] = snapshot.added('uncaughtException');
      const err = new Error('Opening handshake failed: Invalid Sec-WebSocket-Accept header');
      handleUncaughtException(err, 'uncaughtException');
      const { app } = await import('electron');
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(mocks.logger.error).toHaveBeenCalledWith(
        'uncaughtException — shutting down',
        err,
      );
    } finally {
      snapshot.restore();
    }
  });

  it.each([
    {
      name: 'fatal exception during cleanup',
      timing: 'cleanup',
      error: new TypeError('Object has been destroyed'),
      exitCode: 1,
      kind: 'crash-exit',
      shutdownReason: 'uncaughtException',
    },
    {
      name: 'fatal exception in app.exit before the exit event',
      timing: 'before-exit-event',
      error: new TypeError('Object has been destroyed'),
      exitCode: 0,
      kind: 'crash-exit',
      shutdownReason: 'uncaughtException',
    },
    {
      name: 'fatal exception in app.exit after the exit event',
      timing: 'after-exit-event',
      error: new TypeError('Object has been destroyed'),
      exitCode: 0,
      kind: 'crash-exit',
      shutdownReason: 'uncaughtException',
    },
    {
      name: 'recoverable network error during cleanup',
      timing: 'cleanup',
      error: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      exitCode: 0,
      kind: 'clean',
      shutdownReason: 'before-quit',
    },
  ])('records the outcome of $name on the next startup', async ({
    error, exitCode, kind, shutdownReason, timing,
  }) => {
    const snapshot = snapshotProcessListeners([
      'SIGINT', 'SIGTERM', 'exit', 'uncaughtException', 'unhandledRejection',
    ]);
    const sigbreakBefore = new Set(process.listeners('SIGBREAK'));
    const previousUserData = electronPaths.userData;
    electronPaths.userData = watchdogTmpDir;
    vi.useFakeTimers({ toFake: ['setInterval'] });
    try {
      const lifecycle = await freshLifecycle();
      const diagnostics = await import('../startup-diagnostics');
      const { app } = await import('electron');
      diagnostics.initStartupDiagnostics();
      lifecycle.installQuitHandler();
      const onFatalShutdown = vi.fn();
      lifecycle.onFatalShutdown(onFatalShutdown);

      let finishCleanup!: () => void;
      const cleanup = new Promise<void>((resolve) => { finishCleanup = resolve; });
      const dispose = vi.fn(() => cleanup);
      lifecycle.onQuit('pending-cleanup', dispose, 'post-async');

      const [, beforeQuit] = (vi.mocked(app.on).mock.calls as unknown as Array<[
        string, (event: { preventDefault(): void }) => void,
      ]>).find(([event]) => event === 'before-quit')!;
      const event = { preventDefault: vi.fn() };
      beforeQuit(event);
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();

      const [uncaughtException] = snapshot.added('uncaughtException');
      const raiseError = () => uncaughtException(error, 'uncaughtException');
      vi.mocked(app.exit).mockImplementationOnce((actualExitCode = 0) => {
        if (timing === 'before-exit-event') raiseError();
        for (const onExit of snapshot.added('exit')) onExit(actualExitCode);
        if (timing === 'after-exit-event') raiseError();
      });
      if (timing === 'cleanup') {
        raiseError();
        raiseError();
      }
      const repeatedQuit = { preventDefault: vi.fn() };
      beforeQuit(repeatedQuit);
      expect(app.exit).not.toHaveBeenCalled();
      finishCleanup();

      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledOnce());
      const nextStart = new diagnostics.RunMarkerStore({
        dir: join(watchdogTmpDir, 'diagnostics', 'run-markers'),
        pid: process.pid + 1,
        version: 'next',
        isPidAlive: () => false,
      });
      expect(nextStart.analyzePreviousRuns()).toMatchObject([
        { kind, marker: { exitCode, shutdownReason, disposedAt: expect.any(String) } },
      ]);
      expect(onFatalShutdown.mock.calls).toEqual(
        kind === 'crash-exit' ? [['uncaughtException']] : [],
      );
      expect(dispose).toHaveBeenCalledOnce();
      expect(repeatedQuit.preventDefault).toHaveBeenCalledOnce();
    } finally {
      electronPaths.userData = previousUserData;
      vi.useRealTimers();
      for (const listener of process.listeners('SIGBREAK')) {
        if (!sigbreakBefore.has(listener)) process.removeListener('SIGBREAK', listener);
      }
      snapshot.restore();
    }
  });

  it('win32 session-end records the exit reason so the next start does not see a crash', async () => {
    const snapshot = snapshotProcessListeners(['SIGINT', 'SIGTERM', 'exit', 'uncaughtException', 'unhandledRejection']);
    const sigbreakBefore = new Set(process.listeners('SIGBREAK'));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    electronPaths.userData = watchdogTmpDir;
    vi.useFakeTimers({ toFake: ['setInterval'] });
    try {
      const lifecycle = await freshLifecycle();
      const diagnostics = await import('../startup-diagnostics');
      diagnostics.initStartupDiagnostics();
      lifecycle.prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir });
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      lifecycle.installQuitHandler();
      Object.defineProperty(process, 'platform', platform);

      const { app } = await import('electron');
      const [, onWindowCreated] = (vi.mocked(app.on).mock.calls as unknown as Array<[string, (e: unknown, w: EventEmitter) => void]>)
        .find(([event]) => event === 'browser-window-created')!;
      const win = new EventEmitter();
      onWindowCreated({}, win);
      win.emit('session-end', { reasons: ['shutdown'] });

      const nextStart = new diagnostics.RunMarkerStore({
        dir: join(watchdogTmpDir, 'diagnostics', 'run-markers'),
        pid: process.pid + 1,
        version: 'next',
        isPidAlive: () => false,
      });
      expect(nextStart.analyzePreviousRuns()).toMatchObject([
        { kind: 'shutdown-incomplete', marker: { pid: process.pid, shutdownReason: 'session-end' } },
      ]);
      expect(app.exit).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', platform);
      vi.useRealTimers();
      for (const listener of process.listeners('SIGBREAK')) {
        if (!sigbreakBefore.has(listener)) process.removeListener('SIGBREAK', listener);
      }
      snapshot.restore();
    }
  });

  describe('child-process-gone', () => {
    async function emitChildProcessGone(
      platformValue: NodeJS.Platform,
      details: {
        type: string;
        reason: string;
        exitCode: number;
        name?: string;
        serviceName?: string;
      },
      dispatch: (emit: () => void) => void = emit => emit(),
    ) {
      const snapshot = snapshotProcessListeners([
        'SIGINT',
        'SIGTERM',
        'exit',
        'uncaughtException',
        'unhandledRejection',
      ]);
      const sigbreakBefore = new Set(process.listeners('SIGBREAK'));
      const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const previousUserData = electronPaths.userData;
      electronPaths.userData = watchdogTmpDir;
      mocks.logger.info.mockClear();
      mocks.logger.warn.mockClear();
      mocks.logger.error.mockClear();
      try {
        const lifecycle = await freshLifecycle();
        if (platformValue === 'win32') {
          lifecycle.prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir });
        }
        Object.defineProperty(process, 'platform', { ...platformDesc, value: platformValue });
        lifecycle.installQuitHandler();

        const { app } = await import('electron');
        const [, onChildProcessGone] = (
          vi.mocked(app.on).mock.calls as unknown as Array<
            [string, (event: unknown, d: typeof details) => void]
          >
        ).find(([event]) => event === 'child-process-gone')!;
        dispatch(() => onChildProcessGone({}, details));
      } finally {
        electronPaths.userData = previousUserData;
        Object.defineProperty(process, 'platform', platformDesc);
        for (const listener of process.listeners('SIGBREAK')) {
          if (!sigbreakBefore.has(listener)) process.removeListener('SIGBREAK', listener);
        }
        snapshot.restore();
      }
    }

    it('arms the next Windows launch after three startup GPU kills with exit code 1', async () => {
      const { readPersistedGpuRenderingPolicy, configureGpuRenderingPolicy, resetActiveGpuRenderingPolicyForTest } =
        await import('../gpuRenderingPolicy.js');
      const uptime = vi.spyOn(process, 'uptime').mockReturnValue(3);
      try {
        await emitChildProcessGone('win32', { type: 'GPU', reason: 'killed', exitCode: 1 }, emit => {
          emit();
          emit();
          expect(readPersistedGpuRenderingPolicy(watchdogTmpDir)).toBeNull();
          emit();
          emit();
          emit();
        });
        expect(readPersistedGpuRenderingPolicy(watchdogTmpDir)).toMatchObject({
          reason: 'gpu-crash-loop', appVersion: '0.0.0-test', crashCount: 3,
        });
        const disableHardwareAcceleration = vi.fn();
        configureGpuRenderingPolicy({
          platform: 'win32', env: {}, commandLine: { appendSwitch: vi.fn() },
          userDataDir: watchdogTmpDir, appVersion: '0.0.0-test', disableHardwareAcceleration,
        });
        expect(disableHardwareAcceleration).toHaveBeenCalledOnce();
      } finally {
        resetActiveGpuRenderingPolicyForTest();
        uptime.mockRestore();
      }
    });

    it('ignores a Windows GPU kill during shutdown even at the startup threshold', async () => {
      const { app } = await import('electron');
      const { readPersistedGpuRenderingPolicy } = await import('../gpuRenderingPolicy.js');
      const uptime = vi.spyOn(process, 'uptime').mockReturnValue(3);
      try {
        await emitChildProcessGone('win32', { type: 'GPU', reason: 'killed', exitCode: 1 }, emit => {
          emit();
          emit();
          const listeners = vi.mocked(app.on).mock.calls as unknown as Array<[string, (event: { preventDefault(): void }) => void]>;
          const [, quit] = listeners.find(([name]) => name === 'before-quit')!;
          quit({ preventDefault: vi.fn() });
          emit();
        });
        await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(0));
        expect(readPersistedGpuRenderingPolicy(watchdogTmpDir)).toBeNull();
      } finally {
        uptime.mockRestore();
      }
    });

    it.each([
      ['win32', 'GPU', 'killed', 1, 121],
      ['win32', 'GPU', 'killed', 0, 3],
      ['win32', 'GPU', 'killed', 143, 3],
      ['win32', 'GPU', 'clean-exit', 1, 3],
      ['win32', 'Utility', 'killed', 1, 3],
      ['darwin', 'GPU', 'killed', 1, 3],
      ['linux', 'GPU', 'killed', 1, 3],
    ] as const)('does not arm a GPU fallback for %s %s %s exit %i at %is', async (platform, type, reason, exitCode, seconds) => {
      const { readPersistedGpuRenderingPolicy } = await import('../gpuRenderingPolicy.js');
      const uptime = vi.spyOn(process, 'uptime').mockReturnValue(seconds);
      try {
        await emitChildProcessGone(platform, { type, reason, exitCode }, emit => {
          emit();
          emit();
          emit();
        });
        expect(readPersistedGpuRenderingPolicy(watchdogTmpDir)).toBeNull();
      } finally {
        uptime.mockRestore();
      }
    });

    it.each([
      {
        label: 'win32 crashed exitCode=2',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'crashed',
          exitCode: 2,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 abnormal-exit exitCode=2',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'abnormal-exit',
          exitCode: 2,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'darwin abnormal-exit exitCode=512 (waitpid 2<<8)',
        platform: 'darwin' as const,
        details: {
          type: 'Utility',
          reason: 'abnormal-exit',
          exitCode: 512,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'linux abnormal-exit exitCode=512 (waitpid 2<<8)',
        platform: 'linux' as const,
        details: {
          type: 'Utility',
          reason: 'abnormal-exit',
          exitCode: 512,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
    ])('downgrades $label to info without logging error', async ({ platform, details }) => {
      await emitChildProcessGone(platform, details);
      expect(mocks.logger.error).not.toHaveBeenCalled();
      expect(mocks.logger.info).toHaveBeenCalledWith(
        `child-process-gone: type=${details.type} reason=${details.reason} ` +
          `exitCode=${details.exitCode} name=${details.name} serviceName=${details.serviceName} ` +
          '(expected pre-run hook skip)',
      );
    });

    it.each([
      {
        label: 'win32 schedule-hook exitCode=1',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'crashed',
          exitCode: 1,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 schedule-hook negative exitCode=-1',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'crashed',
          exitCode: -1,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 schedule-hook exitCode=512 is a real failure on Windows',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'crashed',
          exitCode: 512,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 schedule-hook oom even with exitCode=2',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'oom',
          exitCode: 2,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 schedule-hook launch-failed even with exitCode=2',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'launch-failed',
          exitCode: 2,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'darwin schedule-hook abnormal-exit exitCode=256 (exit 1)',
        platform: 'darwin' as const,
        details: {
          type: 'Utility',
          reason: 'abnormal-exit',
          exitCode: 256,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'darwin schedule-hook crashed signal exitCode=2 must not be swallowed',
        platform: 'darwin' as const,
        details: {
          type: 'Utility',
          reason: 'crashed',
          exitCode: 2,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'darwin schedule-hook oom even with exitCode=512',
        platform: 'darwin' as const,
        details: {
          type: 'Utility',
          reason: 'oom',
          exitCode: 512,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 other utility cindy-ghost-node:* exitCode=2',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'crashed',
          exitCode: 2,
          name: 'cindy-ghost-node:plugin-a',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'darwin other utility cindy-ghost-node:* exitCode=512',
        platform: 'darwin' as const,
        details: {
          type: 'Utility',
          reason: 'abnormal-exit',
          exitCode: 512,
          name: 'cindy-ghost-node:plugin-a',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 non-Utility process with same name exitCode=2',
        platform: 'win32' as const,
        details: {
          type: 'GPU',
          reason: 'crashed',
          exitCode: 2,
          name: 'cindy-schedule-hook',
        },
      },
    ])('still logs error for $label', async ({ platform, details }) => {
      await emitChildProcessGone(platform, details);
      expect(mocks.logger.error).toHaveBeenCalledOnce();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.stringContaining(
          `child-process-gone: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`,
        ),
      );
      expect(mocks.logger.info).not.toHaveBeenCalledWith(
        expect.stringContaining('child-process-gone:'),
      );
    });
  });

  describe('fatal and exit hot-path synchronous log flushing order', () => {
    it.each(['uncaughtException', 'render-process-gone'] as const)(
      'arms watchdog before flushMainLogSync, flushes before notifyFatalShutdown and app.exit on %s',
      async (trigger) => {
        const snapshot = snapshotProcessListeners([
          'SIGINT', 'SIGTERM', 'exit', 'uncaughtException', 'unhandledRejection',
        ]);
        const sigbreakBefore = new Set(process.listeners('SIGBREAK'));
        vi.clearAllMocks();
        try {
          const events: string[] = [];
          mocks.spawn.mockImplementation(() => {
            events.push('watchdog-spawn');
            return { unref: vi.fn() };
          });
          mocks.flushMainLogSync.mockImplementation((opts?: { enterSyncMode?: boolean }) => {
            events.push(opts?.enterSyncMode ? 'flush-sync-mode' : 'flush');
          });

          const lifecycle = await freshLifecycle();
          const { app } = await import('electron');
          vi.mocked(app.exit).mockImplementation((code) => {
            events.push(`app-exit:${code}`);
          });
          lifecycle.onFatalShutdown((reason) => {
            events.push(`notify-fatal:${reason}`);
          });

          const mainContents = { id: 101, isDestroyed: () => false, getType: () => 'window' };
          const mainWin = Object.assign(new EventEmitter(), { webContents: mainContents });
          lifecycle.trackMainWindow(mainWin as unknown as Electron.BrowserWindow, () => false);
          lifecycle.installQuitHandler(50);

          if (trigger === 'uncaughtException') {
            const [onUncaught] = snapshot.added('uncaughtException');
            onUncaught(new Error('fatal-order-boom'), 'uncaughtException');
          } else {
            const [, onRenderGone] = (
              vi.mocked(app.on).mock.calls as unknown as Array<
                [string, (e: unknown, wc: typeof mainContents, d: { reason: string; exitCode: number }) => void]
              >
            ).find(([event]) => event === 'render-process-gone')!;
            onRenderGone({}, mainContents, { reason: 'crashed', exitCode: 2 });
          }

          await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));

          const watchdogIdx = events.indexOf('watchdog-spawn');
          const firstFlushIdx = events.indexOf('flush-sync-mode');
          const notifyIdx = events.findIndex((e) => e.startsWith('notify-fatal:'));
          const exitIdx = events.indexOf('app-exit:1');

          expect(watchdogIdx).toBeGreaterThanOrEqual(0);
          expect(firstFlushIdx).toBeGreaterThan(watchdogIdx);
          expect(notifyIdx).toBeGreaterThan(firstFlushIdx);
          expect(exitIdx).toBeGreaterThan(notifyIdx);
          expect(events.slice(notifyIdx + 1, exitIdx)).toContain('flush-sync-mode');
        } finally {
          mocks.spawn.mockImplementation(() => ({ unref: vi.fn() }));
          mocks.flushMainLogSync.mockReset();
          for (const listener of process.listeners('SIGBREAK')) {
            if (!sigbreakBefore.has(listener)) process.removeListener('SIGBREAK', listener);
          }
          snapshot.restore();
        }
      },
    );

    it('flushes synchronously before notifyFatalShutdown on uncaughtException during active quit and on win32 session-end, while skipping non-fatal paths', async () => {
      const snapshot = snapshotProcessListeners([
        'SIGINT', 'SIGTERM', 'exit', 'uncaughtException', 'unhandledRejection',
      ]);
      const sigbreakBefore = new Set(process.listeners('SIGBREAK'));
      const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform')!;
      vi.clearAllMocks();
      try {
        const events: string[] = [];
        mocks.flushMainLogSync.mockImplementation((opts?: { enterSyncMode?: boolean }) => {
          events.push(opts?.enterSyncMode ? 'flush-sync-mode' : 'flush');
        });

        const lifecycle = await freshLifecycle();
        lifecycle.prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir });
        Object.defineProperty(process, 'platform', { ...platformDesc, value: 'win32' });
        lifecycle.installQuitHandler(50);
        Object.defineProperty(process, 'platform', platformDesc);

        const { app } = await import('electron');
        const [onUncaught] = snapshot.added('uncaughtException');
        const [, onRenderGone] = (
          vi.mocked(app.on).mock.calls as unknown as Array<
            [string, (e: unknown, wc: { id: number; isDestroyed(): boolean; getType(): string }, d: { reason: string; exitCode: number }) => void]
          >
        ).find(([event]) => event === 'render-process-gone')!;

        onUncaught(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }), 'uncaughtException');
        onRenderGone({}, { id: 999, isDestroyed: () => false, getType: () => 'webview' }, { reason: 'oom', exitCode: 1 });
        expect(mocks.flushMainLogSync).not.toHaveBeenCalled();

        const [, onWindowCreated] = (
          vi.mocked(app.on).mock.calls as unknown as Array<[string, (e: unknown, w: EventEmitter) => void]>
        ).find(([event]) => event === 'browser-window-created')!;
        const win = new EventEmitter();
        onWindowCreated({}, win);
        win.emit('session-end', { reasons: ['shutdown'] });
        expect(events).toEqual(['flush-sync-mode']);

        events.length = 0;
        let releaseQuit!: () => void;
        const holdQuit = new Promise<void>((r) => { releaseQuit = r; });
        lifecycle.onQuit('hold', () => holdQuit, 'async');
        lifecycle.onFatalShutdown((reason) => { events.push(`notify-fatal:${reason}`); });
        const [, beforeQuit] = (
          vi.mocked(app.on).mock.calls as unknown as Array<[string, (e: { preventDefault(): void }) => void]>
        ).find(([event]) => event === 'before-quit')!;
        beforeQuit({ preventDefault: vi.fn() });
        events.length = 0;

        onUncaught(new Error('crash-during-quit'), 'uncaughtException');
        expect(events).toEqual(['flush-sync-mode', 'notify-fatal:uncaughtException']);

        releaseQuit();
        await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      } finally {
        Object.defineProperty(process, 'platform', platformDesc);
        mocks.flushMainLogSync.mockReset();
        for (const listener of process.listeners('SIGBREAK')) {
          if (!sigbreakBefore.has(listener)) process.removeListener('SIGBREAK', listener);
        }
        snapshot.restore();
      }
    });
  });
});
