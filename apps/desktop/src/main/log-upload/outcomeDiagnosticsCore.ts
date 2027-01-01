import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { CindyRegion } from '@cindy/maker-shared/brand-identity';
import {
  encodeOutcomeDiagnosticBatchForSls,
  generateDiagnosticUploadCode,
  sanitizeOutcomeVersion,
  type OutcomeDiagnosticCategory,
  type OutcomeDiagnosticEvent,
  type OutcomeDiagnosticStage,
  type OutcomeDiagnosticStatus,
  type SlsUploadTarget,
} from '@cindy/maker-shared/diagnostic-events';

import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

export type OutcomeAutoPolicy = 'on' | 'off' | 'unknown';

export const PENDING_UPDATE_RESULT_FILE_NAME = 'pending-update-result.json';
export const OUTCOME_QUEUE_FILE_NAME = 'outcome-events.json';
export const OUTCOME_SEND_TIMEOUT_MS = 20_000;
export const MAX_OUTCOME_QUEUE_ENTRIES = 20;
export const OUTCOME_BACKOFF_STEPS_MS: readonly number[] = Object.freeze([15_000, 60_000, 300_000]);
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
const MAX_SEEN_ATTEMPTS = 64;

export const UPDATE_OUTCOME_CODES = Object.freeze([
  'UPDATE_OK', 'UPDATE_NOT_APPLIED',
  'UPDATE_DL_NETWORK', 'UPDATE_DL_HTTP_4XX', 'UPDATE_DL_HTTP_5XX', 'UPDATE_DL_TIMEOUT',
  'UPDATE_DL_DISK', 'UPDATE_DL_URL_POLICY', 'UPDATE_DL_UNKNOWN',
  'UPDATE_VERIFY_CHECKSUM', 'UPDATE_VERIFY_SIZE', 'UPDATE_VERIFY_METADATA',
  'UPDATE_HANDOFF_FAILED', 'UPDATE_UPDATER_MISSING', 'UPDATE_RUNTIME_MISSING',
  'UPDATE_TRANSLOCATED', 'UPDATE_APPLY_FAILED',
] as const);

export type UpdateOutcomeCode = (typeof UPDATE_OUTCOME_CODES)[number];

export const HOST_SWITCH_OUTCOME_CODES = Object.freeze([
  'SWITCH_OK', 'SWITCH_ROLLBACK_FAILED',
  'PH_WRITER', 'PH_REBOOT', 'PH_UPDATE', 'PH_CLIENT', 'PH_OFFLINE',
  'PH_BUSY', 'PH_PENDING', 'PH_VERIFY', 'PH_DIRECTORY', 'PH_LEDGER',
  'PH_ENDPOINT', 'PH_INSTANCE', 'PH_PROOF', 'PH_KEYCHAIN', 'PH_UNKNOWN',
] as const);

export type HostSwitchOutcomeCode = (typeof HOST_SWITCH_OUTCOME_CODES)[number];

const UPDATE_CODE_SET = new Set<string>(UPDATE_OUTCOME_CODES);
const SWITCH_CODE_SET = new Set<string>(HOST_SWITCH_OUTCOME_CODES);

const DOWNLOAD_ERROR_MAP: Readonly<Record<string, readonly ['download' | 'verify', UpdateOutcomeCode]>> = Object.freeze({
  CHECKSUM: ['verify', 'UPDATE_VERIFY_CHECKSUM'], SIZE: ['verify', 'UPDATE_VERIFY_SIZE'],
  NETWORK: ['download', 'UPDATE_DL_NETWORK'], HTTP_4XX: ['download', 'UPDATE_DL_HTTP_4XX'],
  HTTP_5XX: ['download', 'UPDATE_DL_HTTP_5XX'], TIMEOUT: ['download', 'UPDATE_DL_TIMEOUT'],
  DISK: ['download', 'UPDATE_DL_DISK'], URL_POLICY: ['download', 'UPDATE_DL_URL_POLICY'],
});

const APPLY_ERROR_MAP: Readonly<Record<string, readonly ['verify' | 'replace', UpdateOutcomeCode]>> = Object.freeze({
  updater_missing: ['replace', 'UPDATE_UPDATER_MISSING'],
  runtime_missing: ['replace', 'UPDATE_RUNTIME_MISSING'],
  translocated: ['replace', 'UPDATE_TRANSLOCATED'],
  release_recovery_metadata_unavailable: ['verify', 'UPDATE_VERIFY_METADATA'],
  release_recovery_metadata_invalid: ['verify', 'UPDATE_VERIFY_METADATA'],
});

