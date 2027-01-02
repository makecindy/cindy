import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { app, BrowserWindow, Notification, session } from 'electron';
import { MAX_MESSAGE_CHARS, redactDiagnosticText } from '@cindy/maker-shared/diagnostic-events';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';

import {
  createLogger,
  disableDevTerminalMirror,
  flushMainLogSync,
  isBrokenStdioError,
  isMacConnectAddressUnavailable,
  isTransientNetworkError,
} from './logger';
import {
  noteExpectedExit,
  noteQuitDisposersCompleted,
  noteShutdownBegin,
  noteUncaughtExceptionDuringQuit,
  WINDOWS_SESSION_END_REASON,
} from './startup-diagnostics';
import { isGhostSandboxWebContentsId } from './cindy-brain/runtime/electronSandboxAdapter';
import { isRsbNativePopupWebContentsId } from './rsb-browser-bridge/native-popup-surfaces';
import { isCloudLoginWindow } from './cloud-settings-client/login-window-registry.js';
import { isResourceUsageWebContentsId } from './resource-usage-window/registry.js';
import { isRemoteDesktopViewer } from './remote-desktop-viewer/registry.js';
import { isDeviceTerminalWindow } from './device-terminal-window/registry.js';
import { isRsbWindowWebContentsId } from './right-sidebar-window/registry.js';
import { isReviewArtifactConfirmWebContentsId } from './reviewer/reviewArtifactConfirmWindowRegistry.js';
import { isCaptureWindowWebContents } from './remote-desktop/captureWindowRegistry.js';
import { findLiveSecondaryWindowByContents, isSecondaryAppWindow } from './secondaryWindowRegistry.js';
import { t } from './i18n.desktop.js';
import { getDesktopNotificationsEnabled } from './desktopNotificationPreference.js';
import { showLocalDesktopNotification } from './localDesktopNotification.js';
import { describeErrorChain } from './utils/errorChain.js';
import { createGpuCrashTracker, GPU_CRASH_LOOP_WINDOW_MS, recordGpuCrashLoopFallback } from './gpuRenderingPolicy.js';
import {
  flushAttachedClientStorageSafely,
  getActiveAttachedClientData,
  isIsolatedClientWriteTarget,
} from './attachedClientDataCore.js';
import {
  PRE_RUN_HOOK_SKIP_EXIT_CODE,
  PRE_RUN_HOOK_UTILITY_SERVICE_NAME,
} from './scheduler-host/pre-run-hook-protocol.js';

export interface TransientNetworkErrorTipPayload {
  code: string;
  address?: string;
  port?: number;
}

function broadcastTransientNetworkErrorTip(err: NodeJS.ErrnoException | TransientNetworkErrorTipPayload): void {
  try {
    const e: Partial<TransientNetworkErrorTipPayload> = err;
    const payload: TransientNetworkErrorTipPayload = {
      code: err.code ?? 'UNKNOWN',
    };
    if (typeof e.address === 'string') payload.address = e.address;
    if (typeof e.port === 'number') payload.port = e.port;
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('system:transient-network-error', payload);
      }
    }
  } catch (broadcastErr) {
    log.warn('failed to broadcast transient-network-error tip', broadcastErr);
  }
}

const log = createLogger('lifecycle');
let brokenStdioWarningLogged = false;

export type DisposerPhase = 'sync' | 'async' | 'post-async';

interface Disposer {
  name: string;
  phase: DisposerPhase;
  fn: () => void | Promise<void>;
}

const registry: Disposer[] = [];

export function onQuit(
  name: string,
  fn: () => void | Promise<void>,
  phase: DisposerPhase = 'sync',
): void {
  registry.push({ name, phase, fn });
}

export interface QuitStepObserver {
  fault(): void;
  completed(reason: string): void;
}
let quitObserver: QuitStepObserver | null = null;
export function observeQuitSteps(observer: QuitStepObserver): void {
  quitObserver = observer;
}

function quitDisposerLabel(name: string): string {
  try {
    const normalized = name
      .replace(/\p{Bidi_Control}/gu, '')
      .replace(/[\s\p{Cc}]+/gu, ' ')
      .trim();
    const label = Array.from(redactSensitiveText(normalized)).slice(0, 160).join('').trim();
    return label || 'unnamed';
  } catch {
    return 'unnamed';
  }
}

function safeQuitLogInfo(message: string): void {
  try {
    log.info(message);
  } catch {
    return;
  }
}

function safeQuitLogWarn(message: string): void {
  try {
    log.warn(message);
  } catch {
    return;
  }
}

function formatQuitLabelList(labels: Iterable<string>): string {
  return `[${Array.from(labels, (label) => `"${label}"`).join(', ')}]`;
}

