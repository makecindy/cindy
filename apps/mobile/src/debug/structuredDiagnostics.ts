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
  resetMobileHealthThrottle,
} from './structuredDiagnosticEvents';
import {
  coalesceNativeCrashRecords,
  isStrongerNativeCrashEvidence,
  type StoredCrashDiagnosticsSnapshot,
} from './nativeCrashDiagnostics';
import type { JsStallContext } from './runtimePressure';

export const STRUCTURED_DIAGNOSTIC_FETCH_TIMEOUT_MS = 20_000;
const MAX_REMEMBERED_UPLOAD_CODES = 8;
const MAX_SNAPSHOT_FLUSH_ATTEMPTS = 4;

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
  let syncedCrashEpoch = -1;
  let crashSyncInFlight: Promise<void> | null = null;
  let oneShotInFlight = false;
  const crashInvalidationWaiters = new Set<() => void>();
  const pendingCrashAckByEventKey = new Map<string, { kind: 'native' | 'js'; ids: string[] }>();
  let state: AutoDiagnosticsState = snapshotState();

  function crashEventKey({ code, ts, meta }: StructuredDiagnosticEventInput): string {
    const id = (meta as { code?: unknown } | undefined)?.code;
    if (typeof code === 'string' && code.startsWith('NATIVE_') && typeof id === 'string') return id;
    return `${typeof code === 'string' ? code : ''}:${typeof ts === 'number' ? ts : ''}`;
  }

  function isStoredCrashEvent(event: StructuredDiagnosticEventInput): boolean {
    return (
      typeof event.code === 'string' &&
      (event.code.startsWith('NATIVE_') ||
        event.code === 'JS_LAUNCH_RENDER_ERROR' ||
        event.code === 'JS_LAUNCH_UNCAUGHT_ERROR')
    );
  }

  function resetInSessionCrashTracking(): void {
    pendingCrashAckByEventKey.clear();
  }

  function waitForCrashEpochChange(epoch: number): Promise<void> {
    if (epoch !== crashEpoch || disposed) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        crashInvalidationWaiters.delete(wake);
        resolve();
      };
      crashInvalidationWaiters.add(wake);
    });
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
      const epoch = crashEpoch;
      const batchAckEntries: Array<{ key: string; kind: 'native' | 'js'; ids: string[] }> = [];
      if (pendingCrashAckByEventKey.size > 0) {
        for (const event of batch.events) {
          const key = crashEventKey(event);
          const tracked = pendingCrashAckByEventKey.get(key);
          if (!tracked) continue;
          batchAckEntries.push({ key, kind: tracked.kind, ids: [...tracked.ids] });
        }
      }
      const result = await baseSendBatch(batch);
      if (!result.ok || batchAckEntries.length === 0) return result;
      if (disposed || epoch !== crashEpoch || !effectiveEnabled()) return result;
      if (!await canCollectCrashes(epoch)) return result;
      if (disposed || epoch !== crashEpoch || !effectiveEnabled()) return result;
      const nativeIds: string[] = [];
      const jsIds: string[] = [];
      for (const entry of batchAckEntries) {
        const current = pendingCrashAckByEventKey.get(entry.key);
        if (!current || current.kind !== entry.kind) continue;
        const ackedSet = new Set(entry.ids);
        const remaining = current.ids.filter((id) => !ackedSet.has(id));
        if (remaining.length === 0) pendingCrashAckByEventKey.delete(entry.key);
        else pendingCrashAckByEventKey.set(entry.key, { kind: current.kind, ids: remaining });
        if (entry.kind === 'native') nativeIds.push(...entry.ids);
        else jsIds.push(...entry.ids);
      }
      if ((nativeIds.length > 0 || jsIds.length > 0) && deps.acknowledgeStoredCrashes) {
        try {
          await deps.acknowledgeStoredCrashes({ nativeIds, jsIds });
        } catch {
        }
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
      beforeFlush: async () => {
        if (!deps.readStoredCrashes) return true;
        const current = reporter;
        if (!current || disposed || !effectiveEnabled()) return false;
        if (syncedCrashEpoch === crashEpoch) return true;
        if (!current.peekQueue().some((entry) => isStoredCrashEvent(entry.event))) return true;
        const epoch = crashEpoch;
        await Promise.race([syncUnreportedCrashes(), waitForCrashEpochChange(epoch)]);
        return !disposed && epoch === crashEpoch && effectiveEnabled();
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

  async function safeReadStoredCrashes(): Promise<{ snapshot: StoredCrashDiagnosticsSnapshot; ok: boolean }> {
    if (!deps.readStoredCrashes) return { snapshot: { nativeCrashes: [], launchJsCrashes: [] }, ok: true };
    try {
      const result = await deps.readStoredCrashes();
      return {
        snapshot: {
          nativeCrashes: Array.isArray(result?.nativeCrashes) ? result.nativeCrashes : [],
          launchJsCrashes: Array.isArray(result?.launchJsCrashes) ? result.launchJsCrashes : [],
        },
        ok: true,
      };
    } catch {
      return { snapshot: { nativeCrashes: [], launchJsCrashes: [] }, ok: false };
    }
  }

  function invalidateCrashReads(): void {
    crashEpoch++;
    syncedCrashEpoch = -1;
    crashSyncInFlight = null;
    for (const wake of [...crashInvalidationWaiters]) wake();
  }

  async function canCollectCrashes(epoch: number): Promise<boolean> {
    try {
      return await deps.readUploadPermission() === 'allowed' && epoch === crashEpoch && !disposed;
    } catch {
      return false;
    }
  }

  function reconcileQueuedNativeCrashes(
    current: StructuredDiagnosticsReporter,
    coalescedNative: ReturnType<typeof coalesceNativeCrashRecords>,
    now: number,
  ): void {
    const queue = current.peekQueue();
    if (queue.length === 0) return;
    const manualSnapshotSessions = new Set(
      queue
        .filter((entry) => entry.event.category === 'manual-snapshot')
        .map((entry) => entry.clientSessionId),
    );
    const primaryById = new Map(coalescedNative.records.map((record) => [record.id, record] as const));
    const primaryByFoldedId = new Map<string, (typeof coalescedNative.records)[number]>();
    for (const record of coalescedNative.records) {
      for (const foldedId of coalescedNative.foldedIdsByRecordId.get(record.id) ?? []) {
        primaryByFoldedId.set(foldedId, record);
      }
    }
    const presentPrimaryIds = new Set(
      queue
        .map((entry) => crashEventKey(entry.event))
        .filter((key) => primaryById.has(key)),
    );
    const inputByPrimaryId = new Map<string, StructuredDiagnosticEventInput>();
    const diagnosticFor = (record: (typeof coalescedNative.records)[number]): StructuredDiagnosticEventInput => {
      let cached = inputByPrimaryId.get(record.id);
      if (!cached) {
        cached = buildNativeCrashDiagnostic(record, now);
        inputByPrimaryId.set(record.id, cached);
      }
      return cached;
    };

    current.reconcileQueue((entry) => {
      if (!entry.event.code?.startsWith('NATIVE_')) return undefined;
      const key = crashEventKey(entry.event);
      const foldedPrimary = primaryByFoldedId.get(key);
      if (foldedPrimary) {
        if (foldedPrimary.autoReported) return null;
        if (presentPrimaryIds.has(foldedPrimary.id)) return null;
        presentPrimaryIds.add(foldedPrimary.id);
        return diagnosticFor(foldedPrimary);
      }
      const primary = primaryById.get(key);
      if (!primary) return undefined;
      if (primary.autoReported && !manualSnapshotSessions.has(entry.clientSessionId)) return null;
      const candidate = diagnosticFor(primary);
      const candidateEvidence = {
        kind: (candidate.meta as { kind?: unknown } | undefined)?.kind,
        stack: typeof candidate.stack === 'string' ? candidate.stack : undefined,
      };
      const queuedEvidence = {
        kind: entry.event.meta?.kind,
        stack: entry.event.stack,
      };
      if (isStrongerNativeCrashEvidence(candidateEvidence, queuedEvidence)) return candidate;
      return undefined;
    });
  }

  function syncUnreportedCrashes(): Promise<void> {
    if (disposed || !ready || !effectiveEnabled() || !reporter || !deps.readStoredCrashes) {
      return Promise.resolve();
    }
    if (crashSyncInFlight) return crashSyncInFlight;
    const epoch = crashEpoch;
    const current = reporter;
    const task = (async () => {
      if (!await canCollectCrashes(epoch)) return;
      const [readResult] = await Promise.all([safeReadStoredCrashes(), current.start()]);
      if (!await canCollectCrashes(epoch)) return;
      if (disposed || !ready || !effectiveEnabled() || !reporter) return;
      const stored = readResult.snapshot;
      const now = deps.now();
      const coalescedNative = coalesceNativeCrashRecords(stored.nativeCrashes);
      reconcileQueuedNativeCrashes(current, coalescedNative, now);
      const queuedKeys = new Set(
        current.peekQueue().map((entry) => crashEventKey(entry.event)),
      );
      for (const record of coalescedNative.records) {
        if (record.autoReported) continue;
        const input = buildNativeCrashDiagnostic(record, now);
        const key = crashEventKey(input);
        if (queuedKeys.has(key) || current.record(input)) {
          const existing = pendingCrashAckByEventKey.get(key);
          const ids = new Set(existing?.kind === 'native' ? existing.ids : []);
          ids.add(record.id);
          for (const duplicateId of coalescedNative.duplicateIdsByRecordId.get(record.id) ?? []) {
            ids.add(duplicateId);
          }
          pendingCrashAckByEventKey.set(key, { kind: 'native', ids: [...ids] });
          queuedKeys.add(key);
        }
      }
      for (const record of stored.launchJsCrashes) {
        if (record.autoReported) continue;
        const input = buildLaunchJsCrashDiagnostic(record, now);
        const key = crashEventKey(input);
        if (queuedKeys.has(key) || current.record(input)) {
          pendingCrashAckByEventKey.set(key, { kind: 'js', ids: [record.id] });
          queuedKeys.add(key);
        }
      }
      if (readResult.ok) syncedCrashEpoch = epoch;
      if (
        coalescedNative.alreadyReportedDuplicateIds.length > 0 &&
        deps.acknowledgeStoredCrashes &&
        epoch === crashEpoch &&
        !disposed
      ) {
        try {
          await deps.acknowledgeStoredCrashes({ nativeIds: coalescedNative.alreadyReportedDuplicateIds });
        } catch {
        }
      }
    })();
    const tracked: Promise<void> = task.finally(() => {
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
      resetMobileHealthThrottle();
      resetInSessionCrashTracking();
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
      const { snapshot: stored } = await safeReadStoredCrashes();
      if (disposed || epoch !== crashEpoch) return { kind: 'failed' };
      const crashEvents = [
        ...coalesceNativeCrashRecords(stored.nativeCrashes).records.map((record) => buildNativeCrashDiagnostic(record, now)),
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
    await syncUnreportedCrashes();
    if (disposed || epoch !== crashEpoch || !effectiveEnabled()) return { kind: 'disabled' };
    if (includeStoredCrashes && await canCollectCrashes(epoch)) {
      const { snapshot: stored } = await safeReadStoredCrashes();
      if (!await canCollectCrashes(epoch)) return { kind: 'consent-unknown' };
      if (disposed || !effectiveEnabled()) return { kind: 'disabled' };
      const now = deps.now();
      const coalescedNative = coalesceNativeCrashRecords(stored.nativeCrashes);
      reconcileQueuedNativeCrashes(current, coalescedNative, now);
      const queuedKeys = new Set(
        current.peekQueue().map((entry) => crashEventKey(entry.event)),
      );
      const inputs = [
        ...coalescedNative.records.map((record) => buildNativeCrashDiagnostic(record, now)),
        ...stored.launchJsCrashes.map((record) => buildLaunchJsCrashDiagnostic(record, now)),
      ];
      for (const input of inputs) {
        const key = crashEventKey(input);
        if (!queuedKeys.has(key)) {
          current.record(input);
          queuedKeys.add(key);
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
        abortInFlight();
        resetInSessionCrashTracking();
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
        abortInFlight();
        resetInSessionCrashTracking();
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
      if (next === 'active') activeSinceAt ??= deps.now();
      else activeSinceAt = null;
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
      abortInFlight();
      resetInSessionCrashTracking();
      syncStallMonitor(false);
      unsubscribeReporter?.();
      unsubscribeReporter = null;
      reporter?.dispose();
      listeners.clear();
    },
  };
}

export type MobileStructuredDiagnostics = ReturnType<typeof createMobileStructuredDiagnostics>;
