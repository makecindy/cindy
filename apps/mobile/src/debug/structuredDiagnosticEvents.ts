import {
  bucketMediaSizeBytes,
  classifyMediaUploadErrorCode,
  classifySyncErrorCode,
  classifyTurnErrorCode,
  type StructuredDiagnosticEventInput,
  type StructuredDiagnosticMeta,
} from '@cindy/maker-shared/diagnostic-events';
import type { PeerPlaybackStage } from '@/device-link/peerPlaybackStart';
import type { SubscriptionWaitPhase } from '@/device-link/subscriptionWait';
import type { VoiceCallAudioFailure } from '@/session/mobileVoiceDiagnostics';
import { stallPhases } from './stallWork';
import type { RuntimeHealthSignal } from './jsStallWatchdog';
import type { LaunchJsCrashRecord, NativeCrashReason, NativeCrashRecord } from './nativeCrashDiagnostics';
import type { HeapContext, JsStallContext } from './runtimePressure';
import { classifySyncErrorCode as classifyMobileSyncError, isSyncErrorCode, isTransportRefusalCode } from './syncErrorCode';
import { uploadFailureReason, type UploadFailurePoint } from './uploadFailureEvidence';
import { crashEvidence, safeCrashClass, safeCrashId, safeCrashScene, safeProcessEvidence } from './androidCrashEvidence';
import {
  JS_ERROR_NAMES,
  MAX_JS_ERROR_FRAMES,
  safeJsErrorBundleSource,
  safeJsErrorComponent,
  safeJsErrorReason,
} from './diagnosticEvents';

export type StructuredDiagnosticSink = (input: StructuredDiagnosticEventInput) => boolean | void;

let sink: StructuredDiagnosticSink | null = null;

export function setStructuredDiagnosticSink(next: StructuredDiagnosticSink | null): void {
  if (sink !== next) resetMobileHealthThrottle();
  sink = next;
}

function emit(build: () => StructuredDiagnosticEventInput | null): boolean {
  const current = sink;
  if (!current) return false;
  try {
    const input = build();
    return input !== null && current(input) !== false;
  } catch {
    return false;
  }
}

function boundedCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e12
    ? Math.round(value)
    : undefined;
}

function compactMeta(entries: Record<string, string | number | boolean | null | undefined>): StructuredDiagnosticMeta {
  const meta: StructuredDiagnosticMeta = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) meta[key] = value;
  }
  return meta;
}

export type StructuredJsErrorKind = 'render' | 'uncaught';

function formatJsErrorFrameStack(fields: Readonly<Record<string, unknown>>): string | undefined {
  const frames: string[] = [];
  for (let index = 1; index <= MAX_JS_ERROR_FRAMES; index += 1) {
    const line = boundedCount(fields[`line${index}`]);
    const column = boundedCount(fields[`column${index}`]);
    if (line === undefined || column === undefined) continue;
    frames.push(`#${index} ${line}:${column}`);
  }
  return frames.length > 0 ? frames.join('\n') : undefined;
}

export function buildJsErrorDiagnostic(
  kind: StructuredJsErrorKind,
  fields: Readonly<Record<string, number | string>>,
): StructuredDiagnosticEventInput {
  const name = JS_ERROR_NAMES.find((value) => value === fields.name) ?? 'other';
  const stack = formatJsErrorFrameStack(fields);
  return {
    level: 'error',
    category: kind === 'render' ? 'react-error' : 'runtime-error',
    code: kind === 'render' ? 'JS_RENDER_ERROR' : 'JS_UNCAUGHT_ERROR',
    message: kind === 'render' ? 'render error' : 'uncaught error',
    ...(stack ? { stack } : {}),
    meta: compactMeta({
      errorName: name,
      line: boundedCount(fields.line1),
      column: boundedCount(fields.column1),
      component: safeJsErrorComponent(fields.component),
      reason: safeJsErrorReason(fields.reason),
      source: safeJsErrorBundleSource(fields.source),
      fatal: kind === 'uncaught',
      handled: kind === 'render',
    }),
  };
}

