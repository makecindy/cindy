import {
  buildAnnotationBurnInInvocation,
  parseAnnotationBurnInMessage,
  type AnnotationStroke,
} from '@/session/imageAnnotationModel';

export interface AnnotationBurnInInput {
  base64: string;
  mimeType: string;
  strokes: readonly AnnotationStroke[];
  strokeSpace?: { width: number; height: number };
}

export interface AnnotationBurnInResult {
  base64: string;
  mimeType: string;
  width: number;
  height: number;
}

export const BURN_IN_TIMEOUT_MS = 30_000;
export const WEBVIEW_READY_TIMEOUT_MS = 10_000;
export const MAX_CONSECUTIVE_CRASH_REMOUNTS = 2;

export interface AnnotationBurnInQueueHost {
  mount(sessionKey: number): void;
  unmount(): void;
  inject(sessionKey: number, script: string): boolean;
}

export interface AnnotationBurnInQueueOptions {
  readyTimeoutMs?: number;
  jobTimeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export interface AnnotationBurnInQueue {
  burnIn(input: AnnotationBurnInInput): Promise<AnnotationBurnInResult>;
  acquireWarm(): () => void;
  handleMessage(sessionKey: number, raw: string): void;
  handleProcessGone(sessionKey: number, reason: string): void;
  dispose(): void;
}

interface BurnInJob {
  id: string;
  input: AnnotationBurnInInput;
  resolve: (result: AnnotationBurnInResult) => void;
  reject: (error: Error) => void;
  timer: unknown;
  dispatched: boolean;
}

export function createAnnotationBurnInQueue(
  host: AnnotationBurnInQueueHost,
  options: AnnotationBurnInQueueOptions = {},
): AnnotationBurnInQueue {
  const readyTimeoutMs = options.readyTimeoutMs ?? WEBVIEW_READY_TIMEOUT_MS;
  const jobTimeoutMs = options.jobTimeoutMs ?? BURN_IN_TIMEOUT_MS;
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));

  const queue: BurnInJob[] = [];
  let jobSeq = 0;
  let keySeq = 0;
  let sessionKey: number | null = null;
  let ready = false;
  let readyTimer: unknown = null;
  let warmCount = 0;
  let warmSuspended = false;
  let consecutiveCrashes = 0;

  function clearReadyTimer(): void {
    if (readyTimer !== null) clearTimer(readyTimer);
    readyTimer = null;
  }

  function mountFresh(): void {
    keySeq += 1;
    sessionKey = keySeq;
    ready = false;
    clearReadyTimer();
    host.mount(keySeq);
  }

  function unmount(): void {
    clearReadyTimer();
    ready = false;
    if (sessionKey === null) return;
    sessionKey = null;
    host.unmount();
  }

  function ensureMounted(): void {
    if (sessionKey === null) mountFresh();
  }

  function armReadyTimer(): void {
    if (ready || readyTimer !== null || queue.length === 0 || sessionKey === null) return;
    readyTimer = setTimer(() => {
      readyTimer = null;
      if (ready || queue.length === 0) return;
      failAllQueued(new Error('annotation burn-in webview failed to initialize'));
      warmSuspended = true;
      unmount();
    }, readyTimeoutMs);
  }

  function failAllQueued(error: Error): void {
    const jobs = queue.splice(0);
    for (const job of jobs) {
      if (job.timer !== null) clearTimer(job.timer);
      job.reject(error);
    }
  }

  function afterSettle(): void {
    if (queue.length > 0) {
      if (ready) dispatchHead();
      else armReadyTimer();
      return;
    }
    if (warmCount === 0) unmount();
  }

  function replaceWebView(): void {
    warmSuspended = true;
    if (queue.length > 0) {
      mountFresh();
      armReadyTimer();
    } else {
      unmount();
    }
  }

  function takeHead(job: BurnInJob): boolean {
    if (queue[0] !== job) return false;
    queue.shift();
    if (job.timer !== null) clearTimer(job.timer);
    job.timer = null;
    return true;
  }

  function dispatchHead(): void {
    const job = queue[0];
    if (!job || job.dispatched || !ready || sessionKey === null) return;
    job.dispatched = true;
    const key = sessionKey;
    job.timer = setTimer(() => {
      if (!takeHead(job)) return;
      job.reject(new Error('annotation burn-in timed out'));
      replaceWebView();
    }, jobTimeoutMs);
    let injected = false;
    try {
      injected = host.inject(key, buildAnnotationBurnInInvocation({
        id: job.id,
        base64: job.input.base64,
        mimeType: job.input.mimeType,
        strokes: job.input.strokes,
        ...(job.input.strokeSpace ? { strokeSpace: job.input.strokeSpace } : {}),
      }));
    } catch {
      injected = false;
    }
    if (!injected) handleProcessGone(key, 'webview unavailable');
  }

  function handleProcessGone(key: number, reason: string): void {
    if (key !== sessionKey) return;
    ready = false;
    clearReadyTimer();
    const head = queue[0];
    if (head && takeHead(head)) {
      head.reject(new Error(`annotation burn-in webview terminated: ${reason}`));
      consecutiveCrashes += 1;
    }
    if (consecutiveCrashes > MAX_CONSECUTIVE_CRASH_REMOUNTS) {
      failAllQueued(new Error(`annotation burn-in webview terminated: ${reason}`));
    }
    replaceWebView();
  }

  return {
    burnIn(input) {
      return new Promise<AnnotationBurnInResult>((resolve, reject) => {
        jobSeq += 1;
        queue.push({ id: `burn-${jobSeq}`, input, resolve, reject, timer: null, dispatched: false });
        warmSuspended = false;
        ensureMounted();
        if (ready) dispatchHead();
        else armReadyTimer();
      });
    },

    acquireWarm() {
      warmCount += 1;
      if (!warmSuspended) ensureMounted();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        warmCount = Math.max(0, warmCount - 1);
        if (warmCount === 0) {
          warmSuspended = false;
          if (queue.length === 0) unmount();
        }
      };
    },

    handleMessage(key, raw) {
      if (key !== sessionKey) return;
      const message = parseAnnotationBurnInMessage(raw);
      if (!message) return;
      if ('ready' in message) {
        ready = true;
        clearReadyTimer();
        dispatchHead();
        return;
      }
      const active = queue[0];
      if (!active || !active.dispatched || message.id !== active.id) return;
      takeHead(active);
      consecutiveCrashes = 0;
      if (message.ok) {
        active.resolve({
          base64: message.base64,
          mimeType: message.mimeType,
          width: message.width,
          height: message.height,
        });
      } else {
        active.reject(new Error(`annotation burn-in failed: ${message.error}`));
      }
      afterSettle();
    },

    handleProcessGone,

    dispose() {
      clearReadyTimer();
      failAllQueued(new Error('annotation burn-in host unmounted'));
      warmCount = 0;
      warmSuspended = false;
      consecutiveCrashes = 0;
      ready = false;
      sessionKey = null;
    },
  };
}
