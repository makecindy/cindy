import AsyncStorage from "@react-native-async-storage/async-storage";
import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { AppState } from "react-native";
import { getEffectiveAppState, subscribeAppForegroundState } from "../platform/appForegroundState";
import { mobileDebugLog, setMobileDebugSink } from "./mobileDebugLog";
import { startHoldToTalkDiagnostics } from "./holdToTalkDiagnostics";
import { serializeMobileDebugRecord } from "./mobileDebugRecord";
import { startLocalStallWork } from "./stallWork";
import {
  appendMobileDebugFile,
  clearMobileDebugFiles,
  clearInterruptedDiagnosticUploads,
  copyMobileDebugFiles,
  pruneMobileDebugFiles,
} from "./mobileDebugFiles";
import { getMobileMarkdownRenderMetrics } from "../session/mobileMarkdownRenderMetrics";
import { getMobileMessageWebViewMetrics } from "../session/mobileMessageWebViewMetrics";
import { recordLoopLag, recordUiThreadLag, setJankMetricsEnabled, setRuntimeHealthSource, takeJankMetrics, takeLoopWork, takeSyncWorkMetrics } from "./jankMetrics";
import { readGcTotals, readRuntimeHealthMetrics } from "./runtimeHealth";
import { createUiThreadProbe, createWorkletUiPing, UI_THREAD_STALL_MS } from "./uiThreadProbe";
import {
  JS_ERROR_FRAME_KEYS,
  MAX_DIAGNOSTIC_EVENTS,
  projectDiagnostic,
  restoreDiagnosticEvents,
  type DiagnosticEvent,
} from "./diagnosticEvents";
import {
  type LaunchJsCrashRecord,
  type NativeCrashRecord,
  clearStoredCrashDiagnostics,
  readStoredCrashDiagnostics,
} from "./nativeCrashDiagnostics";

const LOOP_LAG_SAMPLE_MS = 250;
const LOOP_STALL_MS = 500;
const KEY = "cindy.mobile.localDiagnostics.v1";
const DEFAULT_ENABLED = process.env.EXPO_PUBLIC_CINDY_DIAGNOSTICS === "1";
let enabled = false;
let override: boolean | undefined;
let persistedOverride: boolean | undefined;
let cardOpenedAt: number | undefined;
let cardRequestId: string | undefined;
let autoCloseAt: number | undefined;
let persistedCardOpenedAt: number | undefined;
let persistedCardRequestId: string | undefined;
let persistedAutoCloseAt: number | undefined;
const recordingListeners = new Set<() => void>();
let events: DiagnosticEvent[] = [];
let hydration: Promise<void> | undefined;
let ready = false;
let dirty = false;
let writes = Promise.resolve();
let flushing = false;
let sharing = false;
let clearedInterruptedUploads = false;
let debugBatch: string[] = [];
let debugBytes = 0;
let dropped = 0;
const MAX_SNAPSHOT_CHARS = 256_000;
const MAX_PENDING_BYTES = 512 * 1024;
const JANK_METRICS_EVERY_TICKS = 15;
const SNAPSHOT_PERSIST_INTERVAL_MS = 30_000;
let lastSnapshotPersistAt = -Infinity;

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function updateDebugSink(): void {
  setMobileDebugSink(
    enabled
      ? (level, scope, args) => {
          if (scope === "device-link" || scope === "lifecycle")
            recordDiagnostic(...args);
          const line = serializeMobileDebugRecord(level, scope, args);
          const bytes = utf8ByteLength(line);
          if (debugBytes + bytes > MAX_PENDING_BYTES) {
            dropped++;
            return;
          }
          debugBatch.push(line);
          debugBytes += bytes;
        }
      : undefined,
  );
  for (const listener of recordingListeners) listener();
}

function retainedEvents(value: unknown): DiagnosticEvent[] {
  const now = Date.now();
  return restoreDiagnosticEvents(value).filter(
    (event) => event.at >= now - 7 * 24 * 60 * 60 * 1000 && event.at <= now,
  );
}