const PH_STAGE_MAP: Readonly<Record<string, HostSwitchOutcomeCode>> = Object.freeze({
  WRITER: 'PH_WRITER', REBOOT: 'PH_REBOOT', UPDATE: 'PH_UPDATE', CLIENT: 'PH_CLIENT',
  OFFLINE: 'PH_OFFLINE', BUSY: 'PH_BUSY', PENDING: 'PH_PENDING', VERIFY: 'PH_VERIFY',
  DIRECTORY: 'PH_DIRECTORY', LEDGER: 'PH_LEDGER', ENDPOINT: 'PH_ENDPOINT',
  INSTANCE: 'PH_INSTANCE', PROOF: 'PH_PROOF', KEYCHAIN: 'PH_KEYCHAIN',
});

export interface ClassifiedOutcome {
  category: OutcomeDiagnosticCategory;
  stage: OutcomeDiagnosticStage;
  status: OutcomeDiagnosticStatus;
  code: UpdateOutcomeCode | HostSwitchOutcomeCode;
  targetVersion?: string;
  dedupeKey?: string;
}

export interface OutcomeDiagnosticsSink {
  recordOutcome(outcome: ClassifiedOutcome | null): boolean;
  stagePendingUpdate(targetVersion: string | undefined): boolean;
}

let activePolicyReader: (() => OutcomeAutoPolicy) | null = null;
let activeOutcomeSink: OutcomeDiagnosticsSink | null = null;

export function setOutcomeDiagnosticsPolicyReader(reader: (() => OutcomeAutoPolicy) | null): void {
  activePolicyReader = reader;
}

export function isOutcomeDiagnosticsEnabledNow(): boolean {
  try {
    return activePolicyReader?.() === 'on';
  } catch {
    return false;
  }
}

export function createPendingReportId(): string {
  return crypto.randomBytes(8).toString('hex');
}

export function setOutcomeDiagnosticsSink(sink: OutcomeDiagnosticsSink | null): void {
  activeOutcomeSink = sink;
}

export function recordUpdateOutcome(outcome: ClassifiedOutcome | null): boolean {
  try {
    return activeOutcomeSink?.recordOutcome(outcome) ?? false;
  } catch {
    return false;
  }
}

export function stagePendingUpdate(targetVersion: string | undefined): boolean {
  try {
    return activeOutcomeSink?.stagePendingUpdate(targetVersion) ?? false;
  } catch {
    return false;
  }
}

export function classifyUpdateDownloadFailure(
  downloadErrorCode: string | undefined,
  targetVersion: unknown,
): ClassifiedOutcome | null {
  if (downloadErrorCode === 'ABORTED') return null;
  const cleanTarget = sanitizeOutcomeVersion(targetVersion);
  const [stage, code] = (downloadErrorCode && DOWNLOAD_ERROR_MAP[downloadErrorCode])
    || (['download', 'UPDATE_DL_UNKNOWN'] as const);
  return {
    category: 'update-result',
    stage,
    status: 'failed',
    code,
    targetVersion: cleanTarget,
    dedupeKey: `dl:${cleanTarget ?? 'none'}:${code}`,
  };
}

export function classifyUpdateApplyFailure(
  reason: string | undefined,
  targetVersion: unknown,
): ClassifiedOutcome {
  const cleanTarget = sanitizeOutcomeVersion(targetVersion);
  const raw = typeof reason === 'string' ? reason : '';
  const [stage, code] = raw.startsWith('mac_handoff_')
    ? (['replace', 'UPDATE_HANDOFF_FAILED'] as const)
    : (APPLY_ERROR_MAP[raw] ?? (['replace', 'UPDATE_APPLY_FAILED'] as const));
  return { category: 'update-result', stage, status: 'failed', code, targetVersion: cleanTarget };
}

export function classifyHandoverFailureStage(stage: string | undefined): HostSwitchOutcomeCode {
  return typeof stage === 'string' && stage in PH_STAGE_MAP ? PH_STAGE_MAP[stage]! : 'PH_UNKNOWN';
}

