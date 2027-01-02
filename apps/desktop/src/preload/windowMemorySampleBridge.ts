import { ipcRenderer } from 'electron';
import {
  WINDOW_MEMORY_SAMPLE_ANSWER_CHANNEL,
  WINDOW_MEMORY_SAMPLE_REQUEST_CHANNEL,
  type RendererProcessMemoryStats,
  type WindowMemorySampleApi,
} from '../shared/rendererMemorySample';

interface ElectronProcessMemoryReaders {
  getHeapStatistics?: () => {
    usedHeapSize?: number;
    totalHeapSize?: number;
    totalPhysicalSize?: number;
    mallocedMemory?: number;
  };
  getBlinkMemoryInfo?: () => {
    allocated?: number;
    total?: number;
  };
}

export type PreloadMemoryReadPhase = 'heapStatistics' | 'blinkMemoryInfo';

export interface PreloadMemoryReadHooks {
  onError?(phase: PreloadMemoryReadPhase, error: unknown): void;
  onSuccess?(phase: PreloadMemoryReadPhase): void;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

export function readPreloadProcessMemory(
  proc: ElectronProcessMemoryReaders = process as unknown as ElectronProcessMemoryReaders,
  hooks?: PreloadMemoryReadHooks,
): RendererProcessMemoryStats {
  const out: RendererProcessMemoryStats = {};
  try {
    const heap = typeof proc.getHeapStatistics === 'function' ? proc.getHeapStatistics() : undefined;
    hooks?.onSuccess?.('heapStatistics');
    if (heap) {
      const used = finiteNonNegative(heap.usedHeapSize);
      const total = finiteNonNegative(heap.totalHeapSize);
      const physical = finiteNonNegative(heap.totalPhysicalSize);
      const malloced = finiteNonNegative(heap.mallocedMemory);
      if (used !== undefined) out.heapUsedKiB = used;
      if (total !== undefined) out.heapTotalKiB = total;
      if (physical !== undefined) out.heapPhysicalKiB = physical;
      if (malloced !== undefined) out.v8MallocKiB = malloced;
    }
  } catch (err) {
    hooks?.onError?.('heapStatistics', err);
  }
  try {
    const blink = typeof proc.getBlinkMemoryInfo === 'function' ? proc.getBlinkMemoryInfo() : undefined;
    hooks?.onSuccess?.('blinkMemoryInfo');
    if (blink) {
      const allocated = finiteNonNegative(blink.allocated);
      const total = finiteNonNegative(blink.total);
      if (allocated !== undefined) out.blinkAllocatedKiB = allocated;
      if (total !== undefined) out.blinkTotalKiB = total;
    }
  } catch (err) {
    hooks?.onError?.('blinkMemoryInfo', err);
  }
  return out;
}

export function createWindowMemorySampleBridge(
  onWarning?: (phase: PreloadMemoryReadPhase, error: unknown) => void,
): WindowMemorySampleApi {
  const failedPhases = new Set<PreloadMemoryReadPhase>();
  const hooks: PreloadMemoryReadHooks = {
    onError(phase, error) {
      if (failedPhases.has(phase)) return;
      failedPhases.add(phase);
      onWarning?.(phase, error);
    },
    onSuccess(phase) {
      failedPhases.delete(phase);
    },
  };
  return {
    onRequest(listener) {
      const receive = (_event: Electron.IpcRendererEvent, request: { requestId?: unknown }) => {
        if (typeof request?.requestId === 'string') listener(request.requestId);
      };
      ipcRenderer.on(WINDOW_MEMORY_SAMPLE_REQUEST_CHANNEL, receive);
      return () => {
        ipcRenderer.removeListener(WINDOW_MEMORY_SAMPLE_REQUEST_CHANNEL, receive);
      };
    },
    answer(requestId, sample) {
      ipcRenderer.send(WINDOW_MEMORY_SAMPLE_ANSWER_CHANNEL, requestId, sample);
    },
    readProcessMemory: () => readPreloadProcessMemory(undefined, hooks),
  };
}