export async function runQuitDisposers(timeoutMs = 2000): Promise<void> {
  const syncs = registry.filter((x) => x.phase === 'sync');
  const syncLabels = syncs.map((d) => quitDisposerLabel(d.name));
  safeQuitLogInfo(`quitDisposers sync phase start count=${syncs.length}`);
  let syncCompleted = 0;
  for (const [index, d] of syncs.entries()) {
    const label = syncLabels[index]!;
    safeQuitLogInfo(`quitDisposers sync disposer "${label}" begin`);
    try {
      const ret = d.fn();
      if (ret && typeof (ret as Promise<unknown>).then === 'function') {
        quitObserver?.fault();
        log.warn(`sync disposer "${label}" returned a promise — not awaited`);
      }
      syncCompleted += 1;
    } catch (err) {
      quitObserver?.fault();
      log.error(`sync disposer "${label}" threw`, err);
    }
  }
  safeQuitLogInfo(`quitDisposers sync phase done completed=${syncCompleted}/${syncs.length}`);

  const asyncs = registry.filter((x) => x.phase === 'async');
  const asyncLabels = asyncs.map((d) => quitDisposerLabel(d.name));
  safeQuitLogInfo(
    `quitDisposers async phase start count=${asyncs.length} names=${formatQuitLabelList(asyncLabels)}`,
  );
  const pending = new Map<number, string>(asyncLabels.map((label, index) => [index, label]));
  let asyncSettled = 0;
  let timedOut = false;
  if (asyncs.length > 0) {
    const settled = Promise.allSettled(
      asyncs.map((d, index) => {
        const label = asyncLabels[index]!;
        return Promise.resolve()
          .then(() => d.fn())
          .catch((err) => {
            quitObserver?.fault();
            log.error(`async disposer "${label}" threw`, err);
            throw err;
          })
          .finally(() => {
            pending.delete(index);
            asyncSettled += 1;
            safeQuitLogInfo(
              `quitDisposers async disposer "${label}" settled completed=${asyncSettled}/${asyncs.length} pending=${formatQuitLabelList(pending.values())}`,
            );
          });
      }),
    );
    await Promise.race([
      settled,
      new Promise<void>((resolve) =>
        setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs),
      ),
    ]);
    if (timedOut) {
      quitObserver?.fault();
      safeQuitLogWarn(
        `async disposers timed out after ${timeoutMs}ms — proceeding to post-async pending=${formatQuitLabelList(pending.values())}`,
      );
    }
  }
  if (!timedOut) {
    safeQuitLogInfo(`quitDisposers async phase done completed=${asyncSettled}/${asyncs.length}`);
  }

  const posts = registry.filter((x) => x.phase === 'post-async');
  const postLabels = posts.map((d) => quitDisposerLabel(d.name));
  safeQuitLogInfo(`quitDisposers post-async phase start count=${posts.length}`);
  let postCompleted = 0;
  for (const [index, d] of posts.entries()) {
    const label = postLabels[index]!;
    safeQuitLogInfo(`quitDisposers post-async disposer "${label}" begin`);
    let completed = true;
    try {
      const ret = d.fn();
      if (ret && typeof (ret as Promise<unknown>).then === 'function') {
        const settled = (ret as Promise<unknown>).catch((err) => {
          completed = false;
          quitObserver?.fault();
          log.error(`post-async disposer "${label}" threw`, err);
        });
        let timer: NodeJS.Timeout | undefined;
        let postTimedOut = false;
        await Promise.race([
          settled,
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              postTimedOut = true;
              resolve();
            }, timeoutMs);
          }),
        ]);
        clearTimeout(timer);
        if (postTimedOut) {
          completed = false;
          quitObserver?.fault();
          log.warn(`post-async disposer "${label}" timed out after ${timeoutMs}ms — continuing`);
        }
      }
    } catch (err) {
      completed = false;
      quitObserver?.fault();
      log.error(`post-async disposer "${label}" threw`, err);
    }
    if (completed) {
      postCompleted += 1;
      safeQuitLogInfo(`quitDisposers post-async disposer "${label}" done`);
    }
  }
  safeQuitLogInfo(`quitDisposers post-async phase done completed=${postCompleted}/${posts.length}`);
}

export const SHUTDOWN_HARD_KILL_GRACE_SECONDS = 20;

type WatchdogSpawn = (
  command: string,
  args: string[],
  options: { detached: boolean; stdio: 'ignore'; windowsHide?: boolean },
) => {
  unref(): void;
  once?(event: 'error', listener: (err: Error) => void): unknown;
};

const WATCHDOG_SCRIPT_CONTENT = [
  '// Cindy shutdown hard-kill watchdog (win32).',
  '// Regenerated by Cindy at every app startup; safe to delete when Cindy is not running.',
  '// Usage: wscript.exe //B //E:JScript <this file> <pid> <graceMs> <expectedExePath>',
  '// Kills <pid> after <graceMs> ONLY if the process still exists with the same',
  '// WMI CreationDate (captured while the arming process was provably alive) and',
  '// the same executable path - a reused PID never matches both.',
  'var args = WScript.Arguments;',
  'var pid = parseInt(args(0), 10);',
  'var graceMs = parseInt(args(1), 10);',
  "var expectPath = ('' + args(2)).toLowerCase();",
  '',
  'function query() {',
  '  try {',
  "    var wmi = GetObject('winmgmts:{impersonationLevel=impersonate}!\\\\\\\\.\\\\root\\\\cimv2');",
  "    var sql = 'SELECT ProcessId, ExecutablePath, CreationDate FROM Win32_Process WHERE ProcessId=' + pid;",
  '    var rows = new Enumerator(wmi.ExecQuery(sql));',
  '    return rows.atEnd() ? null : rows.item();',
  '  } catch (e) {',
  "    return null; // WMI unavailable -> never kill (fail toward 'no kill')",
  '  }',
  '}',
  '',
  'var before = query();',
  'if (before !== null) {',
  "  var started = '' + before.CreationDate;",
  '  WScript.Sleep(graceMs);',
  '  var after = query();',
  "  if (after !== null && ('' + after.CreationDate) === started && ('' + after.ExecutablePath).toLowerCase() === expectPath) {",
  '    try {',
  '      after.Terminate();',
  '    } catch (e2) {',
  '      // already exiting / access denied -> nothing to do',
  '    }',
  '  }',
  '}',
  '',
].join('\r\n');

let _watchdogScriptPath: string | null = null;
let _watchdogScriptPrepareFailed = false;

export function prepareShutdownWatchdogScript(
  options: { platform?: NodeJS.Platform; tmpDir?: string } = {},
): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;
  if (_watchdogScriptPath) {
    if (existsSync(_watchdogScriptPath)) return _watchdogScriptPath;
    _watchdogScriptPath = null;
  }
  if (_watchdogScriptPrepareFailed) return null;
  try {
    const dir = mkdtempSync(join(options.tmpDir ?? tmpdir(), 'cindy-wd-'));
    const scriptPath = join(dir, 'watchdog.js');
    writeFileSync(scriptPath, WATCHDOG_SCRIPT_CONTENT);
    _watchdogScriptPath = scriptPath;
    return scriptPath;
  } catch (e) {
    _watchdogScriptPrepareFailed = true;
    throw e;
  }
}

