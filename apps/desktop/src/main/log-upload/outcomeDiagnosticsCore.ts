import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { CindyRegion } from '@cindy/maker-shared/brand-identity';
import {
  BACKOFF_STEPS_MS,
  StructuredDiagnosticsReporter,
  encodeOutcomeDiagnosticBatchForSls,
  generateDiagnosticUploadCode,
  sanitizeOutcomeVersion,
  type DiagnosticQueueStorage,
  type DiagnosticUploadPermission,
  type OutcomeDiagnosticCategory,
  type OutcomeDiagnosticEvent,
  type OutcomeDiagnosticStage,
  type OutcomeDiagnosticStatus,
  type SlsUploadTarget,
  type StructuredDiagnosticBatch,
  type StructuredDiagnosticEvent,
  type StructuredDiagnosticSendResult,
} from '@cindy/maker-shared/diagnostic-events';

import { classifyHandoverFailureStage as classifyHandoverStageRaw } from '../hostHandoverSwitchCore.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

export type OutcomeAutoPolicy = 'on' | 'off' | 'unknown';

export const OUTCOME_QUEUE_STORAGE_KEY = 'cindy.outcomeDiagnostics.queue.v1';
export const OUTCOME_SEND_TIMEOUT_MS = 20_000;
export const MAX_OUTCOME_QUEUE_ENTRIES = 20;
export const OUTCOME_BACKOFF_STEPS_MS: readonly number[] = BACKOFF_STEPS_MS;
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
const STAGE_SET = new Set<string>(['download', 'verify', 'replace', 'launch', 'switch', 'rollback']);

const DOWNLOAD_ERROR_MAP: Readonly<Record<string, readonly ['download' | 'verify', UpdateOutcomeCode]>> = Object.freeze({
  CHECKSUM: ['verify', 'UPDATE_VERIFY_CHECKSUM'], SIZE: ['verify', 'UPDATE_VERIFY_SIZE'],
  NETWORK: ['download', 'UPDATE_DL_NETWORK'], HTTP_4XX: ['download', 'UPDATE_DL_HTTP_4XX'],
  HTTP_5XX: ['download', 'UPDATE_DL_HTTP_5XX'], TIMEOUT: ['download', 'UPDATE_DL_TIMEOUT'],
  DISK: ['download', 'UPDATE_DL_DISK'], URL_POLICY: ['download', 'UPDATE_DL_URL_POLICY'],
});

const APPLY_ERROR_MAP: Readonly<Record<string, readonly ['verify' | 'replace', UpdateOutcomeCode]>> = Object.freeze({
  updater_missing: ['replace', 'UPDATE_UPDATER_MISSING'],
  runtime_missing: ['replace', 'UPDATE_RUNTIME_MISSING'],
  windows_vc_runtime_missing: ['replace', 'UPDATE_RUNTIME_MISSING'],
  translocated: ['replace', 'UPDATE_TRANSLOCATED'],
  release_recovery_metadata_unavailable: ['verify', 'UPDATE_VERIFY_METADATA'],
  release_recovery_metadata_invalid: ['verify', 'UPDATE_VERIFY_METADATA'],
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
  try { return activePolicyReader?.() === 'on'; } catch { return false; }
}
export function createPendingReportId(): string {
  return crypto.randomBytes(8).toString('hex');
}
export function setOutcomeDiagnosticsSink(sink: OutcomeDiagnosticsSink | null): void {
  activeOutcomeSink = sink;
}
export function recordUpdateOutcome(outcome: ClassifiedOutcome | null): boolean {
  try { return activeOutcomeSink?.recordOutcome(outcome) ?? false; } catch { return false; }
}
export function stagePendingUpdate(targetVersion: string | undefined): boolean {
  try { return activeOutcomeSink?.stagePendingUpdate(targetVersion) ?? false; } catch { return false; }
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
  const code = classifyHandoverStageRaw(stage);
  return SWITCH_CODE_SET.has(code) ? (code as HostSwitchOutcomeCode) : 'PH_UNKNOWN';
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
  accountScope?: string | null;
}

export function pendingUpdateResultPath(appDataDir: string, region: CindyRegion): string {
  return path.join(appDataDir, `.cindy-pending-update-result-${region}.json`);
}

export function outcomeQueuePath(appDataDir: string, region: CindyRegion): string {
  return path.join(appDataDir, `.cindy-outcome-events-${region}.json`);
}

export function stagePendingUpdateLaunch(
  file: string,
  input: { attemptId: string; fromVersion: string; targetVersion: unknown; arch: string; now: number; accountScope?: string | null },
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
      ...(input.accountScope !== undefined ? { accountScope: input.accountScope } : {}),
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
    const accountScope = typeof parsed.accountScope === 'string' || parsed.accountScope === null ? parsed.accountScope : undefined;
    if (!attemptId || !fromVersion || !targetVersion || !arch) return null;
    return { attemptId, fromVersion, targetVersion, arch, stagedAt, ...(accountScope !== undefined ? { accountScope } : {}) };
  } catch {
    return null;
  }
}

