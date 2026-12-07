import AsyncStorage from "@react-native-async-storage/async-storage";
import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { AppState } from "react-native";
import { mobileDebugLog, setMobileDebugSink } from "./mobileDebugLog";
import { serializeMobileDebugRecord } from "./mobileDebugRecord";
import {
  appendMobileDebugFile,
  clearMobileDebugFiles,
  clearInterruptedDiagnosticUploads,
  copyMobileDebugFiles,
  pruneMobileDebugFiles,
} from "./mobileDebugFiles";
import { getMobileMarkdownRenderMetrics } from "../session/mobileMarkdownRenderMetrics";
import { getMobileMessageWebViewMetrics } from "../session/mobileMessageWebViewMetrics";
import { recordLoopLag, recordUiThreadLag, setJankMetricsEnabled, setRuntimeHealthSource, takeJankMetrics, takeSyncWorkMetrics } from "./jankMetrics";
import { readRuntimeHealthMetrics } from "./runtimeHealth";
import { createUiThreadProbe, createWorkletUiPing, UI_THREAD_STALL_MS } from "./uiThreadProbe";
import {
  MAX_DIAGNOSTIC_EVENTS,
  projectDiagnostic,
  restoreDiagnosticEvents,
  type DiagnosticEvent,
} from "./diagnosticEvents";

const LOOP_LAG_SAMPLE_MS = 250;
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
let debugBatch = "";
let debugBytes = 0;
let dropped = 0;
const MAX_PENDING_BYTES = 512 * 1024;
/** About every 30 s on the 2 s probe, plus immediately after any stall. */
const JANK_METRICS_EVERY_TICKS = 15;