export function recordJsErrorDiagnostic(
  kind: StructuredJsErrorKind,
  fields: Readonly<Record<string, number | string>>,
): void {
  emit(() => buildJsErrorDiagnostic(kind, fields));
}

const NATIVE_CRASH_CODE_BY_REASON: Record<NativeCrashReason, string> = {
  java_crash: 'NATIVE_JAVA_CRASH',
  native_crash: 'NATIVE_PROCESS_CRASH',
  anr: 'NATIVE_ANR',
  low_memory: 'NATIVE_LOW_MEMORY',
  excessive_resource: 'NATIVE_EXCESSIVE_RESOURCE',
  init_failure: 'NATIVE_INIT_FAILURE',
  signaled: 'NATIVE_SIGNALED',
};

function formatNativeCrashStage(
  record: Pick<NativeCrashRecord, 'reason' | 'status'>,
  anr: string | undefined,
  resource: string | undefined,
  processClass: string | undefined,
): string | undefined {
  if (anr) return anr;
  const signal = record.reason === 'signaled'
    ? record.status === 11 ? 'SIGSEGV' : record.status === 9 ? 'SIGKILL' : undefined
    : undefined;
  const processTag = processClass ? `process=${processClass}` : undefined;
  if (signal && processTag) return `${signal}|${processTag}`;
  return signal ?? processTag ?? resource;
}

export function isResolvedNativeTraceEvidence(record: NativeCrashRecord): boolean {
  const { anr } = safeProcessEvidence(record);
  const evidence = crashEvidence(record.reason, record.detailTrace, anr, record.status);
  return evidence.kind !== 'unavailable' &&
    evidence.kind !== 'native_trace_missing';
}

export function buildNativeCrashDiagnostic(
  record: NativeCrashRecord,
  now?: number,
): StructuredDiagnosticEventInput {
  const scene = safeCrashScene(record.scene);
  const { origin, work, anr, summaryMs, resource, processClass } = safeProcessEvidence(record);
  const evidence = crashEvidence(record.reason, record.detailTrace, anr, record.status);
  const enhanced = origin || summaryMs || work || anr;
  return {
    route: null,
    stack: evidence.stack,
    ts: record.timestampMs,
    level: 'error',
    category: 'runtime-error',
    code: NATIVE_CRASH_CODE_BY_REASON[record.reason],
    message: 'android process exit',
    meta: compactMeta({
      reason: record.reason,
      status: boundedCount(record.status),
      foreground: record.foreground,
      code: safeCrashId(record.id),
      kind: evidence.kind,
      action: scene,
      component: enhanced ? `${origin ?? 'unknown'}|summary=${summaryMs ?? 'u'}` : undefined,
      phase: work,
      stage: formatNativeCrashStage(record, anr, resource, processClass),
      errorName: safeCrashClass(record.exceptionClass),
      sizeBucket: record.pssBucket,
      source: record.source,
      fatal: enhanced ? undefined : true,
      handled: scene || enhanced ? undefined : false,
      elapsedMs: !enhanced && now !== undefined ? boundedCount(Math.max(0, now - record.timestampMs)) : undefined,
    }),
  };
}

export function buildNativeCrashTraceBackfillDiagnostic(
  record: NativeCrashRecord,
): StructuredDiagnosticEventInput | null {
  const exitId = safeCrashId(record.id);
  if (!exitId) return null;
  const { origin, work, anr, summaryMs, resource, processClass } = safeProcessEvidence(record);
  const evidence = crashEvidence(record.reason, record.detailTrace, anr, record.status);
  if (
    evidence.kind === 'unavailable' ||
    evidence.kind === 'native_trace_missing'
  ) {
    return null;
  }
  const enhanced = origin || summaryMs || work || anr;
  return {
    route: null,
    stack: evidence.stack,
    ts: record.timestampMs,
    level: 'info',
    category: 'runtime-error',
    code: 'NATIVE_EXIT_TRACE',
    message: 'android process exit trace',
    meta: compactMeta({
      reason: record.reason,
      status: boundedCount(record.status),
      foreground: record.foreground,
      code: exitId,
      kind: evidence.kind,
      stage: formatNativeCrashStage(record, anr, resource, processClass),
      component: enhanced ? `${origin ?? 'unknown'}|summary=${summaryMs ?? 'u'}` : undefined,
    }),
  };
}

