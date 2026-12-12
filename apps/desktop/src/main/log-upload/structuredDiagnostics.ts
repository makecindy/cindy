import type { CindyRegion } from '@cindy/maker-shared/brand-identity';
import {
  DIAGNOSTIC_EVENTS_SLS_TOPIC,
  DIAGNOSTIC_UPLOAD_CODE_ALPHABET,
  REPEAT_COUNT_META_KEY,
  StructuredDiagnosticsReporter,
  encodeDiagnosticBatchForSls,
  generateDiagnosticUploadCode,
  sanitizeStructuredDiagnosticEvent,
  utf8ByteLength,
  type DiagnosticQueueStorage,
  type DiagnosticUploadPermission,
  type SlsUploadTarget,
  type StructuredDiagnosticBatch,
  type StructuredDiagnosticEvent,
  type StructuredDiagnosticEventInput,
  type StructuredDiagnosticFlushResult,
  type StructuredDiagnosticMetaValue,
  type StructuredDiagnosticSendResult,
} from '@cindy/maker-shared/diagnostic-events';

import {
  RENDERER_STRUCTURED_DIAGNOSTIC_CATEGORIES,
  type CrashSummaryUploadResult,
  type StructuredDiagnosticPreviewEvent,
  type StructuredDiagnosticsPreviewPayload,
  type StructuredDiagnosticsReceipt,
  type StructuredDiagnosticsStatusPayload,
} from '../../shared/logUpload';
import type { GateVerdict } from './consentGate';

export type AutoDiagnosticsPolicy = 'on' | 'off' | 'unknown';

export const STRUCTURED_DIAGNOSTICS_FILE_NAME = 'structured-events.json';
export const STRUCTURED_DIAGNOSTICS_SEND_TIMEOUT_MS = 20_000;
export const RENDERER_DIAGNOSTIC_WINDOW_MS = 10_000;
export const RENDERER_DIAGNOSTIC_WINDOW_LIMIT = 20;
export const RECENT_SENT_PREVIEW_LIMIT = 20;
export const PREVIEW_EVENT_LIMIT = 60;
export const POLICY_RECHECK_INTERVAL_MS = 30_000;
export const FORCED_CRASH_FLUSH_COOLDOWN_MS = 15_000;
export const SNAPSHOT_COOLDOWN_MS = 60_000;
export const CRASH_SUMMARY_COOLDOWN_MS = 10_000;
export const ONLINE_NUDGE_MIN_INTERVAL_MS = 15_000;
export const CRASH_RECEIPT_MAX_FLUSHES = 3;
const DIAGNOSTIC_ID_LENGTH = 12;

export interface DiagnosticHttpResponse {
  status: number;
  headers: { get(name: string): string | null };
}

export interface StructuredDiagnosticsServiceDeps {
  storage: DiagnosticQueueStorage;
  region: CindyRegion;
  platform: string;
  resolveTarget(): Omit<SlsUploadTarget, 'region'> | null;
  evaluatePolicy(): AutoDiagnosticsPolicy;
  evaluateManualConsent(): Promise<GateVerdict>;
  getAuthScope(): string | null | undefined;
  getUserIdForScope(scope: string): string | null;
  getDeviceId(): string | null;
  getOnline(): boolean;
  getAppVersion(): string;
  getOsVersion(): string;
  getLocale(): string | null;
  getPlatformMeta(): Record<string, unknown>;
  fetch(url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }): Promise<DiagnosticHttpResponse>;
  randomBytes(size: number): Uint8Array;
  now(): number;
  scheduleTimer(callback: () => void, delayMs: number): () => void;
  warn(message: string, ...rest: unknown[]): void;
}

export class DiagnosticsUnavailableError extends Error {
  constructor(readonly reason: 'not-configured' | 'consent-required' | 'offline' | 'busy' | 'invalid' | 'failed') {
    super(reason);
    this.name = 'DiagnosticsUnavailableError';
  }
}

const RENDERER_CATEGORY_SET = new Set<string>(RENDERER_STRUCTURED_DIAGNOSTIC_CATEGORIES);

