/**
 * Automatic background updater for `git-multibox` (Electron-free, shared by Desktop & Node Host).
 *
 * Design principles:
 * - Only upgrades an already-installed `git-multibox` binary; never installs Multibox uninvited.
 * - Delegates version comparison, SHA-256 verification, cross-process locking (`.multibox-update.lock`),
 *   and atomic binary replacement to `git multibox update` itself (supported since v0.1.12+).
 * - Runs at low OS priority, delayed after startup (45s), at most once every 6 hours, and only
 *   when no heavy Multibox clone is currently active in this process.
 * - Exponential backoff on failures (1h -> 2h -> 4h -> 8h -> 16h -> 24h) with quiet `info` logging
 *   so offline or rate-limited environments never produce alert noise.
 * - Opt-out via `CINDY_MULTIBOX_AUTO_UPDATE=0|false` or `MULTIBOX_NO_AUTO_UPDATE=1`.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createLogger } from '../logger';
import { gitExec, type GitExecOpts, type GitExecResult } from './gitExec';
import { runWithLowPriorityGit } from './gitPriority';
import {
  invalidateMultiboxProbeCache,
  parseMultiboxVersionOutput,
  probeMultiboxVersion,
} from './multibox';
import { hasActiveMultiboxHeavyOp } from './worktreeConcurrency';

const log = createLogger('WorktreeMultiboxAutoUpdate');

const STATE_FILE_NAME = 'multibox-auto-update.json';
export const DEFAULT_MULTIBOX_UPDATE_STARTUP_DELAY_MS = 45_000;
export const DEFAULT_MULTIBOX_UPDATE_INTERVAL_MS = 6 * 60 * 60_000;
const UPDATE_COMMAND_TIMEOUT_MS = 120_000;
const BASE_FAILURE_BACKOFF_MS = 60 * 60_000;
const MAX_FAILURE_BACKOFF_MS = 24 * 60 * 60_000;

export interface MultiboxAutoUpdateState {
  lastCheckedAt: number;
  lastUpdatedAt?: number;
  lastVersion?: string;
  consecutiveFailures: number;
  backoffUntil?: number;
  lastError?: string;
}

export type MultiboxAutoUpdateOutcome =
  | { status: 'disabled' }
  | { status: 'skipped-cooldown' }
  | { status: 'skipped-busy' }
  | { status: 'not-installed' }
  | { status: 'up-to-date'; version: string | null }
  | { status: 'updated'; fromVersion: string | null; toVersion: string | null }
  | { status: 'failed'; error: string; backoffUntil: number };

export interface RunMultiboxAutoUpdateOptions {
  /** Directory where `multibox-auto-update.json` is persisted. Omit to skip persistence. */
  stateDir?: string | null;
  /** Minimum interval between checks (ms). Default: 6h. */
  checkIntervalMs?: number;
  /** Ignore cooldown (still respects busy & disabled unless allowInTest is set). */
  force?: boolean;
  /** Allow running inside Vitest / NODE_ENV=test (for unit tests). */
  allowInTest?: boolean;
  /** Injectable dependencies for deterministic unit tests. */
  now?: () => number;
  isBusy?: () => boolean;
  probeVersion?: () => Promise<{ available: boolean; version: string | null }>;
  execGit?: (args: readonly string[], cwd?: string, opts?: GitExecOpts) => Promise<GitExecResult>;
  env?: NodeJS.ProcessEnv;
}

export interface StartMultiboxAutoUpdateOptions {
  getStateDir: () => string | null;
  isReady?: () => boolean;
  startupDelayMs?: number;
  checkIntervalMs?: number;
  /** Optional overrides passed to each scheduled check (mainly for deterministic tests). */
  checkOptions?: Omit<RunMultiboxAutoUpdateOptions, 'stateDir' | 'checkIntervalMs'>;
  /** Optional observer invoked after each scheduled pass settles (mainly for deterministic tests). */
  onPassComplete?: (info: { outcome?: MultiboxAutoUpdateOutcome; nextDelayMs: number | null }) => void;
}

export function getMultiboxAutoUpdateStatePath(stateDir: string): string {
  return path.join(stateDir, STATE_FILE_NAME);
}