export function resolvePendingUpdateLaunch(
  file: string,
  input: { currentVersion: string; arch: string; now: number; accountScope?: string | null },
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
  if (record.accountScope !== undefined && input.accountScope !== undefined && record.accountScope !== input.accountScope) {
    return null;
  }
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

export interface OutcomeHttpResponse {
  status: number;
  headers: { get(name: string): string | null };
}

export interface OutcomeDiagnosticsReporterDeps {
  storage: DiagnosticQueueStorage;
  region: CindyRegion;
  platform: string;
  arch: string;
  resolveTarget(): Omit<SlsUploadTarget, 'region'> | null;
  evaluatePolicy(): OutcomeAutoPolicy;
  getAuthScope(): string | null | undefined;
  onPolicyDenied?(): void;
  getDeviceId(): string | null;
  getOnline(): boolean;
  getAppVersion(): string;
  fetch(url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }): Promise<OutcomeHttpResponse>;
  randomBytes(size: number): Uint8Array;
  now(): number;
  scheduleTimer(callback: () => void, delayMs: number): () => void;
}

function toOutcomeEvent(event: StructuredDiagnosticEvent, defaultArch: string): OutcomeDiagnosticEvent | null {
  if (event.category !== 'update-result' && event.category !== 'host-switch-result') return null;
  if (!event.code || !isValidOutcomeCode(event.category, event.code)) return null;
  const stage = typeof event.meta?.stage === 'string' && STAGE_SET.has(event.meta.stage)
    ? (event.meta.stage as OutcomeDiagnosticStage)
    : null;
  const status = event.meta?.status === 'ok' || event.meta?.status === 'failed'
    ? event.meta.status
    : null;
  if (!stage || !status) return null;
  const arch = typeof event.meta?.arch === 'string' && event.meta.arch ? event.meta.arch : defaultArch;
  const targetVersion = sanitizeOutcomeVersion(event.meta?.targetVersion);
  return {
    ts: event.ts,
    level: status === 'ok' ? 'info' : 'error',
    category: event.category,
    code: event.code,
    stage,
    status,
    arch,
    ...(targetVersion ? { targetVersion } : {}),
  };
}