export function isValidOutcomeCode(category: OutcomeDiagnosticCategory, code: string): boolean {
  return category === 'update-result' ? UPDATE_CODE_SET.has(code) : SWITCH_CODE_SET.has(code);
}

export interface PendingUpdateLaunchRecord {
  attemptId: string;
  fromVersion: string;
  targetVersion: string;
  arch: string;
  stagedAt: number;
}

export function pendingUpdateResultPath(userDataDir: string): string {
  return path.join(userDataDir, 'diagnostics', PENDING_UPDATE_RESULT_FILE_NAME);
}

export function outcomeQueuePath(userDataDir: string): string {
  return path.join(userDataDir, 'diagnostics', OUTCOME_QUEUE_FILE_NAME);
}

export function stagePendingUpdateLaunch(
  file: string,
  input: { attemptId: string; fromVersion: string; targetVersion: unknown; arch: string; now: number },
  policy: OutcomeAutoPolicy,
): boolean {
  if (policy !== 'on') return false;
  const fromVersion = sanitizeOutcomeVersion(input.fromVersion);
  const targetVersion = sanitizeOutcomeVersion(input.targetVersion);
  if (!fromVersion || !targetVersion || !input.attemptId) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const record: PendingUpdateLaunchRecord = {
      attemptId: input.attemptId,
      fromVersion,
      targetVersion,
      arch: input.arch,
      stagedAt: input.now,
    };
    atomicWriteFileSync(file, `${JSON.stringify(record)}\n`);
    return true;
  } catch {
    return false;
  }
}

export function clearPendingUpdateLaunch(file: string): void {
  try { fs.rmSync(file, { force: true }); } catch { }
}

function readPendingUpdateLaunch(file: string): PendingUpdateLaunchRecord | null {
  try {
    const raw = readAtomicFileSync(file, { repair: false });
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const fromVersion = sanitizeOutcomeVersion(parsed.fromVersion);
    const targetVersion = sanitizeOutcomeVersion(parsed.targetVersion);
    const attemptId = typeof parsed.attemptId === 'string' ? parsed.attemptId.trim() : '';
    const arch = typeof parsed.arch === 'string' ? parsed.arch.trim() : '';
    const stagedAt = typeof parsed.stagedAt === 'number' && Number.isFinite(parsed.stagedAt) ? parsed.stagedAt : 0;
    if (!attemptId || !fromVersion || !targetVersion || !arch) return null;
    return { attemptId, fromVersion, targetVersion, arch, stagedAt };
  } catch {
    return null;
  }
}

export function resolvePendingUpdateLaunch(
  file: string,
  input: { currentVersion: string; arch: string; now: number },
  policy: OutcomeAutoPolicy,
): { attemptId: string; event: OutcomeDiagnosticEvent } | null {
  if (policy === 'off') {
    clearPendingUpdateLaunch(file);
    return null;
  }
  if (policy === 'unknown') return null;
  const record = readPendingUpdateLaunch(file);
  clearPendingUpdateLaunch(file);
  if (!record) return null;
  const succeeded = sanitizeOutcomeVersion(input.currentVersion) === record.targetVersion;
  return {
    attemptId: record.attemptId,
    event: {
      ts: input.now,
      level: succeeded ? 'info' : 'error',
      category: 'update-result',
      code: succeeded ? 'UPDATE_OK' : 'UPDATE_NOT_APPLIED',
      stage: 'launch',
      status: succeeded ? 'ok' : 'failed',
      arch: input.arch || record.arch,
      targetVersion: record.targetVersion,
    },
  };
}

export interface QueuedOutcomeEntry {
  attemptId: string;
  event: OutcomeDiagnosticEvent;
}

export interface OutcomeHttpResponse {
  status: number;
  headers: { get(name: string): string | null };
}

export interface OutcomeDiagnosticsReporterDeps {
  queueFile: string;
  region: CindyRegion;
  platform: string;
  arch: string;
  resolveTarget(): Omit<SlsUploadTarget, 'region'> | null;
  evaluatePolicy(): OutcomeAutoPolicy;
  getDeviceId(): string | null;
  getOnline(): boolean;
  getAppVersion(): string;
  fetch(url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }): Promise<OutcomeHttpResponse>;
  randomBytes(size: number): Uint8Array;
  now(): number;
  scheduleTimer(callback: () => void, delayMs: number): () => void;
}