export function createDiagnosticId(randomBytes: (size: number) => Uint8Array): string {
  const alphabet = DIAGNOSTIC_UPLOAD_CODE_ALPHABET;
  const limit = Math.floor(256 / alphabet.length) * alphabet.length;
  let id = '';
  while (id.length < DIAGNOSTIC_ID_LENGTH) {
    for (const byte of randomBytes(DIAGNOSTIC_ID_LENGTH * 2)) {
      if (byte >= limit) continue;
      id += alphabet[byte % alphabet.length];
      if (id.length === DIAGNOSTIC_ID_LENGTH) break;
    }
  }
  return id;
}

export function sanitizeRendererDiagnosticInput(raw: unknown): StructuredDiagnosticEventInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.category !== 'string' || !RENDERER_CATEGORY_SET.has(record.category)) return null;
  return {
    level: record.level,
    category: record.category,
    code: record.code,
    message: record.message,
    stack: record.stack,
    route: record.route,
    meta: record.meta,
  };
}

export function toPreviewEvent(
  event: StructuredDiagnosticEvent,
  delivery: StructuredDiagnosticPreviewEvent['delivery'],
): StructuredDiagnosticPreviewEvent {
  const meta: Record<string, string | number | boolean | null> = { ...(event.meta ?? {}) };
  const repeat = meta[REPEAT_COUNT_META_KEY];
  delete meta[REPEAT_COUNT_META_KEY];
  return {
    ts: event.ts,
    level: event.level,
    category: event.category,
    code: event.code ?? null,
    message: event.message,
    route: event.route ?? null,
    repeatCount: typeof repeat === 'number' && Number.isFinite(repeat) ? repeat : 1,
    delivery,
    meta,
    stack: event.stack ?? null,
    peerId: event.peerId ?? null,
  };
}

export function receiptFromFlush(result: StructuredDiagnosticFlushResult): StructuredDiagnosticsReceipt {
  switch (result.kind) {
    case 'uploaded':
      return { state: 'sent', batchId: result.batchId };
    case 'disabled':
    case 'denied':
    case 'cancelled':
    case 'empty':
    case 'dropped-poison':
      return { state: 'unavailable' };
    default:
      return { state: 'queued' };
  }
}

