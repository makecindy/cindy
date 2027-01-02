import { releaseFailure, type ProfileHold } from './profile-hold.js';
import fs from 'node:fs';
import { configureWorktreeHostSingletonProof } from '../../../desktop/src/main/worktree/runtimeLeases.js';
import type { ChildProcess } from 'node:child_process';
import { cutoverScope } from '../../../desktop/src/main/host-cutover-launch.js';
import fsp from 'node:fs/promises';
import path from 'node:path';

import {
  findConcurrentLiveInstancePids, parseRegisteredInstanceCandidate, recordedPidMayStillBeLive,
  type ConcurrentInstanceScanDeps,
} from '../../../desktop/src/main/concurrentInstanceScan.js';
import {
  readProcessIdentities,
  type ProcessIdentitySnapshot,
} from '../../../desktop/src/main/processIdentity.js';
import { explicitPorts } from './explicit-ports.js';

export const HOST_PROFILE_IN_USE_BY_DESKTOP = 'HOST_PROFILE_IN_USE_BY_DESKTOP';

export class HostProfileInUseError extends Error {
  readonly code = HOST_PROFILE_IN_USE_BY_DESKTOP;
  constructor(message: string) {
    super(message);
    this.name = 'HostProfileInUseError';
  }
}

export interface ProfileScanPorts {
  readdir(dir: string): Promise<string[]>;
  readFile(file: string): Promise<string>;
  readlink(file: string): Promise<string>;
  lstat(file: string): Promise<{ isDirectory(): boolean; mtimeMs?: number }>;
  selfPid(): number;
  isPidAlive(pid: number): boolean;
  readProcessIdentities(pids: readonly number[]): Promise<ReadonlyMap<number, ProcessIdentitySnapshot | null>>;
  unlink(file: string): Promise<void>;
}

export const nodeProfileScanPorts: ProfileScanPorts = {
  readdir: dir => fsp.readdir(dir),
  readFile: file => fsp.readFile(file, 'utf8'),
  readlink: file => fsp.readlink(file),
  lstat: file => fsp.lstat(file),
  selfPid: () => process.pid,
  isPidAlive: pid => {
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
  },
  readProcessIdentities: pids => readProcessIdentities(pids),
  unlink: file => fsp.unlink(file),
};

interface Registration {
  fingerprint: string;
  recordedAtMs?: number;
  rootDir?: string;
  client: boolean;
}

type StartupScanResult = 'clear' | 'desktop' | 'unknown' | 'deadline';
interface StartupScanClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
const startupClock: StartupScanClock = {
  now: () => performance.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};
const STARTUP_RECHECK_DELAYS_MS = [500, 1_000, 2_000];
const STARTUP_RECHECK_BUDGET_MS = 10_000;
type ReportRound = (round: number, elapsedMs: number, result: StartupScanResult) => void;

const singletonChildren = new Map<number, { scope: string; child: ChildProcess; ownsLock: () => boolean }>();

export function observeProfileSingleton(profile: string, child: ChildProcess, signal: AbortSignal, ownsLock: () => boolean): void {
  const pid = child.pid;
  if (!pid || !child.connected || signal.aborted || child.exitCode !== null || child.signalCode !== null) return;
  const entry = { scope: cutoverScope(profile), child, ownsLock };
  singletonChildren.set(pid, entry);
  configureWorktreeHostSingletonProof(isHeldProfileSingleton);
  signal.addEventListener('abort', () => {
    if (singletonChildren.get(pid) === entry) singletonChildren.delete(pid);
  }, { once: true });
}

export function isHeldProfileSingleton(pid: number, directory: string): boolean {
  const entry = singletonChildren.get(pid);
  if (!entry?.child.connected || entry.child.exitCode !== null || entry.child.signalCode !== null) return false;
  try { return entry.scope === cutoverScope(directory) && entry.ownsLock(); }
  catch { return false; }
}