export function createOutcomeDiagnosticsReporter(deps: OutcomeDiagnosticsReporterDeps) {
  let recentSent: OutcomeDiagnosticEvent[] = [];
  let previewGeneration = 0;
  const seenAttemptIds = new Set<string>();
  let disposed = false;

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

  const resetPreview = (): void => {
    previewGeneration += 1;
    recentSent = [];
  };

  const handlePolicyOff = (notifyDenied: boolean): void => {
    resetPreview();
    if (notifyDenied) {
      try { deps.onPolicyDenied?.(); } catch { }
    }
    reporter.setEnabled(false);
  };

  const canUpload = (): DiagnosticUploadPermission => {
    const policy = safePolicy();
    if (policy === 'unknown') return 'unknown';
    if (policy === 'off') {
      handlePolicyOff(true);
      return 'denied';
    }
    return 'allowed';
  };

  async function sendBatch(batch: StructuredDiagnosticBatch): Promise<StructuredDiagnosticSendResult> {
    const baseTarget = deps.resolveTarget();
    if (!baseTarget) return { ok: false, error: 'not-configured' };
    const uploadCode = generateDiagnosticUploadCode(deps.randomBytes, deps.region);
    if (!uploadCode) return { ok: false, error: 'upload-code' };
    const outcomeEvents: OutcomeDiagnosticEvent[] = [];
    for (const raw of batch.events) {
      const parsed = toOutcomeEvent(raw, deps.arch);
      if (parsed) outcomeEvents.push(parsed);
    }
    if (outcomeEvents.length === 0) return { ok: false, status: 413 };
    const encoded = encodeOutcomeDiagnosticBatchForSls(outcomeEvents, {
      target: { ...baseTarget, region: deps.region },
      uploadCode,
      region: deps.region,
      platform: deps.platform,
      appVersion: batch.buildVersion || deps.getAppVersion(),
      arch: deps.arch,
      deviceId: deps.getDeviceId(),
    });
    if (!encoded) return { ok: false, status: 413 };
    const generation = previewGeneration;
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
        if (!disposed && generation === previewGeneration && safePolicy() === 'on') {
          recentSent = [...outcomeEvents, ...recentSent].slice(0, MAX_OUTCOME_QUEUE_ENTRIES);
        }
        return { ok: true };
      }
      return { ok: false, status: response.status, retryAfter: response.headers.get('retry-after') };
    } catch {
      return { ok: false, error: 'network' };
    } finally {
      cancelTimeout();
    }
  }

  const reporter = new StructuredDiagnosticsReporter({
    storage: deps.storage,
    storageKey: OUTCOME_QUEUE_STORAGE_KEY,
    sendBatch,
    getAuthScope: () => deps.getAuthScope(),
    getOnline: () => deps.getOnline(),
    getBuildVersion: () => deps.getAppVersion(),
    getRoute: () => undefined,
    getLocale: () => null,
    getPlatformMeta: () => null,
    canUpload,
    now: () => deps.now(),
    randomId: () => createPendingReportId(),
    scheduleTimer: (callback, delayMs) => deps.scheduleTimer(callback, delayMs),
    enabled: safePolicy() !== 'off',
  });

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
      const policy = safePolicy();
      if (policy === 'off') {
        handlePolicyOff(true);
        return false;
      }
      if (policy === 'unknown' || !isValidOutcomeCode(input.category, input.code)) return false;
      const attemptId = input.attemptId || createPendingReportId();
      if (seenAttemptIds.has(attemptId)) return false;
      rememberAttemptId(attemptId);
      const cleanTarget = sanitizeOutcomeVersion(input.targetVersion);
      reporter.setEnabled(true);
      return reporter.record(
        {
          ts: typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : deps.now(),
          level: input.status === 'ok' ? 'info' : 'error',
          category: input.category,
          code: input.code,
          message: input.code,
          meta: {
            stage: input.stage,
            status: input.status,
            arch: deps.arch,
            ...(cleanTarget ? { targetVersion: cleanTarget } : {}),
          },
        },
        { flushImmediately: true },
      );
    } catch {
      return false;
    }
  }

  return {
    start: () => reporter.start(),
    record,
    flush: (options?: { force?: boolean }) => reporter.flush({ force: options?.force ?? true }).then((res) => res.kind === 'uploaded'),
    whenPersisted: () => reporter.whenPersisted(),
    refreshPolicy(): void {
      const policy = safePolicy();
      if (policy === 'off') {
        handlePolicyOff(false);
        return;
      }
      if (policy === 'on') {
        reporter.setEnabled(true);
        reporter.notifyOnline();
      }
    },
    notifyOnline: () => { reporter.notifyOnline(); },
    notifyAuthScopeChanged: () => { reporter.notifyAuthScopeChanged(); },
    clear(): void {
      resetPreview();
      reporter.clearOnSignOut();
    },
    pendingCount: () => reporter.getStatus().pendingCount,
    preview(): { pending: OutcomeDiagnosticEvent[]; sent: OutcomeDiagnosticEvent[] } {
      const pending: OutcomeDiagnosticEvent[] = [];
      for (const entry of reporter.peekQueue()) {
        const parsed = toOutcomeEvent(entry.event, deps.arch);
        if (parsed) pending.push(parsed);
      }
      return { pending, sent: [...recentSent] };
    },
    dispose(): void {
      disposed = true;
      reporter.dispose();
    },
  };
}

export type OutcomeDiagnosticsReporter = ReturnType<typeof createOutcomeDiagnosticsReporter>;