export function hydrateDiagnostics(): Promise<void> {
  return (hydration ??= (async () => {
    try {
      const raw = await AsyncStorage.getItem(KEY);
      if (raw !== null) {
        if (raw.length > MAX_SNAPSHOT_CHARS) throw new Error("oversized diagnostics");
        const saved = JSON.parse(raw);
        if (
          !saved ||
          typeof saved !== "object" ||
          Array.isArray(saved) ||
          (saved.enabled !== undefined && typeof saved.enabled !== "boolean")
        )
          throw new Error("invalid diagnostics");
        cardRequestId = typeof saved.cardRequestId === "string" ? saved.cardRequestId : undefined;
        cardOpenedAt = typeof saved.cardOpenedAt === "number" && Number.isFinite(saved.cardOpenedAt) ? saved.cardOpenedAt : undefined;
        autoCloseAt = typeof saved.autoCloseAt === "number" && Number.isFinite(saved.autoCloseAt) ? saved.autoCloseAt : undefined;
        override =
          typeof saved.enabled === "boolean" ? saved.enabled : undefined;
        events = retainedEvents(saved.events);
        dirty =
          Array.isArray(saved.events) && saved.events.length !== events.length;
      }
      if (autoCloseAt !== undefined && autoCloseAt <= Date.now()) {
        override = false;
        cardOpenedAt = undefined;
        cardRequestId = undefined;
        autoCloseAt = undefined;
        dirty = true;
      }
      enabled = override ?? DEFAULT_ENABLED;
    } catch {
      enabled = false;
      override = false;
    }
    ready = true;
    persistedOverride = override;
    persistedCardOpenedAt = cardOpenedAt;
    persistedCardRequestId = cardRequestId;
    persistedAutoCloseAt = autoCloseAt;
    lastSnapshotPersistAt = Date.now();
    updateDebugSink();
  })());
}

export function diagnosticsEnabled(): boolean {
  return enabled;
}

function projectNativeCrash(crash: NativeCrashRecord): DiagnosticEvent | null {
  return projectDiagnostic(["native crash", {
    exitId: crash.id,
    source: crash.source,
    reason: crash.reason,
    status: crash.status,
    foreground: crash.foreground,
    errorName: crash.exceptionClass,
    sizeBucket: crash.pssBucket,
    thread: crash.threadName,
    trace: crash.detailTrace,
    scene: crash.scene,
    origin: crash.origin,
    work: crash.work,
    anr: crash.anr,
    resource: crash.resource,
    processClass: crash.processClass,
    summaryMs: crash.summaryMs,
  }], crash.timestampMs);
}

function launchJsCrashFields(crash: LaunchJsCrashRecord): Record<string, number | string> {
  return {
    kind: crash.kind,
    name: crash.name,
    stage: crash.stage === "runtime" ? "runtime" : "launch",
    ...(crash.component ? { component: crash.component } : {}),
    ...(crash.reason ? { reason: crash.reason } : {}),
    ...(crash.source ? { source: crash.source } : {}),
    ...Object.fromEntries(JS_ERROR_FRAME_KEYS.flatMap(key => {
      const value = crash[key];
      return value === undefined ? [] : [[key, value] as const];
    })),
  };
}

async function storedCrashDiagnosticEvents(): Promise<DiagnosticEvent[]> {
  try {
    const stored = await readStoredCrashDiagnostics();
    const projected: DiagnosticEvent[] = [];
    for (const crash of stored.nativeCrashes) {
      const event = projectNativeCrash(crash);
      if (event) projected.push(event);
    }
    for (const crash of stored.launchJsCrashes) {
      const event = projectDiagnostic(["js error", launchJsCrashFields(crash)], crash.timestampMs);
      if (event) projected.push(event);
    }
    return projected;
  } catch {
    return [];
  }
}

function diagnosticEventKey(item: DiagnosticEvent): string {
  if (item.event === "native crash" && item.fields.exitId) return String(item.fields.exitId);
  return `${item.at}:${item.event}:${String(item.fields.reason ?? item.fields.name ?? "")}`;
}

export async function diagnosticSnapshot(): Promise<DiagnosticEvent[]> {
  await hydrateDiagnostics();
  const base = retainedEvents(events);
  const crashes = await storedCrashDiagnosticEvents();
  if (crashes.length === 0) return base;
  const seen = new Set(base.map(diagnosticEventKey));
  const uniqueCrashes: DiagnosticEvent[] = [];
  for (const crash of crashes) {
    const key = diagnosticEventKey(crash);
    if (!seen.has(key)) {
      seen.add(key);
      uniqueCrashes.push(crash);
    }
  }
  const baseBudget = Math.max(0, MAX_DIAGNOSTIC_EVENTS - uniqueCrashes.length);
  const merged = [...base.slice(-baseBudget), ...uniqueCrashes];
  merged.sort((a, b) => a.at - b.at);
  return merged.slice(-MAX_DIAGNOSTIC_EVENTS);
}