let _watchdogArmed = false;
const WATCHDOG_MAX_SPAWN_ATTEMPTS = 3;
let _watchdogSpawnAttempts = 0;

function noteWatchdogSpawnFailure(err: unknown, options: Parameters<typeof armShutdownHardKillWatchdog>[0]): void {
  _watchdogArmed = false;
  if (_watchdogSpawnAttempts < WATCHDOG_MAX_SPAWN_ATTEMPTS) {
    log.warn('shutdown hard-kill watchdog process failed to start (retrying)', err);
    armShutdownHardKillWatchdog(options);
    return;
  }
  log.error(
    `shutdown hard-kill watchdog UNAVAILABLE after ${_watchdogSpawnAttempts} spawn attempts — ` +
      'external kill backstop ABSENT for this shutdown (continuing without it)',
    err,
  );
}

export function armShutdownHardKillWatchdog(
  options: {
    spawn?: WatchdogSpawn;
    pid?: number;
    platform?: NodeJS.Platform;
    graceSeconds?: number;
    execPath?: string;
    tmpDir?: string;
  } = {},
): void {
  if (_watchdogArmed) return;
  if (_watchdogSpawnAttempts >= WATCHDOG_MAX_SPAWN_ATTEMPTS) return;
  _watchdogArmed = true;
  _watchdogSpawnAttempts += 1;
  const spawnFn = options.spawn ?? spawn;
  const pid = options.pid ?? process.pid;
  const platform = options.platform ?? process.platform;
  const graceSeconds = options.graceSeconds ?? SHUTDOWN_HARD_KILL_GRACE_SECONDS;
  const execPath = options.execPath ?? process.execPath;
  try {
    const child =
      platform === 'win32'
        ? (() => {
            const scriptPath = prepareShutdownWatchdogScript({
              platform,
              tmpDir: options.tmpDir,
            });
            if (!scriptPath) throw new Error('watchdog script unavailable');
            return spawnFn(
              `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\wscript.exe`,
              [
                '//B',
                '//E:JScript',
                scriptPath,
                String(pid),
                String(graceSeconds * 1000),
                execPath,
              ],
              { detached: true, windowsHide: true, stdio: 'ignore' },
            );
          })()
        : spawnFn(
            '/bin/sh',
            [
              '-c',
              `started="$(ps -p ${pid} -o lstart= 2>/dev/null)"; ` +
                `[ -n "$started" ] || exit 0; ` +
                `sleep ${graceSeconds}; ` +
                `[ "$(ps -p ${pid} -o lstart= 2>/dev/null)" = "$started" ] && ` +
                `ps -p ${pid} -o command= 2>/dev/null | grep -qF '${execPath.replace(/'/g, `'\\''`)}' && ` +
                `kill -9 ${pid} 2>/dev/null`,
            ],
            { detached: true, stdio: 'ignore' },
          );
    child.once?.('error', (err) => {
      noteWatchdogSpawnFailure(err, options);
    });
    child.unref();
    log.info(`arming shutdown hard-kill watchdog: pid=${pid} grace=${graceSeconds}s`);
  } catch (err) {
    noteWatchdogSpawnFailure(err, options);
  }
}

let _installed = false;
let _isDisposing = false;
let _quitTimeoutMs = 2000;
let _disposeStarted: Promise<void> | null = null;

type FatalShutdownListener = (reason: string) => void;
const fatalShutdownListeners: FatalShutdownListener[] = [];

export function onFatalShutdown(listener: FatalShutdownListener): void {
  fatalShutdownListeners.push(listener);
}

export function isFatalShutdownReason(reason: string): boolean {
  return reason === 'uncaughtException' || reason.startsWith('render-process-gone:');
}

function notifyFatalShutdown(reason: string): void {
  if (!isFatalShutdownReason(reason)) return;
  for (const listener of fatalShutdownListeners) {
    try {
      listener(reason);
    } catch (err) {
      log.warn('fatal-shutdown listener threw', err);
    }
  }
}

const mainRenderers = new WeakSet<Electron.WebContents>();
const isolatedRenderers = new WeakMap<Electron.WebContents, string>();
interface MainRendererRecoveryState {
  attempts: number;
  timeout?: NodeJS.Timeout;
}
const mainRendererRecoveryStates = new WeakMap<Electron.WebContents, MainRendererRecoveryState>();
interface MainRendererCrashRecoveryState {
  timestamps: number[];
  pending: boolean;
  timeout?: NodeJS.Timeout;
}
const mainRendererCrashRecoveryStates = new WeakMap<
  Electron.WebContents,
  MainRendererCrashRecoveryState
>();
interface MainRendererOomRecoveryState {
  attempt: number;
  timestamps: number[];
  timeout?: NodeJS.Timeout;
  route?: string;
  notified?: boolean;
  pending: boolean;
}
const mainRendererOomRecoveryStates = new WeakMap<Electron.WebContents, MainRendererOomRecoveryState>();
let nextMainRendererOomRecoveryAttempt = 0;
const MAIN_RENDERER_RELOAD_LIMIT = 2;
const MAIN_RENDERER_RELOAD_TIMEOUT_MS = 30_000;
const MAIN_RENDERER_CRASH_WINDOW_MS = 10 * 60 * 1000;
const MAIN_RENDERER_CRASH_RELOAD_LIMIT = 2;
const MAIN_RENDERER_OOM_WINDOW_MS = 10 * 60 * 1000;
const MAIN_RENDERER_OOM_RECOVERY_LIMIT = 2;
const MAIN_RENDERER_OOM_SAFE_HASH = '#/cc-agent/new';
let currentMainRenderer: WeakRef<Electron.WebContents> | undefined;
let currentMainRendererIsQuitting: (() => boolean) | undefined;

function clearMainRendererExternalKillRecovery(contents: Electron.WebContents): void {
  const recovery = mainRendererRecoveryStates.get(contents);
  if (recovery?.timeout) clearTimeout(recovery.timeout);
  mainRendererRecoveryStates.delete(contents);
}

function clearPendingMainRendererCrashReload(contents: Electron.WebContents): void {
  const recovery = mainRendererCrashRecoveryStates.get(contents);
  if (!recovery) return;
  if (recovery.timeout) clearTimeout(recovery.timeout);
  recovery.timeout = undefined;
  recovery.pending = false;
}

function clearPendingMainRendererOomRecovery(contents: Electron.WebContents): void {
  const recovery = mainRendererOomRecoveryStates.get(contents);
  if (!recovery) return;
  if (recovery.timeout) clearTimeout(recovery.timeout);
  recovery.timeout = undefined;
  recovery.pending = false;
}

export function trackIsolatedRenderer(contents: Electron.WebContents, description: string): void {
  isolatedRenderers.set(contents, description);
}

export function trackMainWindow(window: BrowserWindow, isQuitting: () => boolean): void {
  const contents = window.webContents;
  const previousMain = currentMainRenderer?.deref();
  if (previousMain && previousMain !== contents) {
    clearMainRendererExternalKillRecovery(previousMain);
    clearPendingMainRendererCrashReload(previousMain);
    clearPendingMainRendererOomRecovery(previousMain);
  }
  mainRenderers.add(contents);
  currentMainRenderer = new WeakRef(contents);
  currentMainRendererIsQuitting = isQuitting;
  contents.on?.('did-finish-load', () => {
    clearMainRendererExternalKillRecovery(contents);
    clearPendingMainRendererCrashReload(contents);
    const oomRecovery = mainRendererOomRecoveryStates.get(contents);
    if (oomRecovery?.pending && !oomRecovery.notified) {
      if (oomRecovery.timeout) clearTimeout(oomRecovery.timeout);
      oomRecovery.timeout = undefined;
      oomRecovery.pending = false;
      oomRecovery.notified = true;
      try {
        contents.send('main-renderer:oom-recovered', {
          reason: 'oom',
          route: oomRecovery.route,
        });
      } catch (err) {
        log.warn('failed to send main renderer OOM recovery state', err);
      }
    }
  });
  contents.on?.('did-fail-load', (_event, errorCode, _description, _validatedURL, isMainFrame) => {
    if (isMainFrame !== true || errorCode === -3) return;
    if (mainRendererOomRecoveryStates.get(contents)?.pending === true) {
      if (_isDisposing || currentMainRenderer?.deref() !== contents || isQuitting()) {
        clearPendingMainRendererOomRecovery(contents);
        return;
      }
      shutDownAfterMainRendererOomRecoveryFailure();
      return;
    }
    if (mainRendererCrashRecoveryStates.get(contents)?.pending === true) {
      if (_isDisposing || currentMainRenderer?.deref() !== contents || isQuitting()) {
        clearPendingMainRendererCrashReload(contents);
        return;
      }
      if (!recoverMainRendererAfterCrash(contents, undefined, isQuitting)) {
        shutDownAfterMainRendererCrashRecoveryFailure(contents);
      }
      return;
    }
    if (mainRendererRecoveryStates.has(contents) && !reloadMainRendererAfterExternalKill(contents, isQuitting)) {
      shutDownAfterMainRendererRecoveryFailure(contents);
    }
  });
  window.on('close', () => {
    if (isQuitting() && currentMainRenderer?.deref() === contents) {
      clearMainRendererExternalKillRecovery(contents);
      clearPendingMainRendererCrashReload(contents);
      clearPendingMainRendererOomRecovery(contents);
      currentMainRenderer = undefined;
      currentMainRendererIsQuitting = undefined;
    }
  });
  window.on('closed', () => {
    clearMainRendererExternalKillRecovery(contents);
    clearPendingMainRendererCrashReload(contents);
    clearPendingMainRendererOomRecovery(contents);
  });
}

function shutDownAfterMainRendererOomRecoveryFailure(): void {
  if (_isDisposing) return;
  armShutdownHardKillWatchdog();
  log.error('main renderer OOM safe view did not recover — shutting down reason=oom');
  void beginShutdown(_quitTimeoutMs, 'render-process-gone:oom').finally(() => {
    flushMainLogSync({ enterSyncMode: true });
    app.exit(1);
  });
}

function safeMainRendererRoute(contents: Electron.WebContents, previousRoute?: string): string | undefined {
  try {
    const url = new URL(contents.getURL());
    if (
      previousRoute && url.hash === MAIN_RENDERER_OOM_SAFE_HASH &&
      url.searchParams.get('oomRecovery') === '1' && url.searchParams.get('oomRoute') === previousRoute
    ) return previousRoute;
    return url.hash.length > 1 ? url.hash.slice(1).slice(0, 2048) : undefined;
  } catch {
    return undefined;
  }
}

function recoverMainRendererAfterOom(
  contents: Electron.WebContents,
  isQuitting?: () => boolean,
): boolean {
  if (_isDisposing) return false;
  if (currentMainRenderer?.deref() !== contents) return false;
  if ((isQuitting ?? currentMainRendererIsQuitting)?.() === true) return false;
  try {
    if (contents.isDestroyed() || typeof contents.loadURL !== 'function' || typeof contents.getURL !== 'function') return false;
  } catch {
    return false;
  }
  clearMainRendererExternalKillRecovery(contents);
  clearPendingMainRendererCrashReload(contents);
  const now = Date.now();
  const previous = mainRendererOomRecoveryStates.get(contents);
  if (previous?.timeout) clearTimeout(previous.timeout);
  const timestamps = (previous?.timestamps ?? []).filter((timestamp) => now - timestamp < MAIN_RENDERER_OOM_WINDOW_MS);
  if (timestamps.length >= MAIN_RENDERER_OOM_RECOVERY_LIMIT) {
    mainRendererOomRecoveryStates.delete(contents);
    return false;
  }
  const route = safeMainRendererRoute(contents, previous?.route);
  const state: MainRendererOomRecoveryState = {
    attempt: ++nextMainRendererOomRecoveryAttempt,
    timestamps: [...timestamps, now],
    route,
    pending: true,
  };
  mainRendererOomRecoveryStates.set(contents, state);
  try {
    const currentUrl = new URL(contents.getURL());
    currentUrl.searchParams.set('oomRecovery', '1');
    if (route) currentUrl.searchParams.set('oomRoute', route);
    currentUrl.hash = MAIN_RENDERER_OOM_SAFE_HASH;
    void Promise.resolve(contents.loadURL(currentUrl.toString())).catch((err: unknown) => {
      const current = mainRendererOomRecoveryStates.get(contents);
      const errorCode =
        err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
      const isExpectedNavigationAbort = errorCode === 'ERR_ABORTED' || errorCode === -3;
      if (isExpectedNavigationAbort || current?.attempt !== state.attempt || state.pending !== true) return;
      log.error('failed to load main renderer OOM safe view', err);
      shutDownAfterMainRendererOomRecoveryFailure();
    });
    state.timeout = setTimeout(() => {
      if (mainRendererOomRecoveryStates.get(contents) !== state) return;
      shutDownAfterMainRendererOomRecoveryFailure();
    }, MAIN_RENDERER_RELOAD_TIMEOUT_MS);
    log.warn(`main renderer ran out of memory; loading safe view (${state.timestamps.length}/${MAIN_RENDERER_OOM_RECOVERY_LIMIT})`);
    return true;
  } catch (err) {
    mainRendererOomRecoveryStates.delete(contents);
    log.error('failed to prepare main renderer OOM safe view', err);
    return false;
  }
}

function shutDownAfterMainRendererRecoveryFailure(contents: Electron.WebContents): void {
  if (_isDisposing) return;
  armShutdownHardKillWatchdog();
  log.error(
    `main renderer did not recover after external kill — shutting down${renderProcessGoneDiagnosticsSuffix(contents, 'main')}`,
  );
  void beginShutdown(_quitTimeoutMs, 'render-process-gone:killed').finally(() => {
    flushMainLogSync({ enterSyncMode: true });
    app.exit(1);
  });
}

function reloadMainRendererAfterExternalKill(
  contents: Electron.WebContents,
  isQuitting?: () => boolean,
): boolean {
  if (currentMainRenderer?.deref() !== contents || isQuitting?.() === true) return false;
  clearPendingMainRendererCrashReload(contents);
  clearPendingMainRendererOomRecovery(contents);
  const recovery = mainRendererRecoveryStates.get(contents);
  const attempts = recovery?.attempts ?? 0;
  if (attempts >= MAIN_RENDERER_RELOAD_LIMIT) {
    clearMainRendererExternalKillRecovery(contents);
    return false;
  }
  const diagnosticsSuffix = renderProcessGoneDiagnosticsSuffix(contents, 'main');
  try {
    const nextAttempt = attempts + 1;
    clearMainRendererExternalKillRecovery(contents);
    const nextRecovery: MainRendererRecoveryState = { attempts: nextAttempt };
    mainRendererRecoveryStates.set(contents, nextRecovery);
    contents.reload();
    nextRecovery.timeout = setTimeout(() => {
      if (mainRendererRecoveryStates.get(contents) !== nextRecovery) return;
      delete nextRecovery.timeout;
      if (!reloadMainRendererAfterExternalKill(contents, isQuitting)) {
        shutDownAfterMainRendererRecoveryFailure(contents);
      }
    }, MAIN_RENDERER_RELOAD_TIMEOUT_MS);
    log.warn(
      `main renderer was killed externally; reloading (${nextAttempt}/${MAIN_RENDERER_RELOAD_LIMIT})` + diagnosticsSuffix,
    );
    return true;
  } catch (err) {
    clearMainRendererExternalKillRecovery(contents);
    log.error(`failed to reload main renderer after external kill${diagnosticsSuffix}`, err);
    return false;
  }
}

function retireSecondaryWindowAfterExternalKill(contents: Electron.WebContents): boolean {
  if (!findLiveSecondaryWindowByContents(contents)) return false;
  const diagnosticsSuffix = renderProcessGoneDiagnosticsSuffix(contents, 'secondary');
  log.warn(`secondary window renderer was killed externally; closing the window${diagnosticsSuffix}`);
  setImmediate(() => {
    if (_isDisposing) return;
    try {
      findLiveSecondaryWindowByContents(contents)?.destroy();
    } catch (err) {
      log.error(`failed to close secondary window after external kill${diagnosticsSuffix}`, err);
    }
  });
  return true;
}

function shutDownAfterMainRendererCrashRecoveryFailure(contents: Electron.WebContents): void {
  if (_isDisposing) return;
  armShutdownHardKillWatchdog();
  log.error(
    `main renderer did not recover after crash — shutting down${renderProcessGoneDiagnosticsSuffix(contents, 'main')}`,
  );
  void beginShutdown(_quitTimeoutMs, 'render-process-gone:crashed').finally(() => {
    flushMainLogSync({ enterSyncMode: true });
    app.exit(1);
  });
}

function recoverMainRendererAfterCrash(
  contents: Electron.WebContents,
  details?: Pick<Electron.RenderProcessGoneDetails, 'reason' | 'exitCode'>,
  isQuitting?: () => boolean,
): boolean {
  if (_isDisposing) return false;
  if (currentMainRenderer?.deref() !== contents) return false;
  if ((isQuitting ?? currentMainRendererIsQuitting)?.() === true) return false;
  try {
    if (contents.isDestroyed() || typeof contents.reload !== 'function') return false;
  } catch {
    return false;
  }
  clearMainRendererExternalKillRecovery(contents);
  clearPendingMainRendererOomRecovery(contents);
  const now = Date.now();
  const previous = mainRendererCrashRecoveryStates.get(contents);
  if (previous?.timeout) clearTimeout(previous.timeout);
  const recentTimestamps = (previous?.timestamps ?? []).filter(
    (timestamp) => now - timestamp < MAIN_RENDERER_CRASH_WINDOW_MS,
  );
  const diagnosticsSuffix = renderProcessGoneDiagnosticsSuffix(contents, 'main');
  if (recentTimestamps.length >= MAIN_RENDERER_CRASH_RELOAD_LIMIT) {
    mainRendererCrashRecoveryStates.set(contents, {
      timestamps: recentTimestamps,
      pending: false,
    });
    if (details) {
      log.error(
        `main renderer crash recovery budget exhausted (${recentTimestamps.length}/${MAIN_RENDERER_CRASH_RELOAD_LIMIT} within ${MAIN_RENDERER_CRASH_WINDOW_MS}ms)${diagnosticsSuffix}`,
      );
    }
    return false;
  }
  const nextTimestamps = [...recentTimestamps, now];
  const nextState: MainRendererCrashRecoveryState = {
    timestamps: nextTimestamps,
    pending: true,
  };
  mainRendererCrashRecoveryStates.set(contents, nextState);
  try {
    contents.reload();
    if (mainRendererCrashRecoveryStates.get(contents) === nextState && nextState.pending) {
      nextState.timeout = setTimeout(() => {
        if (mainRendererCrashRecoveryStates.get(contents) !== nextState || !nextState.pending) return;
        nextState.timeout = undefined;
        if (
          _isDisposing ||
          currentMainRenderer?.deref() !== contents ||
          (isQuitting ?? currentMainRendererIsQuitting)?.() === true
        ) {
          nextState.pending = false;
          return;
        }
        if (!recoverMainRendererAfterCrash(contents, undefined, isQuitting)) {
          shutDownAfterMainRendererCrashRecoveryFailure(contents);
        }
      }, MAIN_RENDERER_RELOAD_TIMEOUT_MS);
    }
    if (details) {
      log.error(
        `render-process-gone: reason=${details.reason} exitCode=${details.exitCode}` +
          `${diagnosticsSuffix} — reloading main renderer (${nextTimestamps.length}/${MAIN_RENDERER_CRASH_RELOAD_LIMIT})`,
      );
    } else {
      log.warn(
        `main renderer crash recovery retrying reload (${nextTimestamps.length}/${MAIN_RENDERER_CRASH_RELOAD_LIMIT})${diagnosticsSuffix}`,
      );
    }
    return true;
  } catch (err) {
    if (nextState.timeout) clearTimeout(nextState.timeout);
    nextState.timeout = undefined;
    nextState.pending = false;
    log.error(`failed to reload main renderer after crash${diagnosticsSuffix}`, err);
    return false;
  }
}

const SECONDARY_OOM_NOTICE_INTERVAL_MS = 30_000;
let lastSecondaryOomNoticeAt = -Infinity;

function formatSecondaryOomNoticeError(err: unknown): string {
  try {
    const normalized = describeErrorChain(err)
      .replace(/\p{Bidi_Control}/gu, '')
      .replace(/[\s\p{Cc}]+/gu, ' ')
      .trim();
    const redacted = redactDiagnosticText(normalized, MAX_MESSAGE_CHARS).trim();
    return redacted || '[error details unavailable]';
  } catch {
    return '[error details unavailable]';
  }
}

function notifySecondaryWindowOom(): void {
  const now = performance.now();
  if (now - lastSecondaryOomNoticeAt < SECONDARY_OOM_NOTICE_INTERVAL_MS) return;
  try {
    if (!getDesktopNotificationsEnabled() || !Notification.isSupported()) return;
    lastSecondaryOomNoticeAt = now;
    showLocalDesktopNotification(new Notification({
      title: app.name,
      body: t('rendererOomRecovery.secondaryClosed'),
      silent: true,
    }));
  } catch (err) {
    log.warn(`failed to show secondary window OOM notice: ${formatSecondaryOomNoticeError(err)}`);
  }
}

function retireSecondaryWindowAfterRendererGone(
  contents: Electron.WebContents,
  details: Pick<Electron.RenderProcessGoneDetails, 'reason' | 'exitCode'>,
): boolean {
  const target = findLiveSecondaryWindowByContents(contents);
  if (!target) return false;
  const notify = details.reason === 'oom' && isSecondaryAppWindow(target);
  const diagnosticsSuffix = renderProcessGoneDiagnosticsSuffix(contents, 'secondary');
  log.error(
    `render-process-gone: reason=${details.reason} exitCode=${details.exitCode}` +
      `${diagnosticsSuffix} — closing secondary window`,
  );
  setImmediate(() => {
    if (_isDisposing) return;
    try {
      if (findLiveSecondaryWindowByContents(contents) === target) target.destroy();
      if (notify && target.isDestroyed()) notifySecondaryWindowOom();
    } catch (err) {
      log.error(`failed to close secondary window after renderer gone${diagnosticsSuffix}`, err);
    }
  });
  return true;
}

interface IsolatedRendererGoneInfo {
  role: string;
  description: string;
}

function readWebContentsIdForDiagnostics(contents: Electron.WebContents): string {
  try {
    const id = contents.id;
    return typeof id === 'number' && Number.isFinite(id) ? String(id) : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

function readRendererPidForDiagnostics(contents: Electron.WebContents): string {
  try {
    if (typeof contents.isDestroyed !== 'function' || contents.isDestroyed()) return 'unavailable';
    if (typeof contents.getOSProcessId !== 'function') return 'unavailable';
    const pid = contents.getOSProcessId();
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? String(pid) : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

function readElectronVersionForDiagnostics(): string {
  const version = (process.versions as Record<string, string | undefined> | undefined)?.electron;
  return typeof version === 'string' && version.length > 0 ? version : 'unknown';
}

function renderProcessGoneDiagnosticsSuffix(contents: Electron.WebContents, role: string): string {
  return (
    ` role=${role}` +
    ` webContentsId=${readWebContentsIdForDiagnostics(contents)}` +
    ` rendererPid=${readRendererPidForDiagnostics(contents)}` +
    ` electron=${readElectronVersionForDiagnostics()}`
  );
}

function isolatedRendererDescription(contents: Electron.WebContents): IsolatedRendererGoneInfo | undefined {
  if (currentMainRenderer?.deref() === contents) return;
  const tracked = isolatedRenderers.get(contents);
  if (tracked) {
    return { role: 'tracked-isolated', description: `${tracked} render-process-gone (isolated, no shutdown)` };
  }
  if (mainRenderers.has(contents)) {
    return { role: 'retired-main', description: 'retired main renderer render-process-gone (isolated, no shutdown)' };
  }
  if (isCaptureWindowWebContents(contents)) {
    return { role: 'capture-transport', description: 'capture transport render-process-gone (isolated, no shutdown)' };
  }

  let id: number;
  let type: string;
  try {
    if (contents.isDestroyed()) {
      return { role: 'unidentified', description: 'unidentified render-process-gone (isolated, no shutdown)' };
    }
    id = contents.id;
    type = contents.getType();
  } catch {
    return { role: 'unidentified', description: 'unidentified render-process-gone (isolated, no shutdown)' };
  }
  if (isGhostSandboxWebContentsId(id)) {
    return { role: 'ghost-sandbox', description: 'ghost sandbox render-process-gone (isolated, no shutdown)' };
  }
  if (type === 'webview') {
    return { role: 'webview', description: 'webview guest render-process-gone (isolated, no shutdown)' };
  }
  if (isRsbNativePopupWebContentsId(id)) {
    return { role: 'native-popup', description: 'native popup render-process-gone (isolated, no shutdown)' };
  }
  if (isResourceUsageWebContentsId(id) || isRemoteDesktopViewer(id) || isDeviceTerminalWindow(id) || isCloudLoginWindow(id)) {
    return { role: 'resource-usage', description: 'resource usage render-process-gone (isolated, no shutdown)' };
  }
  if (isRsbWindowWebContentsId(id)) {
    return { role: 'right-sidebar', description: 'right sidebar render-process-gone (isolated, no shutdown)' };
  }
  if (isReviewArtifactConfirmWebContentsId(id)) {
    return { role: 'review-artifact-consent', description: 'Review artifact consent render-process-gone (isolated, access denied)' };
  }
}

function beginShutdown(timeoutMs: number, reason: string): Promise<void> {
  if (_disposeStarted) return _disposeStarted;
  _isDisposing = true;
  const main = currentMainRenderer?.deref();
  if (main) {
    clearMainRendererExternalKillRecovery(main);
    clearPendingMainRendererCrashReload(main);
    clearPendingMainRendererOomRecovery(main);
  }
  armShutdownHardKillWatchdog();
  log.info(`beginShutdown timeoutMs=${timeoutMs} reason=${reason}`);
  noteShutdownBegin(reason);
  flushMainLogSync({ enterSyncMode: true });
  notifyFatalShutdown(reason);
  _disposeStarted = runQuitDisposers(timeoutMs)
    .then(() => {
      log.info('runQuitDisposers completed');
      noteQuitDisposersCompleted();
      quitObserver?.completed(reason);
    })
    .catch((err) => {
      quitObserver?.fault();
      log.error('runQuitDisposers threw', err);
    })
    .finally(() => {
      flushMainLogSync({ enterSyncMode: true });
    });
  return _disposeStarted;
}

export function isPreRunHookProtocolSkip(
  details: Pick<Electron.Details, 'type' | 'reason' | 'exitCode' | 'name'>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (details.type !== 'Utility' || details.name !== PRE_RUN_HOOK_UTILITY_SERVICE_NAME) {
    return false;
  }
  if (platform === 'win32') {
    return (
      (details.reason === 'crashed' || details.reason === 'abnormal-exit') &&
      details.exitCode === PRE_RUN_HOOK_SKIP_EXIT_CODE
    );
  }
  return (
    details.reason === 'abnormal-exit' &&
    (details.exitCode === PRE_RUN_HOOK_SKIP_EXIT_CODE << 8 ||
      details.exitCode === PRE_RUN_HOOK_SKIP_EXIT_CODE)
  );
}

export function installQuitHandler(timeoutMs = 2000): void {
  if (_installed) return;
  _installed = true;
  _quitTimeoutMs = timeoutMs;

  if (process.platform === 'win32') {
    try {
      prepareShutdownWatchdogScript();
    } catch (err) {
      log.warn('failed to pre-generate shutdown watchdog script (absent for this session)', err);
    }
  }

  onQuit(
    'flush-storage-data',
    () => {
      try {
        const result = flushAttachedClientStorageSafely({
          flushStorageData: () => session.defaultSession.flushStorageData(),
          sessionDataDir: () => app.getPath('sessionData'),
          layout: getActiveAttachedClientData(),
        });
        if (!result.flushed) {
          log.warn('skipped flushStorageData for unisolated attached sessionData');
        }
      } catch (err) {
        log.warn('flushStorageData threw', err);
      }
    },
    'post-async',
  );

  let beforeQuitExitCode: number | undefined;
  app.on('before-quit', (e) => {
    armShutdownHardKillWatchdog();
    log.info('before-quit received');
    if (_isDisposing) {
      flushMainLogSync({ enterSyncMode: true });
      if (beforeQuitExitCode !== undefined) e.preventDefault();
      return;
    }
    e.preventDefault();
    beforeQuitExitCode = 0;
    void beginShutdown(timeoutMs, 'before-quit').finally(() => {
      flushMainLogSync({ enterSyncMode: true });
      app.exit(beforeQuitExitCode);
    });
  });

  const shutdownSignals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  if (process.platform === 'win32') shutdownSignals.push('SIGBREAK');
  for (const sig of shutdownSignals) {
    process.on(sig, () => {
      armShutdownHardKillWatchdog();
      log.info(`received ${sig}, gracefully shutting down`);
      if (_isDisposing) {
        flushMainLogSync({ enterSyncMode: true });
        return;
      }
      if (app.isReady()) {
        flushMainLogSync();
        app.quit();
      } else {
        const code = sig === 'SIGINT' ? 130 : sig === 'SIGTERM' ? 143 : 131;
        void beginShutdown(timeoutMs, `signal:${sig}`).finally(() => {
          flushMainLogSync({ enterSyncMode: true });
          app.exit(code);
        });
      }
    });
  }

  process.on('exit', (code) => {
    if (!_isDisposing) {
      log.warn(`process exit without lifecycle disposal code=${code}`);
    }
    flushMainLogSync({ enterSyncMode: true });
  });

  process.on('uncaughtException', (err) => {
    if (isBrokenStdioError(err)) {
      disableDevTerminalMirror();
      if (!brokenStdioWarningLogged) {
        brokenStdioWarningLogged = true;
        log.warn('disabled dev terminal log mirror after broken stdio', err);
      }
      return;
    }
    if (isMacConnectAddressUnavailable(err)) {
      broadcastTransientNetworkErrorTip({ code: 'EADDRNOTAVAIL' });
      return;
    }
    if (isTransientNetworkError(err)) {
      log.error('ignored transient network error (no shutdown)', err);
      broadcastTransientNetworkErrorTip(err);
      return;
    }
    armShutdownHardKillWatchdog();
    log.error('uncaughtException — shutting down', err);
    if (_isDisposing) {
      flushMainLogSync({ enterSyncMode: true });
      if (beforeQuitExitCode === 0) {
        beforeQuitExitCode = 1;
        noteUncaughtExceptionDuringQuit();
        notifyFatalShutdown('uncaughtException');
      }
      return;
    }
    void beginShutdown(timeoutMs, 'uncaughtException').finally(() => {
      flushMainLogSync({ enterSyncMode: true });
      app.exit(1);
    });
  });

  process.on('unhandledRejection', (reason) => {
    log.error('unhandledRejection (continuing)', reason);
  });

  app.on('render-process-gone', (_event, webContents, details) => {
    const isolated = isolatedRendererDescription(webContents);
    if (isolated) {
      log.warn(
        `${isolated.description}: reason=${details.reason} exitCode=${details.exitCode}` +
          renderProcessGoneDiagnosticsSuffix(webContents, isolated.role),
      );
      return;
    }
    const role =
      currentMainRenderer?.deref() === webContents
        ? 'main'
        : findLiveSecondaryWindowByContents(webContents)
          ? 'secondary'
          : 'unregistered';
    if (details.reason === 'killed' && !_isDisposing && reloadMainRendererAfterExternalKill(webContents)) return;
    if (details.reason === 'killed' && !_isDisposing && retireSecondaryWindowAfterExternalKill(webContents)) return;
    if (details.reason === 'crashed' && !_isDisposing && recoverMainRendererAfterCrash(webContents, details)) return;
    if (details.reason === 'oom' && !_isDisposing && recoverMainRendererAfterOom(webContents)) return;
    if (!_isDisposing && retireSecondaryWindowAfterRendererGone(webContents, details)) return;
    armShutdownHardKillWatchdog();
    log.error(
      `render-process-gone: reason=${details.reason} exitCode=${details.exitCode}` +
        renderProcessGoneDiagnosticsSuffix(webContents, role),
    );
    if (_isDisposing) {
      flushMainLogSync({ enterSyncMode: true });
      return;
    }
    void beginShutdown(timeoutMs, `render-process-gone:${details.reason}`).finally(() => {
      flushMainLogSync({ enterSyncMode: true });
      app.exit(1);
    });
  });

  const gpuCrashTracker = createGpuCrashTracker();
  app.on('child-process-gone', (_event, details) => {
    const desc =
      `child-process-gone: type=${details.type} reason=${details.reason} ` +
      `exitCode=${details.exitCode ?? '?'}` +
      (details.name ? ` name=${details.name}` : '') +
      (details.serviceName ? ` serviceName=${details.serviceName}` : '');
    const startupGpuKill = process.platform === 'win32' && details.type === 'GPU'
      && details.reason === 'killed' && details.exitCode === 1
      && !_isDisposing && !currentMainRendererIsQuitting?.()
      && process.uptime() * 1000 <= GPU_CRASH_LOOP_WINDOW_MS;
    if (details.reason === 'clean-exit' || (details.reason === 'killed' && !startupGpuKill)) {
      log.info(desc);
      return;
    }
    if (isPreRunHookProtocolSkip(details)) {
      log.info(`${desc} (expected pre-run hook skip)`);
      return;
    }
    log.error(desc);
    if (details.type === 'GPU') {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && win.isVisible() && !win.webContents.isDestroyed()) {
          try {
            win.webContents.invalidate();
          } catch {
          }
        }
      }
      const crashStatus = gpuCrashTracker.record(Date.now());
      if (crashStatus.thresholdReached) {
        try {
          const targetUserDataDir = app.getPath('userData');
          if (!isIsolatedClientWriteTarget(targetUserDataDir)) {
            log.warn('skipped GPU crash-loop fallback write into adopted profile directory');
          } else {
            const armed = recordGpuCrashLoopFallback({
              userDataDir: targetUserDataDir,
              appVersion: app.getVersion(),
              crashCount: crashStatus.crashCount,
            });
            if (armed) {
              log.warn(
                `GPU process crashed ${crashStatus.crashCount} times within window — ` +
                  'armed software-rendering fallback for next restart ' +
                  '(set XDT_DISABLE_HARDWARE_ACCELERATION=0 to bypass)',
              );
            }
          }
        } catch (err) {
          log.warn('failed to persist GPU crash-loop fallback policy', err);
        }
      }
    }
  });

  if (process.platform === 'win32') {
    const onSessionEnd = (event: Electron.WindowSessionEndEvent) => {
      noteExpectedExit(WINDOWS_SESSION_END_REASON);
      log.info(`session-end received reasons=${event.reasons.join(',')}`);
      flushMainLogSync({ enterSyncMode: true });
    };
    for (const win of BrowserWindow.getAllWindows()) win.on('session-end', onSessionEnd);
    app.on('browser-window-created', (_event, win) => win.on('session-end', onSessionEnd));
  }

}
