import {
  ANONYMOUS_DIAGNOSTIC_SCOPE,
  encodeDiagnosticBatchForSls,
  generateDiagnosticUploadCode,
  parseSlsUploadTarget,
  resolveEffectiveAutoDiagnosticsEnabled,
  sanitizeStructuredDiagnosticEvent,
  StructuredDiagnosticsReporter,
  utf8ByteLength,
  type DiagnosticQueueStorage,
  type DiagnosticTimerCancel,
  type DiagnosticUploadPermission,
  type SlsUploadTarget,
  type StructuredDiagnosticBatch,
  type StructuredDiagnosticEventInput,
  type StructuredDiagnosticFlushResult,
  type StructuredDiagnosticMetaValue,
  type StructuredDiagnosticSendResult,
  type StructuredDiagnosticsStatus,
} from '@cindy/maker-shared/diagnostic-events';
import { safeCrashId } from './androidCrashEvidence';
import {
  readAutoDiagnosticsPreference,
  resolveMobileAutoDiagnosticsDefault,
  writeAutoDiagnosticsPreference,
  type AutoDiagnosticsPreferenceStorage,
  type MobileAutoDiagnosticsChannel,
} from './autoDiagnosticsSettingsStore';
import {
  buildJsStallDiagnostic,
  buildLaunchJsCrashDiagnostic,
  buildNativeCrashDiagnostic,
  buildNativeCrashTraceBackfillDiagnostic,
  isResolvedNativeTraceEvidence,
  resetMobileHealthThrottle,
} from './structuredDiagnosticEvents';
import type { NativeCrashRecord, StoredCrashDiagnosticsSnapshot } from './nativeCrashDiagnostics';
import type { JsStallContext } from './runtimePressure';

export const STRUCTURED_DIAGNOSTIC_FETCH_TIMEOUT_MS = 20_000;
const MAX_REMEMBERED_UPLOAD_CODES = 8;
const MAX_SNAPSHOT_FLUSH_ATTEMPTS = 4;
const MAX_KNOWN_AUTO_REPORTED_KEYS = 128;
const TRACE_RECHECK_MS = 60_000;
const TRACE_RETRY_WINDOW_MS = 72 * 3600_000;
type CrashSyncResult = 'updated' | 'early' | 'retry' | void;

export interface DiagnosticFetchResponse {
  status: number;
  headers: { get(name: string): string | null };
}

export type DiagnosticFetch = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
    credentials: 'omit';
    redirect: 'error';
  },
) => Promise<DiagnosticFetchResponse>;

export interface SlsDiagnosticTransportDeps {
  target: SlsUploadTarget;
  platform: string;
  appVersion: string;
  osVersion: string;
  fetch: DiagnosticFetch;
  randomBytes(size: number): Uint8Array;
  scheduleTimer(callback: () => void, delayMs: number): DiagnosticTimerCancel;
  now?(): number;
  onUploaded?(batchId: string, uploadCode: string): void;
  inFlight?: Set<AbortController>;
}

export function createSlsDiagnosticTransport(
  deps: SlsDiagnosticTransportDeps,
): (batch: StructuredDiagnosticBatch) => Promise<StructuredDiagnosticSendResult> {
  return async (batch) => {
    const uploadCode = generateDiagnosticUploadCode(deps.randomBytes, deps.target.region);
    if (!uploadCode) return { ok: false, error: 'upload-code' };
    const reportMs = deps.now?.() ?? Date.now();
    const events = batch.events.map(event => {
      if (!event.code?.startsWith('NATIVE_')) return event;
      const { route: _reportingRoute, ...exit } = event;
      const { reportMs: _previousAttempt, repeatCount, sizeBucket, source, ...evidence } = exit.meta ?? {};
      return sanitizeStructuredDiagnosticEvent({
        ...exit,
        meta: { reportMs, repeatCount, ...evidence, sizeBucket, source },
      }) ?? exit;
    });
    const encoded = encodeDiagnosticBatchForSls({ ...batch, events }, {
      target: deps.target,
      uploadCode,
      region: deps.target.region,
      platform: deps.platform,
      appVersion: deps.appVersion,
      osVersion: deps.osVersion,
    });
    if (!encoded) return { ok: false, status: 413, error: 'encode' };
    const controller = new AbortController();
    deps.inFlight?.add(controller);
    const cancel = deps.scheduleTimer(() => controller.abort(), STRUCTURED_DIAGNOSTIC_FETCH_TIMEOUT_MS);
    try {
      const response = await deps.fetch(encoded.url, {
        method: 'POST',
        headers: encoded.headers,
        body: encoded.body,
        signal: controller.signal,
        credentials: 'omit',
        redirect: 'error',
      });
      if (response.status >= 200 && response.status < 300) {
        deps.onUploaded?.(encoded.batchId, uploadCode);
        return { ok: true };
      }
      let retryAfter: string | null = null;
      try {
        retryAfter = response.headers.get('retry-after');
      } catch {
        retryAfter = null;
      }
      return { ok: false, status: response.status, retryAfter };
    } catch {
      return { ok: false, error: 'network' };
    } finally {
      deps.inFlight?.delete(controller);
      cancel();
    }
  };
}