export function recordDiagnostic(...args: unknown[]): void {
  if (!ready || !enabled) return;
  const event = projectDiagnostic(args);
  if (!event) return;
  events.push(event);
  if (events.length > MAX_DIAGNOSTIC_EVENTS)
    events.splice(0, events.length - MAX_DIAGNOSTIC_EVENTS);
  dirty = true;
}

function serializeSnapshot(settings: Record<string, unknown>): string {
  const snapshot = JSON.stringify({ ...settings, events });
  let excess = snapshot.length - MAX_SNAPSHOT_CHARS;
  if (excess <= 0) return snapshot;
  let evicted = 0;
  while (excess > 0 && evicted < events.length) {
    excess -= JSON.stringify(events[evicted]).length + 1;
    evicted += 1;
  }
  events.splice(0, evicted);
  return JSON.stringify({ ...settings, events });
}

function flushDiagnosticsInternal(forceSnapshot: boolean): Promise<void> {
  if (flushing) return writes.then(() => flushDiagnosticsInternal(forceSnapshot));
  const retained = retainedEvents(events);
  if (retained.length !== events.length) {
    events = retained;
    dirty = true;
  }
  const now = Date.now();
  const metadataDirty =
    override !== persistedOverride ||
    cardOpenedAt !== persistedCardOpenedAt ||
    cardRequestId !== persistedCardRequestId ||
    autoCloseAt !== persistedAutoCloseAt;
  const snapshotDue =
    now < lastSnapshotPersistAt ||
    now - lastSnapshotPersistAt >= SNAPSHOT_PERSIST_INTERVAL_MS;
  const needsSnapshotWrite =
    dirty && (forceSnapshot || metadataDirty || snapshotDue);
  if (!ready || (!needsSnapshotWrite && debugBatch.length === 0 && !dropped)) return writes;
  if (needsSnapshotWrite) dirty = false;
  flushing = true;
  const batch =
    (debugBatch.length > 0 ? debugBatch.join("") : "") +
    (dropped
      ? serializeMobileDebugRecord("warn", "performance", [
          "debug records lost (buffer or storage)",
          { dropped },
        ])
      : "");
  debugBatch = [];
  debugBytes = 0;
  dropped = 0;
  const snapshotOverride = override;
  const snapshotOpenedAt = cardOpenedAt;
  const snapshotRequestId = cardRequestId;
  const snapshotCloseAt = autoCloseAt;
  const snapshot = needsSnapshotWrite
    ? serializeSnapshot({ enabled: snapshotOverride, cardOpenedAt: snapshotOpenedAt, cardRequestId: snapshotRequestId, autoCloseAt: snapshotCloseAt })
    : undefined;
  let snapshotPersisted = !needsSnapshotWrite;
  const pending = writes.then(async () => {
    try {
      appendMobileDebugFile(batch);
    } catch (error) {
      if (batch) dropped += batch.split("\n").length - 1;
      throw error;
    } finally {
      if (snapshot !== undefined) {
        await AsyncStorage.setItem(KEY, snapshot);
        persistedOverride = snapshotOverride;
        persistedCardOpenedAt = snapshotOpenedAt;
        persistedCardRequestId = snapshotRequestId;
        persistedAutoCloseAt = snapshotCloseAt;
        lastSnapshotPersistAt = Date.now();
        snapshotPersisted = true;
      }
    }
  });
  writes = pending
    .catch(() => {
      if (!snapshotPersisted) dirty = true;
    })
    .finally(() => {
      flushing = false;
    });
  return pending;
}

export function flushDiagnostics(): Promise<void> {
  return flushDiagnosticsInternal(true);
}

export function diagnosticCardOpenedAt(requestId: string): number | undefined {
  return cardRequestId === requestId ? cardOpenedAt : undefined;
}

export function subscribeDiagnosticsRecording(listener: () => void): () => void {
  recordingListeners.add(listener);
  return () => { recordingListeners.delete(listener); };
}

