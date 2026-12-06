import type { DeviceThermalState, JsHeapSnapshot, RuntimeHealthMetrics } from "./jankMetrics";

interface HermesStats {
  js_allocatedBytes?: unknown;
  js_heapSize?: unknown;
  js_numGCs?: unknown;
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

/**
 * Reads the current JS heap footprint from Hermes (`HermesInternal.getInstrumentedStats`)
 * or Chromium/V8 (`performance.memory`). Returns `null` when unsupported.
 */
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
        return {
          usedMb: roundMb(allocated),
          heapMb: roundMb(heap),
          ...(gcCount !== undefined ? { gcCount } : {}),
        };
      }
    }
  } catch {
    // Hermes stats are optional and engine-dependent.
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
    // Non-standard memory API unavailable.
  }
  return null;
}

/**
 * Samples device thermal state (when the installed native binary exposes `thermalState`)
 * and JS heap memory. Safely returns `null` on older native builds or unsupported runtimes.
 */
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