export function buildLaunchJsCrashDiagnostic(
  record: LaunchJsCrashRecord,
  now?: number,
): StructuredDiagnosticEventInput {
  const name = JS_ERROR_NAMES.find((value) => value === record.name) ?? 'other';
  const stack = formatJsErrorFrameStack({ ...record });
  const stage = record.stage === 'runtime' ? 'runtime' : 'launch';
  const isLaunch = stage === 'launch';
  return {
    route: null,
    ts: record.timestampMs,
    level: 'error',
    category: record.kind === 'render' ? 'react-error' : 'runtime-error',
    code: record.kind === 'render'
      ? (isLaunch ? 'JS_LAUNCH_RENDER_ERROR' : 'JS_RENDER_ERROR')
      : (isLaunch ? 'JS_LAUNCH_UNCAUGHT_ERROR' : 'JS_UNCAUGHT_ERROR'),
    message: record.kind === 'render'
      ? (isLaunch ? 'launch render error' : 'render error')
      : (isLaunch ? 'launch uncaught error' : 'uncaught error'),
    ...(stack ? { stack } : {}),
    meta: compactMeta({
      errorName: name,
      line: boundedCount(record.line1),
      column: boundedCount(record.column1),
      component: safeJsErrorComponent(record.component),
      reason: safeJsErrorReason(record.reason),
      source: safeJsErrorBundleSource(record.source),
      stage,
      fatal: true,
      handled: false,
      elapsedMs: now !== undefined ? boundedCount(Math.max(0, now - record.timestampMs)) : undefined,
    }),
  };
}

export interface SyncFailureDiagnosticInput {
  phase: string;
  errorCode?: string;
  elapsedMs?: number;
  count?: number;
  generation?: number;
  connection?: number;
}

const SYNC_PHASES = new Set(['subscription', 'history', 'pending', 'projection', 'goal']);
const EXPECTED_SYNC_STATES = new Set([
  'SYNC_ABORTED',
  'SYNC_DEVICE_OFFLINE',
  'SYNC_NOT_CONNECTED',
  'SYNC_LINK_NOT_OPEN',
  'SYNC_AUTH_EXPIRED',
]);

export function buildSyncFailureDiagnostic(input: SyncFailureDiagnosticInput): StructuredDiagnosticEventInput | null {
  const mobileCode = isSyncErrorCode(input.errorCode)
    ? input.errorCode
    : 'SYNC_FAILED';
  if (EXPECTED_SYNC_STATES.has(mobileCode)) return null;
  const sharedCode = isTransportRefusalCode(mobileCode) ? 'CHANNEL_NOT_ALLOWED' : mobileCode.replace(/^SYNC_/, '');
  return {
    level: 'warn',
    category: 'sync-error',
    code: classifySyncErrorCode(undefined, sharedCode),
    message: 'sync phase failed',
    meta: compactMeta({
      source: 'recovery',
      phase: SYNC_PHASES.has(input.phase) ? input.phase : 'other',
      reason: mobileCode,
      elapsedMs: boundedCount(input.elapsedMs),
      itemCount: boundedCount(input.count),
      generation: boundedCount(input.generation),
      connection: boundedCount(input.connection),
    }),
  };
}

export const SYNC_DIAGNOSTIC_THROTTLE_MS = 60_000;
const MAX_SYNC_THROTTLE_KEYS = 32;
const syncThrottle = new Map<string, number>();

export function recordSyncFailureDiagnostic(input: SyncFailureDiagnosticInput, now: number = Date.now()): void {
  emit(() => {
    const event = buildSyncFailureDiagnostic(input);
    if (!event) return null;
    const { phase, reason } = event.meta as StructuredDiagnosticMeta;
    const key = `${String(event.code)}:${String(phase)}:${String(reason)}`;
    const last = syncThrottle.get(key);
    if (last !== undefined && now - last >= 0 && now - last < SYNC_DIAGNOSTIC_THROTTLE_MS) return null;
    syncThrottle.delete(key);
    syncThrottle.set(key, now);
    while (syncThrottle.size > MAX_SYNC_THROTTLE_KEYS) {
      const oldest = syncThrottle.keys().next().value;
      if (oldest === undefined) break;
      syncThrottle.delete(oldest);
    }
    return event;
  });
}