export async function setDiagnosticsEnabled(value: boolean, card?: { autoClose: boolean; requestId: string }): Promise<void> {
  if (!ready) await hydrateDiagnostics();
  if (card && (enabled || override === true)) return;
  if (!value) {
    enabled = false;
    updateDebugSink();
  }
  override = value;
  cardOpenedAt = value && card ? Date.now() : undefined;
  cardRequestId = value ? card?.requestId : undefined;
  autoCloseAt = cardOpenedAt !== undefined && card?.autoClose ? cardOpenedAt + 24 * 60 * 60 * 1000 : undefined;
  dirty = true;
  try {
    await flushDiagnostics();
  } finally {
    override = persistedOverride;
    cardOpenedAt = persistedCardOpenedAt;
    cardRequestId = persistedCardRequestId;
    autoCloseAt = persistedAutoCloseAt;
    enabled = override ?? DEFAULT_ENABLED;
    updateDebugSink();
  }
  if (value)
    mobileDebugLog("info", "lifecycle", "debug recording enabled", {
      appState: AppState.currentState,
    });
}

function expireCardRecording(): void {
  if (autoCloseAt === undefined || Date.now() < autoCloseAt) return;
  enabled = false;
  override = false;
  cardOpenedAt = undefined;
  cardRequestId = undefined;
  autoCloseAt = undefined;
  dirty = true;
  updateDebugSink();
  void flushDiagnostics().catch(() => {});
}

export async function clearDiagnostics(): Promise<void> {
  await hydrateDiagnostics();
  events = [];
  debugBatch = [];
  debugBytes = 0;
  dropped = 0;
  dirty = true;
  const cleared = writes.then(clearMobileDebugFiles);
  writes = cleared.catch(() => {});
  await cleared;
  await clearStoredCrashDiagnostics();
  await flushDiagnostics();
}

export async function exportDiagnostics(): Promise<void> {
  if (sharing) return;
  sharing = true;
  let file: File | undefined;
  try {
    await hydrateDiagnostics();
    await flushDiagnostics();
    if (!(await Sharing.isAvailableAsync()))
      throw new Error("sharing unavailable");
    file = new File(Paths.cache, `cindy-mobile-debug-${Date.now()}.ndjson`);
    copyMobileDebugFiles(file);
    if (typeof file.writeSync === "function") {
      const stored = await readStoredCrashDiagnostics();
      for (const crash of stored.nativeCrashes) {
        const event = projectNativeCrash(crash);
        if (!event) continue;
        const line = serializeMobileDebugRecord("error", "lifecycle", [event.event, event.fields], event.at);
        file.writeSync(line, { append: true });
      }
      for (const crash of stored.launchJsCrashes) {
        const line = serializeMobileDebugRecord(
          "error",
          "lifecycle",
          ["js error", launchJsCrashFields(crash)],
          crash.timestampMs,
        );
        file.writeSync(line, { append: true });
      }
    }
    await Sharing.shareAsync(file.uri, {
      mimeType: "text/plain",
      UTI: "public.plain-text",
    });
  } finally {
    try {
      if (file?.exists) file.delete();
    } finally {
      sharing = false;
    }
  }
}

