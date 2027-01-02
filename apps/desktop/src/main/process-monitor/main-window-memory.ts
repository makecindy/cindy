import { ipcMain, type BrowserWindow, type WebContents } from 'electron';

import {
  RENDERER_MEMORY_SAMPLE_KEYS,
  RENDERER_MEMORY_SAMPLE_TIMEOUT_MS,
  WINDOW_MEMORY_SAMPLE_ANSWER_CHANNEL,
  WINDOW_MEMORY_SAMPLE_REQUEST_CHANNEL,
  parseRendererMemorySample,
  type RendererMemorySample,
} from '../../shared/rendererMemorySample.js';
import { isAwayCoverActive } from '../remote-desktop/privacyScreenPresence.js';
import { guardTrustedAppRendererIpcOnEvent } from '../security/trustedAppRenderer.js';
import { describeErrorChain } from '../utils/errorChain.js';
import { onWebContentsEvent, onceWebContentsEvent } from '../webContentsEventHubCore.js';
import { isSystemDisplayInactive } from '../windowHiddenBroadcast.js';
import { formatMemoryRecord, type MemoryLogCounters, type MemoryLogMetric } from './memory-log.js';

export const RENDERER_MEMORY_SKIP_CODE = {
  inFlight: 1,
  destroyed: 2,
  crashed: 3,
  loadingMainFrame: 4,
  sendFailed: 5,
  timeout: 6,
  emptySample: 7,
  rendererGone: 8,
} as const;

export type RendererMemorySkipCode =
  (typeof RENDERER_MEMORY_SKIP_CODE)[keyof typeof RENDERER_MEMORY_SKIP_CODE];

export type MainWindowMemoryTarget = Pick<BrowserWindow, 'isDestroyed' | 'isVisible' | 'isMinimized'> & {
  webContents: Pick<WebContents, 'id' | 'isDestroyed' | 'getOSProcessId' | 'getBackgroundThrottling' | 'send'> & {
    isCrashed?: () => boolean;
    isLoadingMainFrame?: () => boolean;
  };
};

export interface MainWindowMemoryLog {
  warn(message: string, meta?: Record<string, unknown>): void;
}

type ProbeOutcome =
  | { sample: RendererMemorySample; skipCode?: undefined }
  | { sample?: undefined; skipCode: RendererMemorySkipCode };