function isAutoUpdateDisabled(env: NodeJS.ProcessEnv, allowInTest: boolean): boolean {
  const cindyFlag = env.CINDY_MULTIBOX_AUTO_UPDATE?.trim().toLowerCase();
  if (cindyFlag === '0' || cindyFlag === 'false' || cindyFlag === 'off') return true;
  const mbFlag = env.MULTIBOX_NO_AUTO_UPDATE?.trim().toLowerCase();
  if (mbFlag === '1' || mbFlag === 'true') return true;
  if (!allowInTest && (env.VITEST === 'true' || env.NODE_ENV === 'test')) return true;
  return false;
}

async function readState(stateDir: string | null | undefined): Promise<MultiboxAutoUpdateState | null> {
  if (!stateDir) return null;
  try {
    const raw = JSON.parse(
      await fs.readFile(getMultiboxAutoUpdateStatePath(stateDir), 'utf8'),
    ) as Partial<MultiboxAutoUpdateState>;
    if (!raw || typeof raw !== 'object' || typeof raw.lastCheckedAt !== 'number') return null;
    return {
      lastCheckedAt: raw.lastCheckedAt,
      ...(typeof raw.lastUpdatedAt === 'number' ? { lastUpdatedAt: raw.lastUpdatedAt } : {}),
      ...(typeof raw.lastVersion === 'string' ? { lastVersion: raw.lastVersion } : {}),
      consecutiveFailures:
        typeof raw.consecutiveFailures === 'number' && Number.isInteger(raw.consecutiveFailures) && raw.consecutiveFailures >= 0
          ? raw.consecutiveFailures
          : 0,
      ...(typeof raw.backoffUntil === 'number' ? { backoffUntil: raw.backoffUntil } : {}),
      ...(typeof raw.lastError === 'string' ? { lastError: raw.lastError } : {}),
    };
  } catch {
    return null;
  }
}