export function createDesktopScanner(profileDir: string, ports: ProfileScanPorts = nodeProfileScanPorts,
  clock: StartupScanClock = startupClock, { includeClients = false, requireAdmissionClient = false, readOnly = false } = {}) {
  const identities = new Map<string, ProcessIdentitySnapshot>();

  async function discover(identityFor: (pid: number, registration?: Registration) => ProcessIdentitySnapshot | null) {
    const adopted = !includeClients && ports === nodeProfileScanPorts &&
      [...singletonChildren.keys()].some(pid => isHeldProfileSingleton(pid, profileDir));
    const registrations = new Map<number, Registration>();
    let lock: { pid: number; target: string } | undefined;
    const live = await findConcurrentLiveInstancePids(explicitPorts<ConcurrentInstanceScanDeps>({
      readdir: ports.readdir, selfPid: ports.selfPid, isPidAlive: ports.isPidAlive,
      readFile: async file => {
        const raw = await ports.readFile(file);
        const name = path.basename(file).replace(/\.bak$/, '');
        const entry = parseRegisteredInstanceCandidate(raw, name);
        if (entry) registrations.set(entry.pid, { fingerprint: `registry\u0000${raw}`, client: !adopted && allowedBesideHost(raw, requireAdmissionClient),
          recordedAtMs: entry.recordedAtMs, rootDir: entry.rootDir });
        return raw;
      },
      readlink: async file => {
        const target = await ports.readlink(file);
        const match = /-(\d+)$/.exec(target);
        if (match) lock = { pid: Number(match[1]), target };
        return target;
      },
      samePhysicalDirectory: readOnly || requireAdmissionClient ? async (left, right) => {
        try { return await fsp.realpath(left) === await fsp.realpath(right); }
        catch { return true; }
      } : undefined,
      unlink: readOnly || adopted || requireAdmissionClient ? undefined : file => ports.unlink(file),
      lstat: async file => {
        let mtimeMs: number | undefined;
        try { const stat = await ports.lstat(file); mtimeMs = stat.mtimeMs; return stat; }
        finally {
          if (lock) registrations.set(lock.pid, { fingerprint: `lock\u0000${lock.target}\u0000${mtimeMs}`,
            client: false, recordedAtMs: mtimeMs });
        }
      },
      readProcessIdentity: pid => identityFor(pid, registrations.get(pid)),
    }), profileDir);
    return new Map(live.filter(pid => includeClients || !registrations.get(pid)?.client).map(pid => [pid, registrations.get(pid)!]));
  }

  async function scanRound(previous?: Map<number, Registration>) {
    const candidates = await discover(() => null);
    const key = (pid: number, entry: Registration) => `${pid}\u0000${entry.fingerprint}`;
    const query = new Map(candidates);
    for (const [pid, entry] of previous ?? []) if (!query.has(pid) && ports.isPidAlive(pid)) query.set(pid, entry);
    const keys = new Set([...query].map(([pid, entry]) => key(pid, entry)));
    for (const cached of identities.keys()) if (previous || !keys.has(cached)) identities.delete(cached);
    const ask = [...query].filter(([pid, entry]) => !identities.has(key(pid, entry))).map(([pid]) => pid);
    if (ask.length) {
      for (const [pid, identity] of await ports.readProcessIdentities(ask)) {
        if (identity) identities.set(key(pid, query.get(pid)!), identity);
      }
    }
    const identityFor = (pid: number, entry?: Registration) => entry ? identities.get(key(pid, entry)) ?? null : null;
    const blockers = await discover(identityFor);
    for (const [pid, entry] of query) {
      if (!blockers.has(pid) && ports.isPidAlive(pid) &&
          recordedPidMayStillBeLive(entry.recordedAtMs, entry.rootDir, identityFor(pid, entry))) blockers.set(pid, entry);
    }
    if (!includeClients && !readOnly && ports === nodeProfileScanPorts) {
      for (const [pid, entry] of blockers) {
        if (entry.fingerprint.startsWith('lock\u0000') && isHeldProfileSingleton(pid, profileDir)) blockers.delete(pid);
      }
    }
    const confirmed = [...blockers].some(([pid, entry]) => identityFor(pid, entry) !== null ||
      (previous !== undefined && previous.get(pid)?.fingerprint !== entry.fingerprint));
    return { blockers, confirmed };
  }

  return async function scan(report?: ReportRound): Promise<number[]> {
    if (!report) return [...(await scanRound()).blockers.keys()];
    const start = clock.now();
    const retryDeadline = start + STARTUP_RECHECK_BUDGET_MS;
    let previous: Map<number, Registration> | undefined;
    for (let round = 1; ; round++) {
      const { blockers, confirmed } = await scanRound(previous);
      const result = !blockers.size ? 'clear' : confirmed ? 'desktop' : 'unknown';
      const now = clock.now();
      report(round, Math.round(now - start), result);
      const delay = STARTUP_RECHECK_DELAYS_MS[round - 1];
      if (result !== 'unknown' || delay === undefined) return [...blockers.keys()];

      if (now + delay <= retryDeadline) {
        await clock.sleep(delay);
        if (clock.now() <= retryDeadline) {
          previous = blockers;
          continue;
        }
      }
      report(round, Math.round(clock.now() - start), 'deadline');
      return [...blockers.keys()];
    }
  };
}