export function startLocalDiagnostics(): () => void {
  if (!clearedInterruptedUploads) {
    clearedInterruptedUploads = true;
    try { clearInterruptedDiagnosticUploads(); } catch { }
  }
  const prune = () => {
    writes = writes.then(pruneMobileDebugFiles).catch(() => {});
  };
  prune();
  let stopped = false;
  let state = getEffectiveAppState();
  let lastTick = performance.now();
  let lastWallTick = Date.now();
  let lifecycleAt = lastTick;
  let lastRenderSnapshot: string | undefined;
  let lastRenderAt = -Infinity;
  let lastLoopSample = lastTick;
  let loopTimer: ReturnType<typeof setInterval> | undefined;
  let localStallWork: ReturnType<typeof startLocalStallWork> | undefined;
  let stopHoldDiagnostics: (() => void) | undefined;
  let uiProbe: ReturnType<typeof createUiThreadProbe> | null = null;
  void hydrateDiagnostics().then(() => {
    if (dirty) void flushDiagnostics().catch(() => {});
    if (!stopped)
      mobileDebugLog("info", "lifecycle", "app started", { appState: state });
  });
  const listener = subscribeAppForegroundState((next) => {
    if (next === "active") { prune(); expireCardRecording(); }
    state = next;
    lastTick = performance.now();
    lastWallTick = Date.now();
    lifecycleAt = lastTick;
    lastRenderSnapshot = undefined;
    uiProbe?.reset();
    syncLoopSampler();
    mobileDebugLog("info", "lifecycle", `app ${next}`);
    void flushDiagnostics().catch(() => {});
  });
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticksSinceJankMetrics = 0;
  const tick = () => {
    expireCardRecording();
    const now = performance.now();
    const stalled = state === "active" && now - lastTick > 3000;
    if (stalled)
      mobileDebugLog("warn", "lifecycle", "js stall", {
        elapsedMs: now - lastTick - 2000,
        wallElapsedMs: Math.max(0, Date.now() - lastWallTick - 2000),
        lifecycleElapsedMs: Math.max(0, now - lifecycleAt),
      });
    lastTick = now;
    lastWallTick = Date.now();
    if (state === "active") uiProbe?.sample();
    if (enabled) {
      const metrics = {
        markdown: getMobileMarkdownRenderMetrics(),
        webViews: getMobileMessageWebViewMetrics(),
      };
      const snapshot = JSON.stringify(metrics);
      if (stalled || snapshot !== lastRenderSnapshot || now - lastRenderAt >= 30_000) {
        mobileDebugLog("debug", "performance", "render metrics", metrics);
        lastRenderSnapshot = snapshot;
        lastRenderAt = now;
      }
    }
    ticksSinceJankMetrics += 1;
    if (
      enabled &&
      (stalled || ticksSinceJankMetrics >= JANK_METRICS_EVERY_TICKS)
    ) {
      ticksSinceJankMetrics = 0;
      mobileDebugLog("debug", "performance", "jank metrics", takeJankMetrics());
      mobileDebugLog("debug", "performance", "sync work metrics", takeSyncWorkMetrics());
    }
    void flushDiagnosticsInternal(false).catch(() => {});
  };
  const stopLoopSampler = () => {
    if (loopTimer !== undefined) clearInterval(loopTimer);
    loopTimer = undefined;
    localStallWork?.stop();
    localStallWork = undefined;
  };
  const syncLoopSampler = () => {
    if (state !== "active" || timer === undefined) {
      stopLoopSampler();
      return;
    }
    lastLoopSample = performance.now();
    localStallWork?.stop();
    localStallWork = startLocalStallWork(() => performance.now());
    if (loopTimer !== undefined) return;
    loopTimer = setInterval(() => {
      const sampledAt = performance.now();
      const lagMs = Math.max(0, sampledAt - lastLoopSample - LOOP_LAG_SAMPLE_MS);
      recordLoopLag(lagMs);
      const work = takeLoopWork(readGcTotals(), getMobileMarkdownRenderMetrics().renderItemRebuildCount);
      const stalled = lagMs >= LOOP_STALL_MS;
      const phase = localStallWork?.takePhase(stalled);
      if (stalled) {
        mobileDebugLog("warn", "performance", "loop stall", { lagMs: Math.round(lagMs), ...work, ...phase });
      }
      lastLoopSample = sampledAt;
    }, LOOP_LAG_SAMPLE_MS);
  };
  const syncProbe = () => {
    setJankMetricsEnabled(enabled && !stopped);
    if (!enabled || stopped) {
      stopHoldDiagnostics?.();
      stopHoldDiagnostics = undefined;
      setRuntimeHealthSource(null);
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      stopLoopSampler();
      uiProbe = null;
    } else if (timer === undefined) {
      stopHoldDiagnostics = startHoldToTalkDiagnostics();
      setRuntimeHealthSource(readRuntimeHealthMetrics);
      lastTick = performance.now();
      lastWallTick = Date.now();
      lastRenderSnapshot = undefined;
      timer = setInterval(tick, 2000);
      syncLoopSampler();
      const ping = createWorkletUiPing();
      uiProbe = ping && createUiThreadProbe({
        ping,
        onLag: (lagMs) => {
          recordUiThreadLag(lagMs);
          if (lagMs >= UI_THREAD_STALL_MS) mobileDebugLog("warn", "lifecycle", "ui thread stall", { lagMs });
        },
        onUnanswered: (pendingMs) => {
          mobileDebugLog("warn", "lifecycle", "ui thread ping unanswered", { pendingMs });
        },
      });
    }
  };
  recordingListeners.add(syncProbe);
  syncProbe();
  return () => {
    stopped = true;
    listener.remove();
    recordingListeners.delete(syncProbe);
    syncProbe();
    void flushDiagnostics().catch(() => {});
  };
}
