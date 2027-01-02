import {
  formatMemorySampleError,
  type RendererMemorySample,
  type WindowMemorySampleApi,
} from '../../shared/rendererMemorySample';
import { createLogger } from './logger';
import { makerChatStore, type MakerChatMemoryStats } from './makerChatStore';

const defaultLog = createLogger('rendererMemorySample');
const reportedFailurePhases = new Set<string>();

interface PerformanceWithMemory {
  memory?: {
    usedJSHeapSize?: number;
    totalJSHeapSize?: number;
  };
}

export interface RendererMemorySampleLog {
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface RendererMemorySampleDeps {
  api?: WindowMemorySampleApi;
  readDomNodes?: () => number | undefined;
  readStoreStats?: () => MakerChatMemoryStats;
  readPerformanceMemory?: () => PerformanceWithMemory['memory'];
  log?: RendererMemorySampleLog;
}

function bytesToKiB(bytes: unknown): number | undefined {
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0
    ? Math.round(bytes / 1024)
    : undefined;
}

function reportFailure(
  phase: string,
  err: unknown,
  log: RendererMemorySampleLog,
): void {
  if (reportedFailurePhases.has(phase)) return;
  reportedFailurePhases.add(phase);
  log.warn('renderer memory sample phase failed', {
    phase,
    error: formatMemorySampleError(err),
  });
}

function clearFailure(phase: string): void {
  reportedFailurePhases.delete(phase);
}

export function resetRendererMemorySampleFailureStateForTests(): void {
  reportedFailurePhases.clear();
}

export function collectRendererMemorySample(deps: RendererMemorySampleDeps = {}): RendererMemorySample {
  const log = deps.log ?? defaultLog;
  const sample: RendererMemorySample = {};
  try {
    const processStats = deps.api?.readProcessMemory?.();
    clearFailure('preloadProcessMemory');
    if (processStats) Object.assign(sample, processStats);
  } catch (err) {
    reportFailure('preloadProcessMemory', err, log);
  }

  if (sample.heapUsedKiB === undefined || sample.heapTotalKiB === undefined) {
    try {
      const perfMem = deps.readPerformanceMemory
        ? deps.readPerformanceMemory()
        : (typeof performance !== 'undefined'
            ? (performance as unknown as PerformanceWithMemory).memory
            : undefined);
      clearFailure('performanceMemory');
      if (perfMem) {
        if (sample.heapUsedKiB === undefined) {
          const used = bytesToKiB(perfMem.usedJSHeapSize);
          if (used !== undefined) sample.heapUsedKiB = used;
        }
        if (sample.heapTotalKiB === undefined) {
          const total = bytesToKiB(perfMem.totalJSHeapSize);
          if (total !== undefined) sample.heapTotalKiB = total;
        }
      }
    } catch (err) {
      reportFailure('performanceMemory', err, log);
    }
  }

  try {
    const domNodes = deps.readDomNodes
      ? deps.readDomNodes()
      : (typeof document !== 'undefined' ? document.getElementsByTagName('*').length : undefined);
    clearFailure('domNodes');
    if (typeof domNodes === 'number' && Number.isFinite(domNodes) && domNodes >= 0) {
      sample.domNodes = domNodes;
    }
  } catch (err) {
    reportFailure('domNodes', err, log);
  }

  try {
    const storeStats = (deps.readStoreStats ?? makerChatStore.getMemoryStats)();
    clearFailure('storeStats');
    sample.sessions = storeStats.sessions;
    sample.activeSessions = storeStats.activeSessions;
    sample.historyViews = storeStats.historyViews;
    sample.historyItems = storeStats.historyItems;
    sample.messages = storeStats.messages;
    sample.messageChars = storeStats.messageChars;
  } catch (err) {
    reportFailure('storeStats', err, log);
  }

  return sample;
}

export function installRendererMemorySampleResponder(deps: RendererMemorySampleDeps = {}): () => void {
  const api = deps.api ?? (typeof window !== 'undefined' ? window.electronAPI?.windowMemorySample : undefined);
  if (!api) return () => {};
  const log = deps.log ?? defaultLog;
  return api.onRequest((requestId) => {
    try {
      api.answer(requestId, collectRendererMemorySample({ ...deps, api, log }));
      clearFailure('answer');
    } catch (err) {
      reportFailure('answer', err, log);
    }
  });
}