function allowedBesideHost(raw: string | undefined, requireAdmissionClient: boolean): boolean {
  if (raw === undefined) return false;
  try {
    const record = JSON.parse(raw) as { runtime?: unknown; writerAdmissionProtocol?: unknown } | null;
    return record?.runtime === 'client' && (!requireAdmissionClient || record.writerAdmissionProtocol === 1);
  } catch { return false; }
}

export interface CoexistenceState {
  state: 'clear' | 'desktop-running';
  desktops: number[];
}

export interface CoexistenceTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface CoexistenceMonitor {
  start(): void;
  scanNow(): Promise<void>;
  state(): CoexistenceState;
  stop(): void;
}

export interface CoexistenceMonitorOptions {
  scan(): Promise<number[]>;
  registryDir: string;
  onScan(state: CoexistenceState): void | Promise<void>;
  log: { warn(message: string, fields?: Record<string, unknown>): void };
  intervalMs?: number;
  debounceMs?: number;
  timers?: CoexistenceTimers;
  watch?(dir: string, listener: () => void, failed: () => void): { close(): void };
}

export const COEXISTENCE_RESCAN_MS = 10_000;
const WATCH_DEBOUNCE_MS = 250;

export function createCoexistenceMonitor(options: CoexistenceMonitorOptions): CoexistenceMonitor {
  const timers: CoexistenceTimers = options.timers ?? {
    setInterval: (fn, ms) => { const handle = setInterval(fn, ms); handle.unref?.(); return handle; },
    clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const watch = options.watch ?? ((dir, listener, failed) => fs.watch(dir, { persistent: false }, () => listener()).on('error', failed));
  let state: CoexistenceState = { state: 'clear', desktops: [] };
  let cleanScans = 2;
  let running: Promise<void> | null = null;
  let again = false;
  let interval: unknown = null;
  let debounce: unknown = null;
  let watcher: { close(): void } | null = null;
  let stopped = false;

  function ensureWatcher() {
    if (watcher || stopped) return;
    try {
      watcher = watch(options.registryDir, () => {
        if (debounce !== null) timers.clearTimeout(debounce);
        debounce = timers.setTimeout(() => { debounce = null; void scanNow(); }, options.debounceMs ?? WATCH_DEBOUNCE_MS);
      }, () => { watcher?.close(); watcher = null; });
    } catch { watcher = null; }
  }

  async function runScan() {
    let desktops: number[] | null;
    try { desktops = [...new Set(await options.scan())].sort((a, b) => a - b); }
    catch (error) {
      options.log.warn('profile coexistence scan failed; treating the profile as in use', {
        error: error instanceof Error ? error.message : String(error),
      });
      desktops = null;
    }
    if (desktops === null || desktops.length) {
      cleanScans = 0;
      state = { state: 'desktop-running', desktops: desktops ?? [] };
    } else {
      cleanScans += 1;
      if (cleanScans >= 2) state = { state: 'clear', desktops: [] };
    }
    ensureWatcher();
    if (!stopped) await options.onScan(state);
  }

  function scanNow(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (running) { again = true; return running; }
    running = (async () => {
      do { again = false; await runScan(); } while (again && !stopped);
    })().finally(() => { running = null; });
    return running;
  }

  return {
    start() {
      if (interval !== null || stopped) return;
      interval = timers.setInterval(() => { void scanNow(); }, options.intervalMs ?? COEXISTENCE_RESCAN_MS);
      ensureWatcher();
    },
    scanNow,
    state: (): CoexistenceState => state,
    stop() {
      stopped = true;
      if (interval !== null) timers.clearInterval(interval);
      if (debounce !== null) timers.clearTimeout(debounce);
      interval = null; debounce = null;
      watcher?.close(); watcher = null;
    },
  };
}

interface ProfilePluginRuntime {
  pauseForDesktop(message: ProfileHold): void;
  pluginPauseFailure(): unknown;
  resumeAfterDesktop(): Promise<boolean>;
}

interface HostProfileCoexistenceOptions extends Omit<CoexistenceMonitorOptions, 'onScan'> {
  message: string;
  isCurrent(): boolean;
  input: {
    isHeldForDesktop(): boolean;
    holdForDesktop(message: string): void;
    releaseDesktopHold(): Promise<boolean>;
  };
  reconcileWorktreesAfterRelease?(): Promise<void> | undefined;
  holdHandoff?(transition: () => void): Promise<void>;
  getPlugins(): ProfilePluginRuntime | null;
  refreshPlugins(): Promise<void> | undefined;
  setState(state: { state: CoexistenceState['state'] | 'waiting-for-turns'; desktops: number[] }): void;
  onInputReleased(): void;
}

export function createHostProfileHoldInput(ports: {
  queue: { isHeldForDesktop(): boolean; releaseDesktopHold(): Promise<boolean> };
  hold(message: string): void;
  holds: { notify(): void; mayRelease?(): Promise<boolean> };
  afterHold(): void;
  mayRelease(): Promise<boolean>;
}): HostProfileCoexistenceOptions['input'] {
  return {
    isHeldForDesktop: () => ports.queue.isHeldForDesktop(),
    holdForDesktop: message => {
      ports.hold(message);
      ports.holds.notify();
      ports.afterHold();
    },
    async releaseDesktopHold() {
      if (ports.holds.mayRelease && !await ports.holds.mayRelease()) return false;
      if (!await ports.mayRelease()) return false;
      return ports.queue.releaseDesktopHold();
    },
  };
}

export function createHostProfileCoexistenceMonitor(options: HostProfileCoexistenceOptions): CoexistenceMonitor {
  const { input, log, isCurrent, getPlugins, setState } = options;
  let releasingInput = false;
  async function releaseDesktopHold() {
    const released = await input.releaseDesktopHold();
    if (!released) return false;
    try {
      await options.reconcileWorktreesAfterRelease?.();
    } catch (error) {
      log.warn('worktree provisioning reconcile after profile release failed', {
        error: error instanceof Error ? error.name : 'UnknownError',
      });
    }
    return released;
  }

  function resumePlugins() {
    const plugins = getPlugins();
    if (!plugins?.pluginPauseFailure()) return;
    void plugins.resumeAfterDesktop().then(resumed => {
      if (resumed && isCurrent() && getPlugins() === plugins && !plugins.pluginPauseFailure()) return options.refreshPlugins();
    }).catch((error: unknown) => log.warn('resuming plugins after profile hold failed', {
      error: error instanceof Error ? error.message : String(error),
    }));
  }
  const monitor = createCoexistenceMonitor({
    ...options,
    onScan: async state => {
      if (!isCurrent()) return;
      if (state.state === 'desktop-running') {
        if (!input.isHeldForDesktop()) log.warn('a desktop opened this profile; new sends are held', { pids: state.desktops });
        const hold = () => {
          if (!isCurrent()) return;
          input.holdForDesktop(options.message);
          getPlugins()?.pauseForDesktop(options.message);
        };
        hold();
        if (options.holdHandoff) await options.holdHandoff(() => {});
        if (isCurrent()) setState({ ...state });
        return;
      }
      if (!input.isHeldForDesktop()) {
        setState({ ...state });
        resumePlugins();
        return;
      }
      setState({ state: 'waiting-for-turns', desktops: [] });
      if (releasingInput) return;
      releasingInput = true;
      void releaseDesktopHold().then(released => {
        if (!released || !isCurrent() || monitor.state().state !== 'clear' || input.isHeldForDesktop()) return;
        setState({ state: 'clear', desktops: [] });
        resumePlugins();
        options.onInputReleased();
      }, (error: unknown) => {
        if (isCurrent() && monitor.state().state === 'clear' && input.isHeldForDesktop()) getPlugins()?.pauseForDesktop(releaseFailure());
        log.warn('releasing the profile hold failed', { error: error instanceof Error ? error.message : String(error) });
      }).finally(() => { releasingInput = false; });
    },
  });
  return monitor;
}