export function resetSyncDiagnosticThrottle(): void {
  syncThrottle.clear();
}

export interface ProjectCatalogReadFailureDiagnosticInput {
  error: unknown;
  durationMs: number;
  consecutiveFailures: number;
}

export function buildProjectCatalogReadFailureDiagnostic(
  input: ProjectCatalogReadFailureDiagnosticInput,
): StructuredDiagnosticEventInput {
  const error = input.error;
  const rawCode = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return {
    level: 'warn',
    category: 'sync-error',
    code: classifySyncErrorCode(text, rawCode),
    message: 'project catalog read failed',
    meta: compactMeta({
      source: 'new-session',
      phase: 'project-catalog',
      reason: classifyMobileSyncError(error),
      durationMs: boundedCount(input.durationMs),
      retryCount: boundedCount(input.consecutiveFailures),
    }),
  };
}

export function recordProjectCatalogReadFailureDiagnostic(input: ProjectCatalogReadFailureDiagnosticInput): void {
  emit(() => buildProjectCatalogReadFailureDiagnostic(input));
}

export interface MediaUploadFailureDiagnosticInput {
  error: unknown;
  uploadKind: 'image' | 'file' | 'audio' | 'video';
  mimeType?: string | null;
  sizeBytes?: number | null;
  stage: 'composer' | 'outbox';
  at?: UploadFailurePoint;
}

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'text', 'application']);

function mediaTypeOf(mimeType: string | null | undefined): string {
  if (typeof mimeType !== 'string') return 'unknown';
  const top = mimeType.split('/', 1)[0]?.trim().toLowerCase() ?? '';
  return MEDIA_TYPES.has(top) ? top : 'other';
}

function httpStatusOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as Record<string, unknown>;
  const status = [record.status, record.statusCode, record.httpStatus].find(
    (value): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599,
  );
  return status;
}

export function buildMediaUploadFailureDiagnostic(input: MediaUploadFailureDiagnosticInput): StructuredDiagnosticEventInput {
  const sizeBytes = boundedCount(input.sizeBytes);
  return {
    level: 'warn',
    category: 'media-error',
    code: classifyMediaUploadErrorCode(input.error),
    message: 'media upload failed',
    meta: compactMeta({
      uploadKind: input.uploadKind,
      mediaType: mediaTypeOf(input.mimeType),
      sizeBucket: sizeBytes ? bucketMediaSizeBytes(sizeBytes) : undefined,
      stage: input.stage,
      phase: input.at?.phase ?? 'unknown',
      reason: input.at?.reason ?? uploadFailureReason(input.error),
      httpStatus: httpStatusOf(input.error),
    }),
  };
}

export function recordMediaUploadFailureDiagnostic(input: MediaUploadFailureDiagnosticInput): void {
  emit(() => buildMediaUploadFailureDiagnostic(input));
}

export interface TurnConfigDiagnosticInput {
  outcome: 'configured' | 'empty' | 'invalid' | 'timeout' | 'request-failed';
  elapsedMs?: number;
  serverCount?: number;
  status?: number;
}

export function buildTurnConfigDiagnostic(input: TurnConfigDiagnosticInput): StructuredDiagnosticEventInput | null {
  if (input.outcome === 'configured') return null;
  const status = typeof input.status === 'number' && Number.isInteger(input.status) ? input.status : undefined;
  return {
    level: 'warn',
    category: 'transport-issue',
    code: classifyTurnErrorCode({
      status,
      emptyServers: input.outcome === 'empty',
      timeout: input.outcome === 'timeout',
      invalidResponse: input.outcome === 'invalid',
      networkError: input.outcome === 'request-failed' && status === undefined,
    }),
    message: 'remote desktop ice config failed',
    meta: compactMeta({
      service: 'remote-desktop',
      stage: 'ice-config',
      reason: input.outcome,
      httpStatus: status,
      elapsedMs: boundedCount(input.elapsedMs),
      serverCount: boundedCount(input.serverCount),
    }),
  };
}