interface PendingProbe {
  requestId: string;
  webContentsId: number;
  resolve: (outcome: ProbeOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

let registered = false;
let nextRequestSeq = 0;
let pendingProbe: PendingProbe | null = null;
const trackedContents = new WeakSet<object>();
const reportedFailurePhases = new Set<string>();

function reportPhaseFailure(
  phase: string,
  err: unknown,
  log?: MainWindowMemoryLog,
): void {
  if (reportedFailurePhases.has(phase)) return;
  reportedFailurePhases.add(phase);
  log?.warn('main window memory probe phase failed', {
    phase,
    error: describeErrorChain(err),
  });
}

function clearPhaseFailure(phase: string): void {
  reportedFailurePhases.delete(phase);
}

function finishPendingProbe(outcome: ProbeOutcome): void {
  const active = pendingProbe;
  if (!active) return;
  pendingProbe = null;
  clearTimeout(active.timer);
  active.resolve(outcome);
}

function trackTargetWebContents(contents: MainWindowMemoryTarget['webContents']): void {
  if (trackedContents.has(contents)) return;
  const emitter = contents as Partial<Pick<WebContents, 'on' | 'once'>>;
  if (typeof emitter.on !== 'function' && typeof emitter.once !== 'function') return;
  trackedContents.add(contents);
  const cancelDestroyed = () => {
    if (pendingProbe?.webContentsId === contents.id) {
      finishPendingProbe({ skipCode: RENDERER_MEMORY_SKIP_CODE.destroyed });
    }
  };
  const cancelGone = () => {
    if (pendingProbe?.webContentsId === contents.id) {
      finishPendingProbe({ skipCode: RENDERER_MEMORY_SKIP_CODE.rendererGone });
    }
  };
  onceWebContentsEvent(contents as WebContents, 'destroyed', cancelDestroyed);
  onWebContentsEvent(contents as WebContents, 'render-process-gone', cancelGone);
}

export function handleRendererMemorySampleAnswer(
  webContentsId: number,
  requestId: unknown,
  rawSample: unknown,
): boolean {
  const active = pendingProbe;
  if (!active || active.webContentsId !== webContentsId || requestId !== active.requestId) {
    return false;
  }
  const parsed = parseRendererMemorySample(rawSample);
  if (!parsed) {
    finishPendingProbe({ skipCode: RENDERER_MEMORY_SKIP_CODE.emptySample });
    return false;
  }
  finishPendingProbe({ sample: parsed });
  return true;
}

export function registerMainWindowMemorySampleIpc(): void {
  if (registered) return;
  registered = true;
  ipcMain.on(WINDOW_MEMORY_SAMPLE_ANSWER_CHANNEL, (event, requestId: unknown, rawSample: unknown) => {
    if (!guardTrustedAppRendererIpcOnEvent(event, WINDOW_MEMORY_SAMPLE_ANSWER_CHANNEL)) return;
    handleRendererMemorySampleAnswer(event.sender.id, requestId, rawSample);
  });
}

export function resetMainWindowMemorySampleStateForTests(): void {
  finishPendingProbe({ skipCode: RENDERER_MEMORY_SKIP_CODE.destroyed });
  nextRequestSeq = 0;
  reportedFailurePhases.clear();
}

function requestRendererMemorySample(
  contents: MainWindowMemoryTarget['webContents'],
  timeoutMs: number,
  log?: MainWindowMemoryLog,
): Promise<ProbeOutcome> {
  if (pendingProbe) return Promise.resolve({ skipCode: RENDERER_MEMORY_SKIP_CODE.inFlight });
  if (contents.isDestroyed()) return Promise.resolve({ skipCode: RENDERER_MEMORY_SKIP_CODE.destroyed });
  if (typeof contents.isCrashed === 'function' && contents.isCrashed()) {
    return Promise.resolve({ skipCode: RENDERER_MEMORY_SKIP_CODE.crashed });
  }
  if (typeof contents.isLoadingMainFrame === 'function' && contents.isLoadingMainFrame()) {
    return Promise.resolve({ skipCode: RENDERER_MEMORY_SKIP_CODE.loadingMainFrame });
  }

  trackTargetWebContents(contents);
  nextRequestSeq += 1;
  const requestId = `mem-${nextRequestSeq}`;

  return new Promise<ProbeOutcome>((resolve) => {
    const timer = setTimeout(() => {
      if (pendingProbe?.requestId === requestId) {
        finishPendingProbe({ skipCode: RENDERER_MEMORY_SKIP_CODE.timeout });
      }
    }, timeoutMs);
    timer.unref?.();
    pendingProbe = {
      requestId,
      webContentsId: contents.id,
      resolve,
      timer,
    };
    try {
      contents.send(WINDOW_MEMORY_SAMPLE_REQUEST_CHANNEL, { requestId });
      clearPhaseFailure('send');
    } catch (err) {
      reportPhaseFailure('send', err, log);
      if (pendingProbe?.requestId === requestId) {
        finishPendingProbe({ skipCode: RENDERER_MEMORY_SKIP_CODE.sendFailed });
      }
    }
  });
}

export interface SampleMainWindowMemoryOptions {
  timeoutMs?: number;
  isDisplayInactive?: () => boolean;
  isAwayCoverActive?: () => boolean;
  log?: MainWindowMemoryLog;
}

export async function sampleMainWindowMemory(
  win: MainWindowMemoryTarget | null | undefined,
  metrics: readonly MemoryLogMetric[] | undefined,
  options?: SampleMainWindowMemoryOptions,
): Promise<MemoryLogCounters> {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
    return { present: 0 };
  }

  const out: Record<string, number> = { present: 1 };
  const contents = win.webContents;
  try {
    const pid = contents.getOSProcessId();
    clearPhaseFailure('pid');
    if (Number.isFinite(pid) && pid > 0) {
      out.pid = pid;
      const matched = metrics?.find((metric) => metric.pid === pid);
      if (matched && Number.isFinite(matched.memory.workingSetSize)) {
        out.workingSetMb = Math.round(matched.memory.workingSetSize / 1024);
      }
    }
  } catch (err) {
    reportPhaseFailure('pid', err, options?.log);
  }

  try {
    out.hidden = !win.isVisible() || win.isMinimized() ? 1 : 0;
    clearPhaseFailure('visibility');
  } catch (err) {
    reportPhaseFailure('visibility', err, options?.log);
  }

  try {
    const displayInactive = (options?.isDisplayInactive ?? isSystemDisplayInactive)();
    out.displayInactive = displayInactive ? 1 : 0;
    clearPhaseFailure('displayInactive');
  } catch (err) {
    reportPhaseFailure('displayInactive', err, options?.log);
  }

  try {
    const awayCover = (options?.isAwayCoverActive ?? isAwayCoverActive)();
    out.awayCover = awayCover ? 1 : 0;
    clearPhaseFailure('awayCover');
  } catch (err) {
    reportPhaseFailure('awayCover', err, options?.log);
  }

  try {
    out.backgroundThrottlingAllowed = contents.getBackgroundThrottling() ? 1 : 0;
    clearPhaseFailure('backgroundThrottling');
  } catch (err) {
    reportPhaseFailure('backgroundThrottling', err, options?.log);
  }

  const outcome = await requestRendererMemorySample(
    contents,
    options?.timeoutMs ?? RENDERER_MEMORY_SAMPLE_TIMEOUT_MS,
    options?.log,
  );
  if (!outcome.sample) {
    out.rendererSampled = 0;
    out.rendererSkipCode = outcome.skipCode;
    return out;
  }

  out.rendererSampled = 1;
  for (const sampleKey of RENDERER_MEMORY_SAMPLE_KEYS) {
    const value = outcome.sample[sampleKey];
    if (value !== undefined) out[sampleKey] = value;
  }
  return out;
}

export async function formatMainWindowMemorySample(
  win: MainWindowMemoryTarget | null | undefined,
  metrics: readonly MemoryLogMetric[] | undefined,
  options?: SampleMainWindowMemoryOptions,
): Promise<string> {
  return formatMemoryRecord('mainWindow', await sampleMainWindowMemory(win, metrics, options));
}
