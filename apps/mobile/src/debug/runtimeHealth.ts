import type { DeviceThermalState, JsHeapSnapshot, RuntimeHealthMetrics } from "./jankMetrics";
import { getMountedMobileMessageWebViewCount } from "../session/mobileMessageWebViewMetrics";

export interface MobileHistoryViewDiagnostics {
  historyConsumerCount: number;
  historyMessageCount?: number;
}

export interface MobileRuntimeDiagnostics {
  heapMiBTotal?: number;
  heapSizeMiBTotal?: number;
  externalMiBTotal?: number;
  gcCount?: number;
  historyMessageCount?: number;
  historyConsumerCount?: number;
  storeSubscriberCount?: number;
  mountedWebViewCount?: number;
}

type HistoryViewDiagnosticsSource = (options: { includeMessageCount: boolean }) => MobileHistoryViewDiagnostics;
type SessionStoreSubscriberCountSource = () => number;

let historyViewDiagnosticsSource: HistoryViewDiagnosticsSource | null = null;
let sessionStoreSubscriberCountSource: SessionStoreSubscriberCountSource | null = null;

export function setHistoryViewDiagnosticsSource(
  source: HistoryViewDiagnosticsSource | null,
): void {
  historyViewDiagnosticsSource = source;
}

export function setSessionStoreSubscriberCountSource(
  source: SessionStoreSubscriberCountSource | null,
): void {
  sessionStoreSubscriberCountSource = source;
}

interface HermesStats {
  js_allocatedBytes?: unknown;
  js_heapSize?: unknown;
  js_numGCs?: unknown;
  js_externalBytes?: unknown;
}

export interface RuntimeHealthGlobals {
  HermesInternal?: {
    getInstrumentedStats?: () => HermesStats | null | undefined;
  };
  performance?: {
    memory?: {
      usedJSHeapSize?: unknown;
      totalJSHeapSize?: unknown;
    };
  };
}

const BYTES_PER_MB = 1024 * 1024;
const roundMb = (bytes: number) => Math.round((bytes / BYTES_PER_MB) * 10) / 10;

let cachedThermalReader: (() => DeviceThermalState | null) | null | undefined;

function getNativeThermalReader(): (() => DeviceThermalState | null) | null {
  if (cachedThermalReader !== undefined) return cachedThermalReader;
  try {
    const mod = require("../../modules/cindy-remote-presentation/src") as {
      readNativeThermalState?: () => DeviceThermalState | null;
    };
    cachedThermalReader = typeof mod.readNativeThermalState === "function"
      ? mod.readNativeThermalState
      : null;
  } catch {
    cachedThermalReader = null;
  }
  return cachedThermalReader;
}

export function readJsHeapSnapshot(
  runtime: RuntimeHealthGlobals = globalThis as RuntimeHealthGlobals,
): JsHeapSnapshot | null {
  try {
    const stats = runtime.HermesInternal?.getInstrumentedStats?.();
    if (stats && typeof stats === "object") {
      const allocated =
        typeof stats.js_allocatedBytes === "number"
        && Number.isFinite(stats.js_allocatedBytes)
        && stats.js_allocatedBytes >= 0
          ? stats.js_allocatedBytes
          : null;
      const heap =
        typeof stats.js_heapSize === "number"
        && Number.isFinite(stats.js_heapSize)
        && stats.js_heapSize >= 0
          ? stats.js_heapSize
          : null;
      if (allocated !== null && heap !== null) {
        const gcCount =
          typeof stats.js_numGCs === "number"
          && Number.isFinite(stats.js_numGCs)
          && stats.js_numGCs >= 0
            ? Math.round(stats.js_numGCs)
            : undefined;
        const externalMb =
          typeof stats.js_externalBytes === "number"
          && Number.isFinite(stats.js_externalBytes)
          && stats.js_externalBytes >= 0
            ? roundMb(stats.js_externalBytes)
            : undefined;
        return {
          usedMb: roundMb(allocated),
          heapMb: roundMb(heap),
          ...(gcCount !== undefined ? { gcCount } : {}),
          ...(externalMb !== undefined ? { externalMb } : {}),
        };
      }
    }
  } catch {
  }
  try {
    const mem = runtime.performance?.memory;
    if (
      mem
      && typeof mem.usedJSHeapSize === "number"
      && Number.isFinite(mem.usedJSHeapSize)
      && mem.usedJSHeapSize >= 0
      && typeof mem.totalJSHeapSize === "number"
      && Number.isFinite(mem.totalJSHeapSize)
      && mem.totalJSHeapSize >= 0
    ) {
      return {
        usedMb: roundMb(mem.usedJSHeapSize),
        heapMb: roundMb(mem.totalJSHeapSize),
      };
    }
  } catch {
  }
  return null;
}

export function readRuntimeHealthMetrics(
  readThermal: () => DeviceThermalState | null = () => getNativeThermalReader()?.() ?? null,
  runtime: RuntimeHealthGlobals = globalThis as RuntimeHealthGlobals,
): RuntimeHealthMetrics | null {
  let thermalState: DeviceThermalState | null = null;
  try {
    thermalState = readThermal();
  } catch {
    thermalState = null;
  }
  const heap = readJsHeapSnapshot(runtime);
  if (!thermalState && !heap) return null;
  return {
    ...(thermalState ? { thermalState } : {}),
    ...(heap ? { heap } : {}),
  };
}

export function readMobileRuntimeDiagnostics(
  options: {
    includeHistoryMessages?: boolean;
    includeWebViews?: boolean;
    heap?: JsHeapSnapshot | null;
    runtime?: RuntimeHealthGlobals;
  } = {},
): MobileRuntimeDiagnostics {
  const heap = options.heap === undefined
    ? readJsHeapSnapshot(options.runtime)
    : options.heap;
  const output: MobileRuntimeDiagnostics = {};
  if (heap) {
    output.heapMiBTotal = Math.round(heap.usedMb);
    output.heapSizeMiBTotal = Math.round(heap.heapMb);
    if (heap.externalMb !== undefined) output.externalMiBTotal = Math.round(heap.externalMb);
    if (heap.gcCount !== undefined) output.gcCount = heap.gcCount;
  }
  if (historyViewDiagnosticsSource) {
    try {
      const history = historyViewDiagnosticsSource({
        includeMessageCount: options.includeHistoryMessages === true,
      });
      if (history && typeof history.historyConsumerCount === "number") {
        output.historyConsumerCount = history.historyConsumerCount;
      }
      if (
        options.includeHistoryMessages === true
        && history
        && typeof history.historyMessageCount === "number"
      ) {
        output.historyMessageCount = history.historyMessageCount;
      }
    } catch {
    }
  }
  if (sessionStoreSubscriberCountSource) {
    try {
      const count = sessionStoreSubscriberCountSource();
      if (typeof count === "number") output.storeSubscriberCount = count;
    } catch {
    }
  }
  if (options.includeWebViews === true) {
    output.mountedWebViewCount = getMountedMobileMessageWebViewCount();
  }
  return output;
}