export type AutoDiagnosticsAuthScope = string | null | undefined;

export interface AutoDiagnosticsState {
  ready: boolean;
  configured: boolean;
  preferenceReadable: boolean;
  userOverride: boolean | null;
  defaultEnabled: boolean;
  enabled: boolean;
  online: boolean;
  pendingCount: number;
  uploading: boolean;
  lastUploadedAt: number | null;
  lastUploadCode: string | null;
}

export type DiagnosticActionResult =
  | { kind: 'uploaded'; uploadCode: string | null }
  | {
    kind:
      | 'queued-offline'
      | 'queued-retry'
      | 'offline'
      | 'unconfigured'
      | 'consent-required'
      | 'consent-unknown'
      | 'auth-pending'
      | 'busy'
      | 'disabled'
      | 'failed';
  };

export interface MobileStructuredDiagnosticsDeps {
  queueStorage: DiagnosticQueueStorage;
  preferenceStorage: AutoDiagnosticsPreferenceStorage;
  rawTarget: string;
  region: string;
  platform: string;
  appVersion: string;
  nativeBuildVersion?: string | null;
  osVersion: string;
  fetch: DiagnosticFetch;
  randomBytes(size: number): Uint8Array;
  randomId(): string;
  now(): number;
  getAppState(): string;
  getRoute(): string | null;
  scheduleTimer(callback: () => void, delayMs: number): DiagnosticTimerCancel;
  readChannel(): MobileAutoDiagnosticsChannel | null;
  readUploadPermission(): Promise<DiagnosticUploadPermission>;
  getLocale(): string | null;
  readSnapshotCounters(): Record<string, StructuredDiagnosticMetaValue>;
  startStallMonitor(report: (stalledMs: number, context?: JsStallContext) => void): () => void;
  readStoredCrashes?: () => Promise<StoredCrashDiagnosticsSnapshot>;
  acknowledgeStoredCrashes?: (ids: { nativeIds?: string[]; jsIds?: string[] }) => Promise<void>;
}

function mapFlushResult(
  result: StructuredDiagnosticFlushResult,
  uploadCodeFor: (batchId: string) => string | null,
): DiagnosticActionResult {
  switch (result.kind) {
    case 'uploaded':
      return { kind: 'uploaded', uploadCode: uploadCodeFor(result.batchId) };
    case 'offline':
      return { kind: 'queued-offline' };
    case 'failed':
    case 'retry-after':
    case 'backoff':
      return { kind: 'queued-retry' };
    case 'denied':
      return { kind: 'consent-required' };
    case 'unknown':
      return { kind: 'consent-unknown' };
    case 'auth-pending':
      return { kind: 'auth-pending' };
    case 'busy':
      return { kind: 'busy' };
    case 'disabled':
      return { kind: 'disabled' };
    default:
      return { kind: 'failed' };
  }
}

export function formatMobileDiagnosticBuildVersion(
  appVersion: string,
  nativeBuildVersion?: string | null,
): string {
  const version = typeof appVersion === 'string' ? appVersion.trim() : '';
  const build = typeof nativeBuildVersion === 'string' ? nativeBuildVersion.trim() : '';
  if (!version) return build.slice(0, 80) || 'unknown';
  if (!build || build === version) return version.slice(0, 80);
  const combined = `${version} (${build})`;
  if (combined.length <= 80) return combined;
  const maxVersion = Math.max(0, 80 - build.length - 3);
  return maxVersion > 0 ? `${version.slice(0, maxVersion)} (${build})` : build.slice(0, 80);
}