export function recordTurnConfigDiagnostic(input: TurnConfigDiagnosticInput): void {
  emit(() => buildTurnConfigDiagnostic(input));
}

const REMOTE_DESKTOP_FALLBACK_CODES: ReadonlyMap<unknown, string> = new Map([
  ['failed', 'ICE_CONNECTION_FAILED'],
  ['disconnected', 'ICE_CONNECTION_FAILED'],
  ['connect-timeout', 'ICE_CONNECTION_FAILED'],
  ['answer', 'RTC_SIGNALING_FAILED'],
  ['offer', 'RTC_SIGNALING_FAILED'],
  ['transport', 'RTC_MEDIA_FALLBACK'],
  ['candidates', 'RTC_MEDIA_FALLBACK'],
  ['answer-timeout', 'RTC_MEDIA_FALLBACK'],
  ['first-frame-timeout', 'RTC_MEDIA_FALLBACK'],
  ['setup', 'RTC_MEDIA_FALLBACK'],
  ['unsupported', 'RTC_MEDIA_FALLBACK'],
  ['capture-pending', 'RTC_MEDIA_FALLBACK'],
]);
const SILENT_REMOTE_DESKTOP_FALLBACK_REASONS: ReadonlySet<unknown> = new Set(['background', 'host', 'closed']);

export function remoteDesktopFallbackReason(reason: unknown): string {
  return typeof reason === 'string' &&
    (REMOTE_DESKTOP_FALLBACK_CODES.has(reason) || SILENT_REMOTE_DESKTOP_FALLBACK_REASONS.has(reason))
    ? reason
    : 'other';
}

const FIRST_FRAME_PATHS: ReadonlySet<unknown> = new Set(['direct', 'relay']);
const FIRST_FRAME_MEDIA: ReadonlySet<unknown> = new Set(['not-growing', 'receiving', 'decoding']);

function firstFrameMeta(evidence: { path?: unknown; media?: unknown } | undefined) {
  return {
    channel: FIRST_FRAME_PATHS.has(evidence?.path) ? String(evidence?.path) : 'unknown',
    phase: FIRST_FRAME_MEDIA.has(evidence?.media) ? String(evidence?.media) : 'unknown',
  };
}

export function buildRemoteDesktopMediaFallbackDiagnostic(
  reason: unknown,
  evidence?: { path?: unknown; media?: unknown },
): StructuredDiagnosticEventInput | null {
  if (SILENT_REMOTE_DESKTOP_FALLBACK_REASONS.has(reason)) return null;
  return {
    level: 'warn',
    category: 'transport-issue',
    code: REMOTE_DESKTOP_FALLBACK_CODES.get(reason) ?? 'RTC_MEDIA_FALLBACK',
    message: 'remote desktop media fell back',
    meta: compactMeta({
      service: 'remote-desktop',
      stage: 'media',
      reason: remoteDesktopFallbackReason(reason),
      ...(reason === 'first-frame-timeout' ? firstFrameMeta(evidence) : {}),
    }),
  };
}

export function recordRemoteDesktopMediaFallbackDiagnostic(
  reason: unknown,
  evidence?: { path?: unknown; media?: unknown },
): void {
  emit(() => buildRemoteDesktopMediaFallbackDiagnostic(reason, evidence));
}

const MOBILE_ROUTES = new Set([
  '/', '/(auth)/login', '/settings', '/plugins', '/sessions/new', '/sessions/[sessionId]',
  '/devices/desktop/[deviceId]', '/resources/[collectionId]', '/resources/[collectionId]/[resourceId]',
  '/companions/groups/[groupId]', '/companions/direct/[threadId]', '/companions/cloud/[actorId]',
]);

export function mobileDiagnosticRoute(route: string): string {
  return MOBILE_ROUTES.has(route) ? route : 'other';
}