export function createStructuredDiagnosticsService(deps: StructuredDiagnosticsServiceDeps) {
  let policy: AutoDiagnosticsPolicy = safePolicy();
  let recentSent: StructuredDiagnosticEvent[] = [];
  let rendererWindowStartedAt = 0;
  let rendererWindowCount = 0;
  let oneShotInFlight = false;
  let disposed = false;
  let lastPolicyCheckAt = 0;
  let lastForcedCrashFlushAt: number | null = null;
  let lastSnapshotAt: number | null = null;
  let lastCrashSummaryAt: number | null = null;
  let lastOnlineNudgeAt: number | null = null;
  let previewGeneration = 0;
  const statusListeners = new Set<(status: StructuredDiagnosticsStatusPayload) => void>();

  function safePolicy(): AutoDiagnosticsPolicy {
    try {
      return deps.evaluatePolicy();
    } catch {
      return 'unknown';
    }
  }

  function targetConfigured(): boolean {
    try {
      return deps.resolveTarget() !== null;
    } catch {
      return false;
    }
  }

  function randomId(): string {
    return createDiagnosticId(deps.randomBytes);
  }

  async function postBatch(batch: StructuredDiagnosticBatch): Promise<{ result: StructuredDiagnosticSendResult; uploadCode: string | null }> {
    const baseTarget = deps.resolveTarget();
    if (!baseTarget) return { result: { ok: false, error: 'not-configured' }, uploadCode: null };
    const uploadCode = generateDiagnosticUploadCode(deps.randomBytes, deps.region);
    if (!uploadCode) return { result: { ok: false, error: 'upload-code' }, uploadCode: null };
    const encoded = encodeDiagnosticBatchForSls(batch, {
      target: { ...baseTarget, region: deps.region },
      uploadCode,
      region: deps.region,
      platform: deps.platform,
      appVersion: deps.getAppVersion(),
      osVersion: deps.getOsVersion(),
      deviceId: deps.getDeviceId(),
      userId: deps.getUserIdForScope(batch.accountScope),
    });
    if (!encoded) return { result: { ok: false, status: 413 }, uploadCode };
    const controller = new AbortController();
    const cancelTimeout = deps.scheduleTimer(() => controller.abort(), STRUCTURED_DIAGNOSTICS_SEND_TIMEOUT_MS);
    try {
      const response = await deps.fetch(encoded.url, {
        method: 'POST',
        headers: encoded.headers,
        body: encoded.body,
        signal: controller.signal,
      });
      if (response.status >= 200 && response.status < 300) return { result: { ok: true }, uploadCode };
      return {
        result: { ok: false, status: response.status, retryAfter: response.headers.get('retry-after') },
        uploadCode,
      };
    } catch {
      return { result: { ok: false, error: 'network' }, uploadCode };
    } finally {
      cancelTimeout();
    }
  }

  function rememberSent(events: readonly StructuredDiagnosticEvent[]): void {
    recentSent = [...recentSent, ...events].slice(-RECENT_SENT_PREVIEW_LIMIT);
  }

  function clearSentPreview(): void {
    previewGeneration += 1;
    recentSent = [];
  }

  function canUpload(): DiagnosticUploadPermission {
    const next = safePolicy();
    if (next === 'unknown') return 'unknown';
    policy = next;
    if (next === 'off') clearSentPreview();
    return next === 'on' ? 'allowed' : 'denied';
  }

  const reporter = new StructuredDiagnosticsReporter({
    storage: deps.storage,
    async sendBatch(batch) {
      const generation = previewGeneration;
      const { result } = await postBatch(batch);
      if (result.ok) {
        if (generation === previewGeneration) rememberSent(batch.events);
      } else if (result.status !== undefined) {
        deps.warn(`structured diagnostics batch rejected status=${result.status}`);
      }
      return result;
    },
    getAuthScope: () => deps.getAuthScope(),
    getOnline: () => deps.getOnline(),
    getBuildVersion: () => deps.getAppVersion(),
    getRoute: () => undefined,
    getLocale: () => deps.getLocale(),
    getPlatformMeta: () => deps.getPlatformMeta(),
    canUpload,
    now: () => deps.now(),
    randomId,
    scheduleTimer: (callback, delayMs) => deps.scheduleTimer(callback, delayMs),
    enabled: policy !== 'off' && targetConfigured(),
  });

  function status(): StructuredDiagnosticsStatusPayload {
    const current = reporter.getStatus();
    return {
      targetConfigured: targetConfigured(),
      enabled: policy === 'on' && current.enabled,
      pendingCount: current.pendingCount,
      uploading: current.uploading,
      lastUploadedAt: current.lastUploadedAt,
      lastBatchId: current.lastBatchId,
      lastError: current.lastError,
    };
  }

  const unsubscribeReporter = reporter.subscribeStatus(() => {
    if (statusListeners.size === 0) return;
    const snapshot = status();
    for (const listener of statusListeners) {
      try {
        listener(snapshot);
      } catch {
        continue;
      }
    }
  });

  function refreshPolicy(): AutoDiagnosticsPolicy {
    const next = safePolicy();
    if (next === 'unknown') {
      policy = 'unknown';
      return policy;
    }
    policy = next;
    const enable = next === 'on' && targetConfigured();
    if (!enable) clearSentPreview();
    reporter.setEnabled(enable);
    return next;
  }

  function recordingAllowed(): boolean {
    if (disposed) return false;
    const now = deps.now();
    if (lastPolicyCheckAt === 0 || now - lastPolicyCheckAt >= POLICY_RECHECK_INTERVAL_MS || now < lastPolicyCheckAt) {
      lastPolicyCheckAt = now;
      refreshPolicy();
    }
    return policy === 'on' && reporter.getStatus().enabled;
  }

  function cooledDown(lastAt: number | null, cooldownMs: number, now: number): boolean {
    return lastAt === null || now < lastAt || now - lastAt >= cooldownMs;
  }

  function takeRendererBudget(): boolean {
    const now = deps.now();
    if (now - rendererWindowStartedAt >= RENDERER_DIAGNOSTIC_WINDOW_MS || now < rendererWindowStartedAt) {
      rendererWindowStartedAt = now;
      rendererWindowCount = 0;
    }
    if (rendererWindowCount >= RENDERER_DIAGNOSTIC_WINDOW_LIMIT) return false;
    rendererWindowCount += 1;
    return true;
  }

  function record(input: StructuredDiagnosticEventInput, options: { flushImmediately?: boolean } = {}): boolean {
    if (!recordingAllowed()) return false;
    return reporter.record(input, options);
  }

  function recordRenderer(raw: unknown): boolean {
    const input = sanitizeRendererDiagnosticInput(raw);
    if (!input || !takeRendererBudget()) return false;
    return record({ ...input, meta: rendererMeta(input.meta, {}) });
  }

  function queuedEntryIds(): Set<string> {
    return new Set(reporter.peekQueue().map((entry) => entry.id));
  }

  async function flushUntilSent(entryId: string): Promise<StructuredDiagnosticsReceipt> {
    for (let attempt = 0; attempt < CRASH_RECEIPT_MAX_FLUSHES; attempt += 1) {
      const result = await reporter.flush({ force: true, reason: 'error' });
      const stillQueued = queuedEntryIds().has(entryId);
      if (result.kind === 'uploaded' || result.kind === 'dropped-poison') {
        if (stillQueued) continue;
        return result.kind === 'uploaded' ? { state: 'sent', batchId: result.batchId } : { state: 'unavailable' };
      }
      return stillQueued ? { state: 'queued' } : { state: 'unavailable' };
    }
    return queuedEntryIds().has(entryId) ? { state: 'queued' } : { state: 'unavailable' };
  }

  async function reportCrash(raw: unknown): Promise<StructuredDiagnosticsReceipt> {
    const input = sanitizeRendererDiagnosticInput(raw);
    if (!input || !takeRendererBudget() || refreshPolicy() !== 'on') return { state: 'unavailable' };
    const accepted = record(
      { ...input, level: 'error', category: 'react-error', meta: rendererMeta(input.meta, { fatal: true }) },
      { flushImmediately: true },
    );
    if (!accepted) return { state: 'unavailable' };
    const entryId = reporter.peekQueue().at(-1)?.id;
    if (!entryId) return { state: 'unavailable' };
    const now = deps.now();
    if (!cooledDown(lastForcedCrashFlushAt, FORCED_CRASH_FLUSH_COOLDOWN_MS, now)) return { state: 'queued' };
    lastForcedCrashFlushAt = now;
    return flushUntilSent(entryId);
  }

  async function sendSnapshot(counters: Record<string, StructuredDiagnosticMetaValue>): Promise<StructuredDiagnosticsReceipt> {
    if (refreshPolicy() !== 'on' || !recordingAllowed()) return { state: 'unavailable' };
    const now = deps.now();
    if (!cooledDown(lastSnapshotAt, SNAPSHOT_COOLDOWN_MS, now)) return { state: 'unavailable' };
    lastSnapshotAt = now;
    if (!reporter.recordManualSnapshot({ ...counters, pendingCount: reporter.getStatus().pendingCount })) {
      return { state: 'unavailable' };
    }
    const entryId = reporter.peekQueue().at(-1)?.id;
    if (!entryId) return { state: 'unavailable' };
    return flushUntilSent(entryId);
  }

  async function sendCrashSummaryOnce(raw: unknown): Promise<CrashSummaryUploadResult> {
    if (oneShotInFlight) throw new DiagnosticsUnavailableError('busy');
    if (!targetConfigured()) throw new DiagnosticsUnavailableError('not-configured');
    const input = sanitizeRendererDiagnosticInput(raw);
    const now = deps.now();
    const event = input
      ? sanitizeStructuredDiagnosticEvent(
        { ...input, ts: now, level: 'error', category: 'react-error', meta: rendererMeta(input.meta, { fatal: true, handled: false }) },
        { fallbackTs: now },
      )
      : null;
    if (!event) throw new DiagnosticsUnavailableError('invalid');
    if (!cooledDown(lastCrashSummaryAt, CRASH_SUMMARY_COOLDOWN_MS, now)) throw new DiagnosticsUnavailableError('busy');
    oneShotInFlight = true;
    try {
      const verdict = await deps.evaluateManualConsent();
      if (verdict.kind === 'denied' && verdict.reason === 'not-configured') {
        throw new DiagnosticsUnavailableError('not-configured');
      }
      if (verdict.kind !== 'allowed') throw new DiagnosticsUnavailableError('consent-required');
      if (!deps.getOnline()) throw new DiagnosticsUnavailableError('offline');
      const scope = deps.getAuthScope();
      const batch: StructuredDiagnosticBatch = {
        batchId: randomId(),
        reason: 'manual',
        buildVersion: deps.getAppVersion() || 'unknown',
        clientSessionId: reporter.getClientSessionId(),
        accountScope: typeof scope === 'string' && scope ? scope : 'anonymous',
        entryIds: [randomId()],
        events: [event],
        byteLength: utf8ByteLength(JSON.stringify([event])),
        context: { locale: deps.getLocale(), platform: null },
      };
      lastCrashSummaryAt = deps.now();
      const { result, uploadCode } = await postBatch(batch);
      if (!result.ok || !uploadCode) throw new DiagnosticsUnavailableError('failed');
      return { uploadCode };
    } finally {
      oneShotInFlight = false;
    }
  }

  function preview(): StructuredDiagnosticsPreviewPayload {
    refreshPolicy();
    const pending = reporter.peekQueue().map((entry) => toPreviewEvent(entry.event, 'pending'));
    const sent = recentSent.map((event) => toPreviewEvent(event, 'sent'));
    const events = [...sent, ...pending]
      .sort((left, right) => right.ts - left.ts)
      .slice(0, PREVIEW_EVENT_LIMIT);
    return { enabled: status().enabled, topic: DIAGNOSTIC_EVENTS_SLS_TOPIC, events };
  }

  return {
    reporter,
    async start(): Promise<void> {
      await reporter.start();
    },
    status,
    refreshPolicy,
    record,
    recordRenderer,
    reportCrash,
    sendSnapshot,
    sendCrashSummaryOnce,
    preview,
    subscribe(listener: (status: StructuredDiagnosticsStatusPayload) => void): () => void {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
    notifyOnline(): boolean {
      const now = deps.now();
      if (!cooledDown(lastOnlineNudgeAt, ONLINE_NUDGE_MIN_INTERVAL_MS, now)) return false;
      lastOnlineNudgeAt = now;
      reporter.notifyOnline();
      return true;
    },
    notifyAuthScopeChanged(): void {
      reporter.notifyAuthScopeChanged();
      reporter.notifyOnline();
    },
    clearOnSignOut(): void {
      clearSentPreview();
      reporter.clearOnSignOut();
    },
    whenPersisted(): Promise<void> {
      return reporter.whenPersisted();
    },
    dispose(): void {
      disposed = true;
      statusListeners.clear();
      unsubscribeReporter();
      reporter.dispose();
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function rendererMeta(
  raw: unknown,
  defaults: Record<string, StructuredDiagnosticMetaValue>,
): Record<string, unknown> {
  const supplied = isPlainObject(raw) ? raw : {};
  const resolved: Record<string, unknown> = { source: 'renderer' };
  for (const [key, value] of Object.entries(defaults)) {
    resolved[key] = typeof supplied[key] === typeof value ? supplied[key] : value;
  }
  for (const [key, value] of Object.entries(supplied)) {
    if (key in resolved) continue;
    resolved[key] = value;
  }
  return resolved;
}

export type StructuredDiagnosticsService = ReturnType<typeof createStructuredDiagnosticsService>;