export function createMobileStructuredDiagnostics(deps: MobileStructuredDiagnosticsDeps) {
  const target = parseSlsUploadTarget(deps.rawTarget, deps.region);
  const buildVersion = formatMobileDiagnosticBuildVersion(deps.appVersion, deps.nativeBuildVersion);
  const uploadCodes = new Map<string, string>();
  const listeners = new Set<() => void>();
  let reporter: StructuredDiagnosticsReporter | null = null;
  let reporterStatus: StructuredDiagnosticsStatus | null = null;
  let unsubscribeReporter: (() => void) | null = null;
  let stopStallMonitor: (() => void) | null = null;
  let authScope: AutoDiagnosticsAuthScope;
  let activeSinceAt = deps.getAppState() === 'active' ? deps.now() : null;
  let online = true;
  let ready = false;
  let disposed = false;
  let preferenceReadable = false;
  let userOverride: boolean | null = null;
  let defaultEnabled = false;
  let defaultKnown = false;
  const inFlight = new Set<AbortController>();
  let starting: Promise<void> | null = null;
  let crashEpoch = 0;
  let crashAckEpoch = 0;
  let crashAckSeq = 0;
  let crashSyncInFlight: Promise<CrashSyncResult> | null = null;
  let nextTraceAt: number | null = null;
  let cancelTraceTimer: DiagnosticTimerCancel | undefined;
  let oneShotInFlight = false;
  const pendingCrashAckByEventKey = new Map<string, { kind: 'native' | 'js'; id: string }>();
  const knownAutoReportedKeys = new Map<string, { seq: number; missingTrace: boolean }>();
  const ackInFlightKeys = new Set<string>();
  let state: AutoDiagnosticsState = snapshotState();

  function isResolvedNativeTraceKind(kind: unknown): boolean {
    return typeof kind === 'string' && (
      kind === 'native_frames' ||
      kind === 'native_frames_truncated' ||
      kind === 'native_tokens' ||
      kind === 'native_tokens_truncated' ||
      (kind.startsWith('native_trace_') && kind !== 'native_trace_missing')
    );
  }

  function rememberAutoReportedKey(key: string, seq: number, missingTrace = false): void {
    const prev = knownAutoReportedKeys.get(key);
    knownAutoReportedKeys.delete(key);
    knownAutoReportedKeys.set(key, {
      seq,
      missingTrace: prev?.missingTrace === true || missingTrace,
    });
    while (knownAutoReportedKeys.size > MAX_KNOWN_AUTO_REPORTED_KEYS) {
      const oldest = knownAutoReportedKeys.keys().next().value;
      if (oldest === undefined) break;
      knownAutoReportedKeys.delete(oldest);
    }
  }

  function crashEventKey({ code, ts, meta }: StructuredDiagnosticEventInput): string {
    const id = safeCrashId((meta as { code?: unknown } | undefined)?.code);
    if (code === 'NATIVE_EXIT_TRACE' && id) return `trace:${id}`;
    if (typeof code === 'string' && code.startsWith('NATIVE_') && id) return id;
    return `${typeof code === 'string' ? code : ''}:${typeof ts === 'number' ? ts : ''}`;
  }

  function isStoredJsCrashEvent(event: StructuredDiagnosticEventInput): boolean {
    if (typeof event.code !== 'string') return false;
    if (event.code.startsWith('JS_LAUNCH_')) return true;
    return (
      (event.code === 'JS_RENDER_ERROR' || event.code === 'JS_UNCAUGHT_ERROR') &&
      (event.meta as { stage?: unknown } | undefined)?.stage === 'runtime'
    );
  }

  function resetInSessionCrashTracking(clearKnown = false): void {
    pendingCrashAckByEventKey.clear();
    if (clearKnown) {
      knownAutoReportedKeys.clear();
      ackInFlightKeys.clear();
    }
  }

  function invalidateCrashAcks(): void {
    crashAckEpoch++;
    resetInSessionCrashTracking(true);
  }

  async function acknowledgeCrashIds(
    ackEpoch: number,
    nativeIds: readonly string[],
    jsIds: readonly string[],
    keys: readonly string[],
  ): Promise<void> {
    if ((nativeIds.length === 0 && jsIds.length === 0) || !deps.acknowledgeStoredCrashes) return;
    if (disposed || ackEpoch !== crashAckEpoch) return;
    for (const key of keys) ackInFlightKeys.add(key);
    try {
      await deps.acknowledgeStoredCrashes({ nativeIds: [...nativeIds], jsIds: [...jsIds] });
      if (!disposed && ackEpoch === crashAckEpoch) {
        const completedSeq = ++crashAckSeq;
        for (const key of keys) rememberAutoReportedKey(key, completedSeq);
      }
    } catch {
    } finally {
      if (ackEpoch === crashAckEpoch) {
        for (const key of keys) ackInFlightKeys.delete(key);
      }
    }
  }

  const rememberUploadCode = (batchId: string, uploadCode: string) => {
    uploadCodes.set(batchId, uploadCode);
    while (uploadCodes.size > MAX_REMEMBERED_UPLOAD_CODES) {
      const oldest = uploadCodes.keys().next().value;
      if (oldest === undefined) break;
      uploadCodes.delete(oldest);
    }
  };

  const baseSendBatch = target
    ? createSlsDiagnosticTransport({
      target,
      platform: deps.platform,
      appVersion: deps.appVersion,
      osVersion: deps.osVersion,
      fetch: deps.fetch,
      randomBytes: deps.randomBytes,
      scheduleTimer: deps.scheduleTimer,
      onUploaded: rememberUploadCode,
      now: deps.now,
      inFlight,
    })
    : null;

  const sendBatch = baseSendBatch
    ? async (batch: StructuredDiagnosticBatch): Promise<StructuredDiagnosticSendResult> => {
      const ackEpoch = crashAckEpoch;
      const result = await baseSendBatch(batch);
      if (result.ok && ackEpoch === crashAckEpoch && !disposed) {
        const nativeIds = new Set<string>();
        const jsIds = new Set<string>();
        const ackedKeys = new Set<string>();
        for (const event of batch.events) {
          if (event.code === 'NATIVE_EXIT_TRACE') {
            const nativeId = safeCrashId((event.meta as { code?: unknown } | undefined)?.code);
            if (!nativeId) continue;
            const traceKey = `trace:${nativeId}`;
            pendingCrashAckByEventKey.delete(traceKey);
            const prev = knownAutoReportedKeys.get(traceKey);
            if (prev === undefined || prev.seq === 0) {
              rememberAutoReportedKey(traceKey, 0);
              if (!ackInFlightKeys.has(traceKey)) {
                nativeIds.add(traceKey);
                ackedKeys.add(traceKey);
              }
            }
            continue;
          }
          const key = crashEventKey(event);
          const tracked = pendingCrashAckByEventKey.get(key);
          if (tracked) {
            pendingCrashAckByEventKey.delete(key);
            const isMissing = tracked.kind === 'native' && event.meta?.kind === 'native_trace_missing';
            const isResolved = tracked.kind === 'native' && isResolvedNativeTraceKind(event.meta?.kind);
            rememberAutoReportedKey(key, 0, isMissing);
            if (!ackInFlightKeys.has(key)) {
              if (tracked.kind === 'native') {
                nativeIds.add(tracked.id);
                if (isMissing) nativeIds.add(`missing:${tracked.id}`);
              } else {
                jsIds.add(tracked.id);
              }
              ackedKeys.add(key);
            }
            if (isResolved) {
              const traceKey = `trace:${tracked.id}`;
              rememberAutoReportedKey(traceKey, 0);
              if (!ackInFlightKeys.has(traceKey)) {
                nativeIds.add(traceKey);
                ackedKeys.add(traceKey);
              }
            }
            continue;
          }
          if (typeof event.code === 'string' && event.code.startsWith('NATIVE_')) {
            const nativeId = safeCrashId((event.meta as { code?: unknown } | undefined)?.code);
            const isMissing = event.meta?.kind === 'native_trace_missing';
            const isResolved = isResolvedNativeTraceKind(event.meta?.kind);
            const prev = nativeId ? knownAutoReportedKeys.get(nativeId) : undefined;
            if (nativeId && (prev === undefined || prev.seq === 0 || (isMissing && !prev.missingTrace))) {
              rememberAutoReportedKey(nativeId, 0, isMissing);
              if (!ackInFlightKeys.has(nativeId)) {
                nativeIds.add(nativeId);
                if (isMissing) nativeIds.add(`missing:${nativeId}`);
                ackedKeys.add(nativeId);
              }
            }
            if (nativeId && isResolved) {
              const traceKey = `trace:${nativeId}`;
              const prevTrace = knownAutoReportedKeys.get(traceKey);
              if (prevTrace === undefined || prevTrace.seq === 0) {
                rememberAutoReportedKey(traceKey, 0);
                if (!ackInFlightKeys.has(traceKey)) {
                  nativeIds.add(traceKey);
                  ackedKeys.add(traceKey);
                }
              }
            }
          } else if (isStoredJsCrashEvent(event)) {
            if (!knownAutoReportedKeys.has(key)) rememberAutoReportedKey(key, 0);
          }
        }
        await acknowledgeCrashIds(ackEpoch, [...nativeIds], [...jsIds], [...ackedKeys]);
      }
      return result;
    }
    : null;

  function preferenceKnown(): boolean {
    if (userOverride !== null) return true;
    return preferenceReadable && defaultKnown;
  }

  function effectiveEnabled(): boolean {
    if (!target || !preferenceKnown()) return false;
    return resolveEffectiveAutoDiagnosticsEnabled({ userOverride, defaultEnabled });
  }

  function abortInFlight(): void {
    for (const controller of [...inFlight]) {
      inFlight.delete(controller);
      try {
        controller.abort();
      } catch {
      }
    }
  }

  function readDefault(): void {
    let channel: MobileAutoDiagnosticsChannel | null = null;
    try {
      channel = deps.readChannel();
    } catch {
      channel = null;
    }
    if (!channel) return;
    defaultKnown = true;
    defaultEnabled = resolveMobileAutoDiagnosticsDefault(channel);
  }

  function snapshotState(): AutoDiagnosticsState {
    const status = reporterStatus;
    const enabled = ready && effectiveEnabled();
    return {
      ready,
      configured: target !== null,
      preferenceReadable,
      userOverride,
      defaultEnabled,
      enabled,
      online,
      pendingCount: enabled ? status?.pendingCount ?? 0 : 0,
      uploading: enabled ? status?.uploading === true : false,
      lastUploadedAt: status?.lastUploadedAt ?? null,
      lastUploadCode: status?.lastBatchId ? uploadCodes.get(status.lastBatchId) ?? null : null,
    };
  }

  function emit(): void {
    state = snapshotState();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
      }
    }
  }

  function platformMeta(): Record<string, unknown> {
    return { platform: deps.platform, osVersion: deps.osVersion };
  }

  function ensureReporter(): StructuredDiagnosticsReporter | null {
    if (reporter || disposed || !target || !sendBatch || !preferenceKnown()) return reporter;
    const created = new StructuredDiagnosticsReporter({
      storage: deps.queueStorage,
      sendBatch,
      getAuthScope: () => authScope,
      getOnline: () => online,
      getBuildVersion: () => buildVersion,
      getRoute: deps.getRoute,
      getLocale: deps.getLocale,
      getPlatformMeta: platformMeta,
      canUpload: async () => {
        const epoch = crashEpoch;
        const permission = await deps.readUploadPermission();
        return epoch === crashEpoch ? permission : 'unknown';
      },
      now: deps.now,
      randomId: deps.randomId,
      scheduleTimer: deps.scheduleTimer,
      enabled: effectiveEnabled(),
    });
    reporter = created;
    unsubscribeReporter = created.subscribeStatus((status) => {
      reporterStatus = status;
      if (status.pendingCount === 0 && !status.uploading && pendingCrashAckByEventKey.size > 0) {
        resetInSessionCrashTracking();
      }
      emit();
    });
    void created.start().catch(() => undefined);
    return created;
  }

  function syncStallMonitor(enabled: boolean): void {
    if (enabled && !stopStallMonitor && !disposed) {
      try {
        stopStallMonitor = deps.startStallMonitor((stalledMs, context) => {
          reporter?.record(buildJsStallDiagnostic(stalledMs, {
            ...context,
            route: deps.getRoute(),
            foregroundElapsedMs: activeSinceAt === null ? undefined : Math.max(0, deps.now() - activeSinceAt),
          }));
        });
      } catch {
        stopStallMonitor = null;
      }
    } else if (!enabled && stopStallMonitor) {
      const stop = stopStallMonitor;
      stopStallMonitor = null;
      try {
        stop();
      } catch {
      }
    }
  }

  async function safeReadStoredCrashes(): Promise<StoredCrashDiagnosticsSnapshot> {
    try {
      const result = await deps.readStoredCrashes?.();
      return {
        nativeReadFailed: result?.nativeReadFailed || !Array.isArray(result?.nativeCrashes),
        nativeCrashes: Array.isArray(result?.nativeCrashes) ? result.nativeCrashes : [],
        launchJsCrashes: Array.isArray(result?.launchJsCrashes) ? result.launchJsCrashes : [],
      };
    } catch {
      return { nativeReadFailed: true, nativeCrashes: [], launchJsCrashes: [] };
    }
  }

  function stopTraceTimer(): void {
    cancelTraceTimer?.();
    cancelTraceTimer = undefined;
  }

  async function checkDueTrace(recheck = false): Promise<void> {
    const epoch = crashEpoch;
    const result = await syncUnreportedCrashes({ foregroundRetry: true });
    if (epoch !== crashEpoch || cancelTraceTimer || nextTraceAt === null) return;
    if (result === 'updated') scheduleTraceCheck();
    if (result === 'early') scheduleTraceCheck(recheck);
    if (result === 'retry' && !recheck) scheduleTraceCheck(true, TRACE_RECHECK_MS);
  }

  function scheduleTraceCheck(recheck = false, minDelayMs = 0): void {
    stopTraceTimer();
    if (activeSinceAt === null || nextTraceAt === null || disposed) return;
    const delay = Math.max(nextTraceAt - deps.now(), minDelayMs);
    cancelTraceTimer = deps.scheduleTimer(() => {
      cancelTraceTimer = undefined;
      if (activeSinceAt === null || nextTraceAt === null || disposed) return;
      if (deps.now() < nextTraceAt) scheduleTraceCheck(recheck);
      else void checkDueTrace(recheck);
    }, delay);
  }

  function updateTraceDeadline(stored: StoredCrashDiagnosticsSnapshot, readStartedAt: number): CrashSyncResult {
    if (deps.platform !== 'android') return;
    if (stored.nativeReadFailed) return 'retry';
    nextTraceAt = null;
    for (const record of stored.nativeCrashes) {
      if (record.source !== 'exit_info' || record.detailTrace !== 'native-trace: missing' ||
        record.traceRetryAtMs === undefined ||
        !(record.reason === 'native_crash' || (record.reason === 'signaled' && record.status === 11))) continue;
      const expires = record.timestampMs + TRACE_RETRY_WINDOW_MS;
      if (record.traceRetryAtMs > expires || readStartedAt > expires) continue;
      const due = record.traceRetryAtMs > readStartedAt ? record.traceRetryAtMs : expires + 1;
      nextTraceAt = Math.min(nextTraceAt ?? due, due);
    }
    scheduleTraceCheck();
    return 'updated';
  }

  function invalidateCrashReads(): void {
    stopTraceTimer();
    nextTraceAt = null;
    crashEpoch++;
    crashSyncInFlight = null;
  }

  async function crashPermission(epoch: number): Promise<DiagnosticUploadPermission> {
    let permission: DiagnosticUploadPermission;
    try {
      permission = await deps.readUploadPermission();
    } catch {
      permission = 'unknown';
    }
    return epoch === crashEpoch && !disposed ? permission : 'denied';
  }

  function syncUnreportedCrashes(options?: {
    skipTraceBackfill?: boolean;
    foregroundRetry?: boolean;
  }): Promise<CrashSyncResult> {
    if (disposed || !ready || !effectiveEnabled() || !reporter || !deps.readStoredCrashes) {
      return Promise.resolve();
    }
    if (crashSyncInFlight) return crashSyncInFlight;
    const skipTraceBackfill = options?.skipTraceBackfill === true;
    const epoch = crashEpoch;
    const ackEpoch = crashAckEpoch;
    const readStartSeq = crashAckSeq;
    const current = reporter;
    const task = (async (): Promise<CrashSyncResult> => {
      const before = await crashPermission(epoch);
      if (before !== 'allowed') return before === 'unknown' ? 'retry' : undefined;
      const readStartedAt = deps.now();
      if (options?.foregroundRetry) {
        if (activeSinceAt === null || deps.getAppState() !== 'active' || nextTraceAt === null || !effectiveEnabled()) return;
        if (readStartedAt < nextTraceAt) return 'early';
      }
      const [stored] = await Promise.all([safeReadStoredCrashes(), current.start()]);
      const after = await crashPermission(epoch);
      if (after !== 'allowed') return after === 'unknown' ? 'retry' : undefined;
      if (disposed || !ready || !effectiveEnabled() || !reporter || ackEpoch !== crashAckEpoch) return;
      const now = deps.now();
      const result = updateTraceDeadline(stored, readStartedAt);
      const queuedByKey = new Map<string, StructuredDiagnosticEventInput>();
      for (const entry of reporter.peekQueue()) {
        queuedByKey.set(crashEventKey(entry.event), entry.event);
      }
      const backfillNativeIds = new Set<string>();
      const backfillJsIds = new Set<string>();
      const backfillKeys = new Set<string>();
      const enqueueOrBackfillTrace = (record: NativeCrashRecord, force = false) => {
        if (skipTraceBackfill && !force) return;
        const traceInput = buildNativeCrashTraceBackfillDiagnostic(record);
        if (!traceInput) return;
        const traceKey = crashEventKey(traceInput);
        const knownTrace = knownAutoReportedKeys.get(traceKey);
        if (knownTrace !== undefined) {
          if (!ackInFlightKeys.has(traceKey) && (knownTrace.seq <= 0 || readStartSeq >= knownTrace.seq)) {
            backfillNativeIds.add(traceKey);
            backfillKeys.add(traceKey);
          }
          return;
        }
        if (queuedByKey.has(traceKey) || current.record(traceInput)) {
          pendingCrashAckByEventKey.set(traceKey, { kind: 'native', id: traceKey });
          queuedByKey.set(traceKey, traceInput);
        }
      };
      for (const record of stored.nativeCrashes) {
        const input = buildNativeCrashDiagnostic(record, now);
        const key = crashEventKey(input);
        if (record.autoReported) {
          rememberAutoReportedKey(key, -1);
          if (record.tracePendingReport) enqueueOrBackfillTrace(record);
          continue;
        }
        const known = knownAutoReportedKeys.get(key);
        if (known !== undefined) {
          if (!ackInFlightKeys.has(key) && (known.seq <= 0 || readStartSeq >= known.seq)) {
            backfillNativeIds.add(record.id);
            if (known.missingTrace) backfillNativeIds.add(`missing:${record.id}`);
            backfillKeys.add(key);
          }
          if (known.missingTrace && isResolvedNativeTraceEvidence(record)) {
            enqueueOrBackfillTrace(record);
          }
          continue;
        }
        const existingQueued = queuedByKey.get(key);
        if (existingQueued) {
          pendingCrashAckByEventKey.set(key, { kind: 'native', id: record.id });
          if (
            (existingQueued.meta as { kind?: unknown } | undefined)?.kind === 'native_trace_missing' &&
            isResolvedNativeTraceEvidence(record)
          ) {
            enqueueOrBackfillTrace(record, true);
          }
        } else if (reporter.record(input)) {
          pendingCrashAckByEventKey.set(key, { kind: 'native', id: record.id });
          queuedByKey.set(key, input);
        }
      }
      for (const record of stored.launchJsCrashes) {
        const input = buildLaunchJsCrashDiagnostic(record, now);
        const key = crashEventKey(input);
        if (record.autoReported) {
          rememberAutoReportedKey(key, -1);
          continue;
        }
        const known = knownAutoReportedKeys.get(key);
        if (known !== undefined) {
          if (!ackInFlightKeys.has(key) && (known.seq <= 0 || readStartSeq >= known.seq)) {
            backfillJsIds.add(record.id);
            backfillKeys.add(key);
          }
          continue;
        }
        if (queuedByKey.has(key) || reporter.record(input)) {
          pendingCrashAckByEventKey.set(key, { kind: 'js', id: record.id });
          queuedByKey.set(key, input);
        }
      }
      await acknowledgeCrashIds(ackEpoch, [...backfillNativeIds], [...backfillJsIds], [...backfillKeys]);
      return result;
    })();
    const tracked = task.finally(() => {
      if (crashSyncInFlight === tracked) crashSyncInFlight = null;
    });
    crashSyncInFlight = tracked;
    return tracked;
  }

  function applyEffective(): void {
    if (!ready || disposed) return;
    const enabled = effectiveEnabled();
    const current = ensureReporter();
    if (!enabled) {
      invalidateCrashReads();
      invalidateCrashAcks();
      resetMobileHealthThrottle();
    }
    if (current && !enabled) abortInFlight();
    current?.setEnabled(enabled);
    syncStallMonitor(enabled && current !== null);
    if (enabled && current !== null) void syncUnreportedCrashes();
    emit();
  }

  function snapshotCounters(): Record<string, StructuredDiagnosticMetaValue> {
    let extra: Record<string, StructuredDiagnosticMetaValue> = {};
    try {
      extra = deps.readSnapshotCounters();
    } catch {
      extra = {};
    }
    return {
      ...extra,
      pendingCount: reporter?.getStatus().pendingCount ?? 0,
      online,
      source: 'settings',
    };
  }

  async function uploadOneShot(): Promise<DiagnosticActionResult> {
    if (!target || !baseSendBatch) return { kind: 'unconfigured' };
    if (oneShotInFlight) return { kind: 'busy' };
    const epoch = crashEpoch;
    oneShotInFlight = true;
    try {
      let permission: DiagnosticUploadPermission;
      try {
        permission = await deps.readUploadPermission();
      } catch {
        permission = 'unknown';
      }
      if (permission === 'denied') return { kind: 'consent-required' };
      if (permission !== 'allowed') return { kind: 'consent-unknown' };
      if (!online) return { kind: 'offline' };
      const now = deps.now();
      const stored = await safeReadStoredCrashes();
      if (disposed || epoch !== crashEpoch) return { kind: 'failed' };
      const crashEvents = [
        ...stored.nativeCrashes.map((record) => buildNativeCrashDiagnostic(record, now)),
        ...stored.launchJsCrashes.map((record) => buildLaunchJsCrashDiagnostic(record, now)),
      ]
        .map((input) => sanitizeStructuredDiagnosticEvent(input, { fallbackTs: now }))
        .filter((item): item is NonNullable<typeof item> => item !== null);
      const event = sanitizeStructuredDiagnosticEvent({
        ts: now,
        level: 'info',
        category: 'manual-snapshot',
        code: 'MANUAL_SNAPSHOT',
        message: 'manual snapshot',
        meta: {
          ...snapshotCounters(),
          kind: 'manual',
          ...(crashEvents.length > 0 ? { crashCount: crashEvents.length } : {}),
        },
      });
      if (!event) return { kind: 'failed' };
      const events = [...crashEvents, event];
      const batchId = String(deps.randomId()).slice(0, 64);
      const batch: StructuredDiagnosticBatch = {
        batchId,
        reason: 'manual',
        buildVersion,
        clientSessionId: String(deps.randomId()).slice(0, 64),
        accountScope: ANONYMOUS_DIAGNOSTIC_SCOPE,
        entryIds: events.map(() => String(deps.randomId())),
        events,
        byteLength: utf8ByteLength(JSON.stringify(events)),
        context: { locale: deps.getLocale(), platform: null },
      };
      const confirmed = await deps.readUploadPermission().catch(() => 'unknown');
      if (confirmed === 'denied') return { kind: 'consent-required' };
      if (confirmed !== 'allowed') return { kind: 'consent-unknown' };
      if (disposed || epoch !== crashEpoch) return { kind: 'failed' };
      const result = await baseSendBatch(batch);
      if (!result.ok) return { kind: 'failed' };
      return { kind: 'uploaded', uploadCode: uploadCodes.get(batchId) ?? null };
    } finally {
      oneShotInFlight = false;
    }
  }

  function hasPendingSnapshot(current: StructuredDiagnosticsReporter): boolean {
    return current.peekQueue().some((entry) => entry.event.category === 'manual-snapshot');
  }

  async function sendSnapshotThroughQueue(
    current: StructuredDiagnosticsReporter,
    includeStoredCrashes: boolean,
  ): Promise<DiagnosticActionResult> {
    const epoch = crashEpoch;
    await syncUnreportedCrashes({ skipTraceBackfill: includeStoredCrashes });
    if (disposed || epoch !== crashEpoch || !effectiveEnabled()) return { kind: 'disabled' };
    if (includeStoredCrashes && await crashPermission(epoch) === 'allowed') {
      const readStartedAt = deps.now();
      const stored = await safeReadStoredCrashes();
      if (await crashPermission(epoch) !== 'allowed') return { kind: 'consent-unknown' };
      if (disposed || !effectiveEnabled()) return { kind: 'disabled' };
      const now = deps.now();
      updateTraceDeadline(stored, readStartedAt);
      const queuedByKey = new Map<string, StructuredDiagnosticEventInput>();
      for (const entry of current.peekQueue()) {
        queuedByKey.set(crashEventKey(entry.event), entry.event);
      }
      for (const record of stored.nativeCrashes) {
        const input = buildNativeCrashDiagnostic(record, now);
        const key = crashEventKey(input);
        if (record.autoReported) rememberAutoReportedKey(key, -1);
        const existingQueued = queuedByKey.get(key);
        if (existingQueued) {
          if (
            (existingQueued.meta as { kind?: unknown } | undefined)?.kind === 'native_trace_missing' &&
            isResolvedNativeTraceEvidence(record)
          ) {
            const traceInput = buildNativeCrashTraceBackfillDiagnostic(record);
            if (traceInput) {
              const traceKey = crashEventKey(traceInput);
              if (!queuedByKey.has(traceKey) && !knownAutoReportedKeys.has(traceKey) && current.record(traceInput)) {
                queuedByKey.set(traceKey, traceInput);
                pendingCrashAckByEventKey.set(traceKey, { kind: 'native', id: traceKey });
              }
            }
          }
          continue;
        }
        if (current.record(input)) {
          queuedByKey.set(key, input);
          if (record.tracePendingReport) {
            pendingCrashAckByEventKey.set(key, { kind: 'native', id: record.id });
          }
        }
      }
      for (const record of stored.launchJsCrashes) {
        const input = buildLaunchJsCrashDiagnostic(record, now);
        const key = crashEventKey(input);
        if (record.autoReported) rememberAutoReportedKey(key, -1);
        if (!queuedByKey.has(key) && current.record(input)) {
          queuedByKey.set(key, input);
        }
      }
    }
    if (disposed || epoch !== crashEpoch || !effectiveEnabled()) return { kind: 'disabled' };
    if (!current.recordManualSnapshot({ ...snapshotCounters(), kind: 'auto' })) return { kind: 'failed' };
    let mapped: DiagnosticActionResult = { kind: 'failed' };
    for (let attempt = 0; attempt < MAX_SNAPSHOT_FLUSH_ATTEMPTS; attempt += 1) {
      const result = await current.flush({ force: true, reason: 'manual' });
      if (result.kind === 'denied') abortInFlight();
      const next = mapFlushResult(result, (batchId) => uploadCodes.get(batchId) ?? null);
      if (next.kind !== 'uploaded') return mapped.kind === 'uploaded' ? { kind: 'queued-retry' } : next;
      mapped = next;
      if (!hasPendingSnapshot(current)) return mapped;
    }
    return { kind: 'queued-retry' };
  }

  return {
    start(): Promise<void> {
      if (starting) return starting;
      starting = (async () => {
        const preference = await readAutoDiagnosticsPreference(deps.preferenceStorage);
        if (disposed) return;
        preferenceReadable = preference.readable;
        if (userOverride === null) userOverride = preference.override;
        readDefault();
        ready = true;
        applyEffective();
      })();
      return starting;
    },

    getState(): AutoDiagnosticsState {
      return state;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    record(input: StructuredDiagnosticEventInput): boolean {
      if (!ready || disposed || !effectiveEnabled()) return false;
      return reporter?.record(input) ?? false;
    },

    refreshDefault(): void {
      if (!ready || disposed) return;
      const wasKnown = defaultKnown;
      const previous = defaultEnabled;
      readDefault();
      if (wasKnown === defaultKnown && previous === defaultEnabled) return;
      applyEffective();
    },

    async setUserEnabled(enabled: boolean): Promise<boolean> {
      if (disposed) return false;
      userOverride = enabled;
      applyEffective();
      try {
        await writeAutoDiagnosticsPreference(deps.preferenceStorage, enabled);
        preferenceReadable = true;
        emit();
        return true;
      } catch {
        return false;
      }
    },

    refreshCrashPermission(consent: boolean): void {
      invalidateCrashReads();
      if (!consent) {
        invalidateCrashAcks();
        abortInFlight();
        return;
      }
      void syncUnreportedCrashes();
    },

    setAuthScope(next: AutoDiagnosticsAuthScope): void {
      const previous = authScope;
      authScope = next;
      if (previous === next) return;
      resetMobileHealthThrottle();
      if (previous !== undefined && stopStallMonitor) {
        syncStallMonitor(false);
        syncStallMonitor(effectiveEnabled());
      }
      if (previous !== undefined) invalidateCrashReads();
      if (typeof previous === 'string') {
        invalidateCrashAcks();
        abortInFlight();
        reporter?.clearOnSignOut();
        return;
      }
      if (next !== undefined) {
        reporter?.notifyAuthScopeChanged();
        if (ready && effectiveEnabled()) void syncUnreportedCrashes();
      }
    },

    setOnline(next: boolean): void {
      const previous = online;
      online = next;
      if (previous === next) return;
      if (next) reporter?.notifyOnline();
      emit();
    },

    handleAppStateChange(next: string): void {
      if (next === 'active') {
        if (activeSinceAt !== null || disposed) return;
        activeSinceAt = deps.now();
        if (nextTraceAt !== null && activeSinceAt >= nextTraceAt) void checkDueTrace();
        else scheduleTraceCheck();
        return;
      }
      activeSinceAt = null;
      stopTraceTimer();
      if (next !== 'background' && next !== 'inactive') return;
      if (!reporter || !effectiveEnabled() || reporter.getStatus().pendingCount === 0) return;
      void reporter.flush({ reason: 'drain' }).catch(() => undefined);
    },

    async sendSnapshot(): Promise<DiagnosticActionResult> {
      if (!target) return { kind: 'unconfigured' };
      const current = reporter;
      if (!ready || !current || !effectiveEnabled()) return { kind: 'disabled' };
      return sendSnapshotThroughQueue(current, false);
    },

    async uploadRecord(): Promise<DiagnosticActionResult> {
      if (!target) return { kind: 'unconfigured' };
      const current = reporter;
      if (ready && current && effectiveEnabled()) return sendSnapshotThroughQueue(current, true);
      return uploadOneShot();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      invalidateCrashReads();
      invalidateCrashAcks();
      abortInFlight();
      syncStallMonitor(false);
      unsubscribeReporter?.();
      unsubscribeReporter = null;
      reporter?.dispose();
      listeners.clear();
    },
  };
}

export type MobileStructuredDiagnostics = ReturnType<typeof createMobileStructuredDiagnostics>;