const HEALTH_MEASUREMENTS = [
  'durationMs', 'connectMs', 'subscribeMs', 'contentMs', 'foregroundElapsedMs', 'stallCount', 'previousItemCount',
  'heapMiBTotal', 'heapGrowthMiBTotal', 'heapSizeMiBTotal', 'externalMiBTotal', 'gcCount', 'messageCacheMiBTotal',
  'evictedCount', 'historyMessageCount', 'historyConsumerCount', 'detachedCount', 'storeSubscriberCount',
  'mountedWebViewCount', 'openedTaskCount', 'longTaskMs', 'frameHandleMs', 'messageBuildMs', 'cryptoMs',
];

function healthMeasurements(fields: Record<string, unknown>): Record<string, number | undefined> {
  return Object.fromEntries(HEALTH_MEASUREMENTS.map((key) => [key, boundedCount(fields[key])]));
}

function stallMeasurements(fields: Record<string, unknown>, burst: boolean) {
  const values = healthMeasurements(fields);
  if (values.frameHandleMs === undefined) return values;
  delete values.heapSizeMiBTotal;
  delete values.externalMiBTotal;
  delete values.gcCount;
  if (burst) delete values.storeSubscriberCount;
  const longestCallMs = fields.longestCallMs as Record<string, unknown> | undefined;
  let phase = 'none';
  let phaseMs = 0;
  let phaseLongestMs: number | undefined;
  let classifiedMs = (values.messageBuildMs ?? 0) + (values.cryptoMs ?? 0);
  for (const key of [...stallPhases, 'frameHandleMs']) {
    const ms = fields[key];
    if (typeof ms !== 'number' || boundedCount(ms) === undefined) return values;
    classifiedMs += ms;
    if (ms > phaseMs) {
      phase = key === 'frameHandleMs' ? 'frame_handle' : key;
      phaseMs = ms;
      phaseLongestMs = boundedCount(longestCallMs?.[key]);
    }
  }
  delete values.historyConsumerCount;
  delete values.mountedWebViewCount;
  delete values.frameHandleMs;
  delete values.stallCount;
  delete values.storeSubscriberCount;
  const unclassifiedMs = boundedCount(Math.max(0, Number(fields.durationMs) - classifiedMs));
  return { ...values, phase, phaseMs: Math.round(phaseMs), phaseLongestMs, unclassifiedMs };
}

export function buildJsStallDiagnostic(
  stalledMs: number,
  context?: { route?: string | null; foregroundElapsedMs?: number } & Partial<JsStallContext>,
): StructuredDiagnosticEventInput {
  return {
    level: 'warn',
    category: 'runtime-error',
    code: 'JS_STALL_SEVERE',
    message: 'js thread stalled',
    ...(context?.route ? { route: mobileDiagnosticRoute(context.route) } : {}),
    meta: compactMeta({ ...stallMeasurements({ ...context, durationMs: stalledMs }, false), appState: 'active' }),
  };
}

export type VoiceCallMicrophoneStage =
  | 'startup_timeout'
  | 'start_failed'
  | 'not_resumable'
  | 'recovery_exhausted';

type MobileHealthSignal = (RuntimeHealthSignal & JsStallContext)
  | ({
    code: 'MOBILE_HEAP_HIGH'; heapMiBTotal: number; foregroundElapsedMs: number; messageCacheMiBTotal: number;
    evictedCount: number;
  } & HeapContext)
  | ({
    code: 'MOBILE_HEAP_GROWTH'; heapGrowthMiBTotal: number; heapMiBTotal: number; foregroundElapsedMs: number;
    openedTaskCount: number;
  } & HeapContext)
  | {
    code: 'MOBILE_RECOVERY_SLOW'; action: string; durationMs: number;
    connectMs: number; subscribeMs: number; contentMs: number;
    phase?: SubscriptionWaitPhase; retryCount?: number;
  }
  | { code: 'MOBILE_HISTORY_FALLBACK'; action: string; previousItemCount: number }
  | { code: 'MOBILE_HISTORY_CLEARED'; action: string; previousItemCount: number; durationMs: number }
  | {
    code: 'MOBILE_VOICE_CALL_DROPPED';
    action: string; phase: string; durationMs: number;
    stage?: VoiceCallMicrophoneStage; reason?: VoiceCallAudioFailure; source?: VoiceCallAudioFailure;
    capturedAudioMs?: number;
  }
  | {
    code: 'MOBILE_VOICE_INPUT_FAILED' | 'MOBILE_VOICE_RESULT_LOST';
    action: string; phase: string; durationMs: number;
    engine?: string; retryCount?: number; capturedAudioMs?: number;
  }
  | { code: 'MOBILE_LINK_TIMEOUT'; durationMs: number }
  | {
    code: 'MOBILE_VIDEO_START_SLOW'; durationMs: number;
    action: 'frame' | 'no_frame';
    phase: PeerPlaybackStage;
  };