async function writeState(
  stateDir: string | null | undefined,
  state: MultiboxAutoUpdateState,
): Promise<void> {
  if (!stateDir) return;
  const target = getMultiboxAutoUpdateStatePath(stateDir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    log.info(
      '[multibox:auto-update] failed to persist update state:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

function parseUpdatedVersions(output: string): { updated: boolean; toVersion: string | null } {
  const arrowMatch = /\bupdated\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*(?:->|→)\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i.exec(output);
  if (arrowMatch) {
    return { updated: true, toVersion: arrowMatch[2] };
  }
  const trimmed = output.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { updated?: unknown; latest?: unknown; current?: unknown };
      if (parsed.updated === true) {
        const latest = typeof parsed.latest === 'string' ? parsed.latest.replace(/^v/i, '') : null;
        return { updated: true, toVersion: latest };
      }
      if (parsed.updated === false) {
        const current = typeof parsed.current === 'string' ? parsed.current.replace(/^v/i, '') : null;
        return { updated: false, toVersion: current };
      }
    } catch {
      // ignore non-JSON output
    }
  }
  return { updated: false, toVersion: parseMultiboxVersionOutput(output) };
}

function computeFailureBackoffMs(failures: number): number {
  const exponent = Math.max(0, Math.min(failures - 1, 6));
  return Math.min(MAX_FAILURE_BACKOFF_MS, BASE_FAILURE_BACKOFF_MS * 2 ** exponent);
}

let inFlightCheck: Promise<MultiboxAutoUpdateOutcome> | null = null;

/**
 * Execute one single-flight auto-update pass for `git-multibox`.
 */
export function runMultiboxAutoUpdateCheck(
  options: RunMultiboxAutoUpdateOptions = {},
): Promise<MultiboxAutoUpdateOutcome> {
  if (inFlightCheck) return inFlightCheck;
  const run = runMultiboxAutoUpdateCheckInner(options).finally(() => {
    if (inFlightCheck === run) inFlightCheck = null;
  });
  inFlightCheck = run;
  return run;
}

async function runMultiboxAutoUpdateCheckInner(
  options: RunMultiboxAutoUpdateOptions,
): Promise<MultiboxAutoUpdateOutcome> {
  const env = options.env ?? process.env;
  if (isAutoUpdateDisabled(env, Boolean(options.allowInTest))) {
    return { status: 'disabled' };
  }

  const now = options.now ?? (() => Date.now());
  const currentTime = now();
  const checkIntervalMs = options.checkIntervalMs ?? DEFAULT_MULTIBOX_UPDATE_INTERVAL_MS;
  const prevState = await readState(options.stateDir);

  if (!options.force && prevState) {
    if (prevState.backoffUntil && currentTime < prevState.backoffUntil) {
      return { status: 'skipped-cooldown' };
    }
    if (currentTime - prevState.lastCheckedAt < checkIntervalMs) {
      return { status: 'skipped-cooldown' };
    }
  }

  const isBusy = options.isBusy ?? hasActiveMultiboxHeavyOp;
  if (isBusy()) {
    return { status: 'skipped-busy' };
  }

  const probe = options.probeVersion
    ? await options.probeVersion()
    : await probeMultiboxVersion(os.homedir(), { forceRefresh: true });
  if (!probe.available) {
    await writeState(options.stateDir, {
      ...(prevState ?? {}),
      lastCheckedAt: currentTime,
      consecutiveFailures: 0,
    });
    return { status: 'not-installed' };
  }

  const execGit = options.execGit ?? gitExec;
  try {
    const result = await runWithLowPriorityGit(() =>
      execGit(['multibox', 'update'], os.homedir(), {
        timeoutMs: UPDATE_COMMAND_TIMEOUT_MS,
        repairSafeDirectory: false,
        extraEnv: {
          LC_ALL: 'C',
          GIT_TERMINAL_PROMPT: '0',
        },
      }),
    );
    const combined = `${result.stdout}\n${result.stderr}`.trim();
    const parsed = parseUpdatedVersions(combined);
    let toVersion = parsed.toVersion ?? probe.version;
    let upgraded = parsed.updated;

    if (upgraded || (toVersion && probe.version && toVersion !== probe.version)) {
      upgraded = true;
      invalidateMultiboxProbeCache();
      if (!options.probeVersion) {
        const refreshed = await probeMultiboxVersion(os.homedir(), { forceRefresh: true });
        if (refreshed.version) toVersion = refreshed.version;
      }
    }

    const nextState: MultiboxAutoUpdateState = {
      lastCheckedAt: currentTime,
      ...(upgraded ? { lastUpdatedAt: currentTime } : prevState?.lastUpdatedAt ? { lastUpdatedAt: prevState.lastUpdatedAt } : {}),
      ...(toVersion ? { lastVersion: toVersion } : {}),
      consecutiveFailures: 0,
    };
    await writeState(options.stateDir, nextState);

    if (upgraded) {
      log.info('[multibox:auto-update] upgraded git-multibox', {
        fromVersion: probe.version,
        toVersion,
      });
      return { status: 'updated', fromVersion: probe.version, toVersion };
    }

    log.info('[multibox:auto-update] git-multibox is up to date', { version: toVersion });
    return { status: 'up-to-date', version: toVersion };
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    const consecutiveFailures = (prevState?.consecutiveFailures ?? 0) + 1;
    const backoffUntil = currentTime + computeFailureBackoffMs(consecutiveFailures);
    await writeState(options.stateDir, {
      ...(prevState ?? {}),
      lastCheckedAt: currentTime,
      ...(probe.version ? { lastVersion: probe.version } : {}),
      consecutiveFailures,
      backoffUntil,
      lastError: message,
    });
    log.info('[multibox:auto-update] update check postponed', {
      consecutiveFailures,
      backoffMinutes: Math.round((backoffUntil - currentTime) / 60_000),
      reason: message,
    });
    return { status: 'failed', error: message, backoffUntil };
  }
}

// ── Background scheduler (shared lifecycle for Desktop & Node Host) ────────

const MIN_SCHEDULED_INTERVAL_MS = 60_000;
const MIN_COOLDOWN_RESUME_DELAY_MS = 1_000;

interface SchedulerHandle {
  options: StartMultiboxAutoUpdateOptions;
  timer: ReturnType<typeof setTimeout> | null;
}

let activeScheduler: SchedulerHandle | null = null;

function scheduleNext(handle: SchedulerHandle, delayMs: number): void {
  if (activeScheduler !== handle) return;
  if (handle.timer !== null) clearTimeout(handle.timer);
  handle.timer = setTimeout(() => {
    handle.timer = null;
    void runScheduledPass(handle);
  }, Math.max(0, delayMs));
  handle.timer.unref?.();
}

async function computeNextDelayMs(
  handle: SchedulerHandle,
  stateDir: string | null,
  intervalMs: number,
  outcome?: MultiboxAutoUpdateOutcome,
): Promise<number> {
  const now = handle.options.checkOptions?.now?.() ?? Date.now();
  if (outcome?.status === 'failed') {
    return Math.max(MIN_SCHEDULED_INTERVAL_MS, outcome.backoffUntil - now);
  }
  if (outcome?.status === 'skipped-cooldown') {
    const state = await readState(stateDir);
    if (state) {
      const dueAt = Math.max(state.lastCheckedAt + intervalMs, state.backoffUntil ?? 0);
      if (dueAt > now) {
        return Math.max(MIN_COOLDOWN_RESUME_DELAY_MS, dueAt - now);
      }
    }
  }
  return Math.max(MIN_SCHEDULED_INTERVAL_MS, intervalMs);
}

async function runScheduledPass(handle: SchedulerHandle): Promise<void> {
  if (activeScheduler !== handle) return;
  const intervalMs = handle.options.checkIntervalMs ?? DEFAULT_MULTIBOX_UPDATE_INTERVAL_MS;
  const stateDir = handle.options.getStateDir();
  if (handle.options.isReady && !handle.options.isReady()) {
    const nextDelay = Math.max(MIN_SCHEDULED_INTERVAL_MS, intervalMs);
    scheduleNext(handle, nextDelay);
    handle.options.onPassComplete?.({ nextDelayMs: nextDelay });
    return;
  }
  let outcome: MultiboxAutoUpdateOutcome | undefined;
  try {
    outcome = await runMultiboxAutoUpdateCheck({
      ...(handle.options.checkOptions ?? {}),
      stateDir,
      checkIntervalMs: intervalMs,
    });
  } catch (err) {
    log.info(
      '[multibox:auto-update] scheduled check failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
  if (activeScheduler !== handle) return;
  if (outcome?.status === 'disabled') {
    handle.options.onPassComplete?.({ outcome, nextDelayMs: null });
    return;
  }
  const nextDelay = await computeNextDelayMs(handle, stateDir, intervalMs, outcome);
  if (activeScheduler !== handle) return;
  scheduleNext(handle, nextDelay);
  handle.options.onPassComplete?.({ outcome, nextDelayMs: nextDelay });
}

/**
 * Start periodic background auto-update checks for `git-multibox`.
 * Idempotent: calling again updates the readiness/stateDir callbacks without duplicating timers.
 */
export function startMultiboxAutoUpdate(options: StartMultiboxAutoUpdateOptions): void {
  if (activeScheduler) {
    activeScheduler.options = options;
    return;
  }
  const startupDelayMs = options.startupDelayMs ?? DEFAULT_MULTIBOX_UPDATE_STARTUP_DELAY_MS;
  const handle: SchedulerHandle = {
    options,
    timer: null,
  };
  activeScheduler = handle;
  scheduleNext(handle, Math.max(0, startupDelayMs));
}

/** Stop background Multibox auto-update timers (call on app quit / host shutdown). */
export function stopMultiboxAutoUpdate(): void {
  if (!activeScheduler) return;
  if (activeScheduler.timer !== null) clearTimeout(activeScheduler.timer);
  activeScheduler = null;
}

/**
 * Non-blocking opportunistic trigger (e.g. after a Multibox worktree operation finishes).
 * Respects cooldown, failure backoff, busy guard, and opt-out flags.
 */
export function maybeTriggerMultiboxAutoUpdate(): void {
  if (!activeScheduler) return;
  const handle = activeScheduler;
  if (handle.options.isReady && !handle.options.isReady()) return;
  const intervalMs = handle.options.checkIntervalMs ?? DEFAULT_MULTIBOX_UPDATE_INTERVAL_MS;
  const stateDir = handle.options.getStateDir();
  void runMultiboxAutoUpdateCheck({
    ...(handle.options.checkOptions ?? {}),
    stateDir,
    checkIntervalMs: intervalMs,
  })
    .then(async (outcome) => {
      if (activeScheduler !== handle || outcome.status === 'disabled') return;
      if (outcome.status === 'updated' || outcome.status === 'up-to-date' || outcome.status === 'not-installed' || outcome.status === 'failed') {
        const nextDelay = await computeNextDelayMs(handle, stateDir, intervalMs, outcome);
        scheduleNext(handle, nextDelay);
      }
    })
    .catch((err) => {
      log.info(
        '[multibox:auto-update] opportunistic check failed:',
        err instanceof Error ? err.message : String(err),
      );
    });
}