function parseRetryAfterMs(raw: string | null, nowMs: number): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return Math.min(Number(trimmed) * 1000, MAX_RETRY_AFTER_MS);
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? Math.min(Math.max(0, parsed - nowMs), MAX_RETRY_AFTER_MS) : null;
}

export function createOutcomeDiagnosticsReporter(deps: OutcomeDiagnosticsReporterDeps) {
  let queue: QueuedOutcomeEntry[] = [];
  let recentSent: OutcomeDiagnosticEvent[] = [];
  const seenAttemptIds = new Set<string>();
  let retryAttempt = 0;
  let flushInFlight = false;
  let disposed = false;
  let cancelRetryTimer: (() => void) | null = null;
  let hydrated = false;

  const safePolicy = (): OutcomeAutoPolicy => {
    try { return deps.evaluatePolicy(); } catch { return 'unknown'; }
  };

  const rememberAttemptId = (attemptId: string): void => {
    seenAttemptIds.add(attemptId);
    if (seenAttemptIds.size > MAX_SEEN_ATTEMPTS) {
      const oldest = seenAttemptIds.values().next().value;
      if (oldest !== undefined) seenAttemptIds.delete(oldest);
    }
  };

  const persistQueue = (): void => {
    try {
      if (queue.length === 0) {
        fs.rmSync(deps.queueFile, { force: true });
        return;
      }
      fs.mkdirSync(path.dirname(deps.queueFile), { recursive: true });
      atomicWriteFileSync(deps.queueFile, `${JSON.stringify(queue)}\n`);
    } catch { }
  };

  const hydrate = (): void => {
    if (hydrated) return;
    const policy = safePolicy();
    if (policy === 'off') {
      hydrated = true;
      try { fs.rmSync(deps.queueFile, { force: true }); } catch { }
      return;
    }
    if (policy === 'unknown') return;
    hydrated = true;
    try {
      const raw = readAtomicFileSync(deps.queueFile, { repair: false });
      const parsed = raw !== null ? (JSON.parse(raw) as unknown) : null;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        const entry = item && typeof item === 'object' ? (item as Partial<QueuedOutcomeEntry>) : null;
        if (!entry || typeof entry.attemptId !== 'string' || !entry.attemptId || !entry.event) continue;
        if (!isValidOutcomeCode(entry.event.category, entry.event.code) || seenAttemptIds.has(entry.attemptId)) continue;
        rememberAttemptId(entry.attemptId);
        queue.push({ attemptId: entry.attemptId, event: entry.event });
      }
      if (queue.length > MAX_OUTCOME_QUEUE_ENTRIES) {
        queue = queue.slice(-MAX_OUTCOME_QUEUE_ENTRIES);
        persistQueue();
      }
    } catch { }
  };

  const clearTimer = (): void => {
    cancelRetryTimer?.();
    cancelRetryTimer = null;
  };

  const clearAll = (): void => {
    clearTimer();
    queue = [];
    recentSent = [];
    retryAttempt = 0;
    try { fs.rmSync(deps.queueFile, { force: true }); } catch { }
  };

  const scheduleFlush = (delayMs: number): void => {
    if (disposed || queue.length === 0) return;
    clearTimer();
    cancelRetryTimer = deps.scheduleTimer(() => {
      cancelRetryTimer = null;
      void flush();
    }, delayMs);
  };

  async function flush(): Promise<boolean> {
    if (disposed || flushInFlight) return false;
    hydrate();
    const policy = safePolicy();
    if (policy === 'off') {
      clearAll();
      return false;
    }
    if (policy === 'unknown' || queue.length === 0 || !deps.getOnline()) return false;
    const baseTarget = deps.resolveTarget();
    const uploadCode = baseTarget ? generateDiagnosticUploadCode(deps.randomBytes, deps.region) : null;
    if (!baseTarget || !uploadCode) return false;

    const batchEntries = queue.slice(0, MAX_OUTCOME_QUEUE_ENTRIES);
    const encoded = encodeOutcomeDiagnosticBatchForSls(batchEntries.map((e) => e.event), {
      target: { ...baseTarget, region: deps.region },
      uploadCode,
      region: deps.region,
      platform: deps.platform,
      appVersion: deps.getAppVersion(),
      arch: deps.arch,
      deviceId: deps.getDeviceId(),
    });
    if (!encoded) {
      const dropped = new Set(batchEntries.map((e) => e.attemptId));
      queue = queue.filter((e) => !dropped.has(e.attemptId));
      persistQueue();
      return false;
    }

    flushInFlight = true;
    const controller = new AbortController();
    const cancelTimeout = deps.scheduleTimer(() => controller.abort(), OUTCOME_SEND_TIMEOUT_MS);
    try {
      const response = await deps.fetch(encoded.url, {
        method: 'POST',
        headers: encoded.headers,
        body: encoded.body,
        signal: controller.signal,
      });
      if (response.status >= 200 && response.status < 300) {
        const sentIds = new Set(batchEntries.map((e) => e.attemptId));
        queue = queue.filter((e) => !sentIds.has(e.attemptId));
        if (!disposed && safePolicy() === 'on') {
          recentSent = [...batchEntries.map((e) => e.event), ...recentSent].slice(0, MAX_OUTCOME_QUEUE_ENTRIES);
        }
        retryAttempt = 0;
        persistQueue();
        return true;
      }
      if (response.status === 413) {
        const dropped = new Set(batchEntries.map((e) => e.attemptId));
        queue = queue.filter((e) => !dropped.has(e.attemptId));
        persistQueue();
        return false;
      }
      const retryAfter = response.status === 429 ? parseRetryAfterMs(response.headers.get('retry-after'), deps.now()) : null;
      const delay = retryAfter ?? OUTCOME_BACKOFF_STEPS_MS[Math.min(retryAttempt, OUTCOME_BACKOFF_STEPS_MS.length - 1)]!;
      retryAttempt += 1;
      scheduleFlush(delay);
      return false;
    } catch {
      const delay = OUTCOME_BACKOFF_STEPS_MS[Math.min(retryAttempt, OUTCOME_BACKOFF_STEPS_MS.length - 1)]!;
      retryAttempt += 1;
      scheduleFlush(delay);
      return false;
    } finally {
      cancelTimeout();
      flushInFlight = false;
    }
  }

  function record(input: {
    category: OutcomeDiagnosticCategory;
    stage: OutcomeDiagnosticStage;
    status: OutcomeDiagnosticStatus;
    code: string;
    targetVersion?: string;
    attemptId?: string;
    ts?: number;
  }): boolean {
    if (disposed) return false;
    try {
      hydrate();
      const policy = safePolicy();
      if (policy === 'off') {
        clearAll();
        return false;
      }
      if (policy === 'unknown' || !isValidOutcomeCode(input.category, input.code)) return false;
      const attemptId = input.attemptId || createPendingReportId();
      if (seenAttemptIds.has(attemptId)) return false;
      rememberAttemptId(attemptId);
      const cleanTarget = sanitizeOutcomeVersion(input.targetVersion);
      queue.push({
        attemptId,
        event: {
          ts: typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : deps.now(),
          level: input.status === 'ok' ? 'info' : 'error',
          category: input.category,
          code: input.code,
          stage: input.stage,
          status: input.status,
          arch: deps.arch,
          ...(cleanTarget ? { targetVersion: cleanTarget } : {}),
        },
      });
      if (queue.length > MAX_OUTCOME_QUEUE_ENTRIES) queue = queue.slice(-MAX_OUTCOME_QUEUE_ENTRIES);
      persistQueue();
      scheduleFlush(0);
      return true;
    } catch {
      return false;
    }
  }

  const nudgeIfReady = (): void => {
    if (disposed) return;
    hydrate();
    if (safePolicy() === 'on' && queue.length > 0) scheduleFlush(0);
  };

  return {
    start: nudgeIfReady,
    record,
    flush,
    refreshPolicy(): void {
      const policy = safePolicy();
      if (policy === 'off') clearAll();
      else if (policy === 'on') nudgeIfReady();
    },
    notifyOnline: nudgeIfReady,
    clear: clearAll,
    pendingCount: () => queue.length,
    preview: () => ({ pending: queue.map((e) => e.event), sent: [...recentSent] }),
    dispose(): void {
      disposed = true;
      clearTimer();
    },
  };
}

export type OutcomeDiagnosticsReporter = ReturnType<typeof createOutcomeDiagnosticsReporter>;