const HEALTH_EVENTS: Record<MobileHealthSignal['code'], { category: 'runtime-error' | 'sync-error'; message: string }> = {
  JS_STALL_BURST: { category: 'runtime-error', message: 'foreground runtime pressure' },
  MOBILE_HEAP_HIGH: { category: 'runtime-error', message: 'foreground runtime pressure' },
  MOBILE_HEAP_GROWTH: { category: 'runtime-error', message: 'foreground heap floor kept growing' },
  MOBILE_VIDEO_START_SLOW: { category: 'runtime-error', message: 'video start delayed' },
  MOBILE_VOICE_CALL_DROPPED: { category: 'runtime-error', message: 'voice call dropped' },
  MOBILE_VOICE_INPUT_FAILED: { category: 'runtime-error', message: 'voice input failed' },
  MOBILE_VOICE_RESULT_LOST: { category: 'runtime-error', message: 'voice input produced no text' },
  MOBILE_RECOVERY_SLOW: { category: 'sync-error', message: 'foreground sync delayed' },
  MOBILE_LINK_TIMEOUT: { category: 'sync-error', message: 'foreground sync delayed' },
  MOBILE_HISTORY_FALLBACK: { category: 'sync-error', message: 'loaded history window discarded' },
  MOBILE_HISTORY_CLEARED: { category: 'sync-error', message: 'visible message list became empty' },
};

function healthLabel(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value) ? value : 'other';
}

function voiceEngine(kind: unknown): string | undefined {
  switch (kind) {
    case undefined: return undefined;
    case 'litellm-volcengine-sauc-asr': return 'volcengine';
    case 'litellm-qwen3-asr-flash-realtime': return 'qwen';
    case 'litellm-gpt-realtime-whisper': return 'whisper';
    default: return 'unknown';
  }
}

const healthThrottle = new Map<string, number>();

export function resetMobileHealthThrottle(): void {
  healthThrottle.clear();
}

export function recordMobileHealth(signal: MobileHealthSignal, now = Date.now()): boolean {
  const { code } = signal;
  const last = healthThrottle.get(code);
  if (last !== undefined && now >= last && now - last < 60_000) return false;
  const accepted = emit(() => {
    const fields: Record<string, unknown> = { ...signal };
    return {
      level: 'warn',
      ...HEALTH_EVENTS[code],
      code,
      meta: compactMeta({
        appState: code.startsWith('MOBILE_VOICE_') ? undefined : 'active',
        action: healthLabel(fields.action),
        phase: code === 'JS_STALL_BURST' ? undefined : healthLabel(fields.phase),
        ...(code === 'MOBILE_VOICE_CALL_DROPPED' ? {
          stage: healthLabel(fields.stage),
          reason: healthLabel(fields.reason),
          source: healthLabel(fields.source),
          capturedAudioMs: boundedCount(fields.capturedAudioMs),
        } : {}),
        ...(code === 'MOBILE_VOICE_INPUT_FAILED' || code === 'MOBILE_VOICE_RESULT_LOST' ? {
          engine: voiceEngine(fields.engine),
          retryCount: boundedCount(fields.retryCount),
          capturedAudioMs: boundedCount(fields.capturedAudioMs),
        } : {}),
        ...(code === 'MOBILE_RECOVERY_SLOW' ? { retryCount: boundedCount(fields.retryCount) } : {}),
        ...(code === 'JS_STALL_BURST' ? stallMeasurements(fields, true) : healthMeasurements(fields)),
      }),
    };
  });
  if (accepted) healthThrottle.set(code, now);
  return accepted;
}

export function recordJsStallDiagnostic(stalledMs: number): void {
  emit(() => buildJsStallDiagnostic(stalledMs));
}