function updateDebugSink(): void {
  setMobileDebugSink(
    enabled
      ? (level, scope, args) => {
          if (scope === "device-link" || scope === "lifecycle")
            recordDiagnostic(...args);
          const line = serializeMobileDebugRecord(level, scope, args);
          const bytes = new TextEncoder().encode(line).byteLength;
          if (debugBytes + bytes > MAX_PENDING_BYTES) {
            dropped++;
            return;
          }
          debugBatch += line;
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

/** Explicitly hydrated, bounded local journal. No upload and no global console interception. */
export function hydrateDiagnostics(): Promise<void> {
  return (hydration ??= (async () => {
    try {
      const raw = await AsyncStorage.getItem(KEY);
      if (raw !== null) {
        if (raw.length > 256_000) throw new Error("oversized diagnostics");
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
      // Read failures cannot silently turn an existing opt-out back on.
      enabled = false;
      override = false;
    }
    ready = true;
    persistedOverride = override;
    persistedCardOpenedAt = cardOpenedAt;
    persistedCardRequestId = cardRequestId;
    persistedAutoCloseAt = autoCloseAt;
    updateDebugSink();
  })());
}

export function diagnosticsEnabled(): boolean {
  return enabled;
}

/** Revalidate before either export or upload; never return mutable journal state. */
export async function diagnosticSnapshot(): Promise<DiagnosticEvent[]> {
  await hydrateDiagnostics();
  return retainedEvents(events);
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

export function flushDiagnostics(): Promise<void> {
  // Keep only the bounded live buffer while a disk write is pending, not a queue of large snapshots.
  if (flushing) return writes.then(flushDiagnostics);
  const retained = retainedEvents(events);
  if (retained.length !== events.length) {
    events = retained;
    dirty = true;
  }
  if (!ready || (!dirty && !debugBatch && !dropped)) return writes;
  const needsSnapshotWrite = dirty;
  dirty = false;
  flushing = true;
  const batch =
    debugBatch +
    (dropped
      ? serializeMobileDebugRecord("warn", "performance", [
          "debug records lost (buffer or storage)",
          { dropped },
        ])
      : "");
  debugBatch = "";
  debugBytes = 0;
  dropped = 0;
  // Snapshot before enqueueing; sequential writes prevent an older flush resurrecting cleared logs.
  const snapshotOverride = override;
  const snapshotOpenedAt = cardOpenedAt;
  const snapshotRequestId = cardRequestId;
  const snapshotCloseAt = autoCloseAt;
  const snapshot = needsSnapshotWrite
    ? JSON.stringify({ enabled: snapshotOverride, events, cardOpenedAt: snapshotOpenedAt, cardRequestId: snapshotRequestId, autoCloseAt: snapshotCloseAt })
    : undefined;
  let snapshotPersisted = !needsSnapshotWrite;
  const pending = writes.then(async () => {
    // File failure must not discard a pending settings/summary write,
    // and debug-file-only ticks must not rewrite the unchanged AsyncStorage snapshot.
    try {
      appendMobileDebugFile(batch);
    } catch (error) {
      // Count records in the failed batch; a settings-only failure did not lose the file contents.
      if (batch) dropped += batch.split("\n").length - 1;
      throw error;
    } finally {
      if (snapshot !== undefined) {
        await AsyncStorage.setItem(KEY, snapshot);
        persistedOverride = snapshotOverride;
        persistedCardOpenedAt = snapshotOpenedAt;
        persistedCardRequestId = snapshotRequestId;
        persistedAutoCloseAt = snapshotCloseAt;
        snapshotPersisted = true;
      }
    }
  });
  writes = pending
    .catch(() => {
      if (!snapshotPersisted) dirty = true;
      // Do not grow an unbounded retry queue when storage is unavailable.
      // A later successful flush explicitly records the gap.
    })
    .finally(() => {
      flushing = false;
    });
  return pending;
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
  // Opt-out stops collection before any storage await; a failed save restores the durable state.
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
    // The switch and probe reflect the last durable preference, including failed opt-outs.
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
  // A storage failure must never extend a time-limited consent to record.
  enabled = false;
  override = false;
  cardOpenedAt = undefined;
  cardRequestId = undefined;
  autoCloseAt = undefined;
  dirty = true;
  // updateDebugSink also notifies all recording state subscribers, before
  // storage I/O; settings and open cards must not show an expired consent.
  updateDebugSink();
  void flushDiagnostics().catch(() => {});
}

export async function clearDiagnostics(): Promise<void> {
  await hydrateDiagnostics();
  events = [];
  debugBatch = "";
  debugBytes = 0;
  dropped = 0;
  dirty = true;
  const cleared = writes.then(clearMobileDebugFiles);
  writes = cleared.catch(() => {});
  await cleared;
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

/** Lifecycle flush plus a low-frequency foreground-only stall probe; no Metro dependency. */
export function startLocalDiagnostics(): () => void {
  if (!clearedInterruptedUploads) {
    clearedInterruptedUploads = true;
    try { clearInterruptedDiagnosticUploads(); } catch { /* Cache housekeeping only. */ }
  }
  // Retention is independent of recording. Reuse the write queue and lifecycle, not a timer.
  const prune = () => {
    writes = writes.then(pruneMobileDebugFiles).catch(() => {});
  };
  prune();
  let stopped = false;
  let state = AppState.currentState;
  let lastTick = performance.now();
  let lastWallTick = Date.now();
  let lifecycleAt = lastTick;
  let lastRenderSnapshot: string | undefined;
  let lastRenderAt = -Infinity;
  let lastLoopSample = lastTick;
  let loopTimer: ReturnType<typeof setInterval> | undefined;
  let uiProbe: ReturnType<typeof createUiThreadProbe> | null = null;
  void hydrateDiagnostics().then(() => {
    if (dirty) void flushDiagnostics().catch(() => {});
    if (!stopped)
      mobileDebugLog("info", "lifecycle", "app started", { appState: state });
  });
  const listener = AppState.addEventListener("change", (next) => {
    if (next === "active") { prune(); expireCardRecording(); }
    state = next;
    lastTick = performance.now();
    lastWallTick = Date.now();
    lifecycleAt = lastTick;
    lastRenderSnapshot = undefined;
    uiProbe?.reset();
    lastLoopSample = lastTick;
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
        // A timer gap alone cannot distinguish busy JS from process suspension.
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
    // Counters cover the interval since the previous line, so a line written
    // right after a stall attributes the work that ran during it.
    ticksSinceJankMetrics += 1;
    if (
      enabled &&
      (stalled || ticksSinceJankMetrics >= JANK_METRICS_EVERY_TICKS)
    ) {
      ticksSinceJankMetrics = 0;
      mobileDebugLog("debug", "performance", "jank metrics", takeJankMetrics());
      mobileDebugLog("debug", "performance", "sync work metrics", takeSyncWorkMetrics());
    }
    void flushDiagnostics().catch(() => {});
  };
  const syncProbe = () => {
    setJankMetricsEnabled(enabled && !stopped);
    if (!enabled || stopped) {
      setRuntimeHealthSource(null);
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      if (loopTimer !== undefined) clearInterval(loopTimer);
      loopTimer = undefined;
      uiProbe = null;
    } else if (timer === undefined) {
      setRuntimeHealthSource(readRuntimeHealthMetrics);
      lastTick = performance.now();
      lastWallTick = Date.now();
      lastRenderSnapshot = undefined;
      timer = setInterval(tick, 2000);
      lastLoopSample = lastTick;
      loopTimer = setInterval(() => {
        const sampledAt = performance.now();
        if (state === "active") recordLoopLag(Math.max(0, sampledAt - lastLoopSample - LOOP_LAG_SAMPLE_MS));
        lastLoopSample = sampledAt;
      }, LOOP_LAG_SAMPLE_MS);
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
