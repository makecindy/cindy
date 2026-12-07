import {
  type DownloadProgress,
  type DownloadProgressPhase,
  type DownloadRetryReason,
  initialDownloadProgress,
  isDownloadProgressActive,
} from '../../shared/downloadProgress';
import { DownloadError, type DownloadOptions } from './types';

const DEFAULT_THROTTLE_MS = 200;
const HELD_COMPLETE_PERCENT = 99.9;

export interface DownloadProgressReporterOptions {
  emit: (progress: DownloadProgress) => void;
  initialPhase?: DownloadProgressPhase;
  total?: number | null;
  throttleMs?: number;
  now?: () => number;
  holdCompleteUntilDone?: boolean;
}

export interface DownloadProgressReporter {
  readonly callbacks: Required<Pick<DownloadOptions, 'onProgress' | 'onRetry' | 'onVerifying'>>;
  setPhase(phase: DownloadProgressPhase): void;
  setBytes(loaded: number, total: number | null, speedBps?: number): void;
  reset(phase?: DownloadProgressPhase, total?: number | null): void;
  snapshot(): DownloadProgress;
}

export function retryReasonOf(cause: unknown): DownloadRetryReason {
  if (cause instanceof DownloadError) {
    if (cause.code === 'TIMEOUT') return cause.timeoutReason === 'slow' ? 'slow' : 'timeout';
    if (cause.code === 'HTTP_5XX') return 'server';
  }
  return 'network';
}

export function createDownloadProgressReporter(
  options: DownloadProgressReporterOptions,
): DownloadProgressReporter {
  const throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
  const now = options.now ?? Date.now;
  let state: DownloadProgress = initialDownloadProgress(
    options.initialPhase,
    options.total ?? null,
  );
  let lastEmitAt = Number.NEGATIVE_INFINITY;

  const send = () => {
    lastEmitAt = now();
    try {
      options.emit({ ...state });
    } catch {
    }
  };

  const update = (next: Partial<DownloadProgress>, immediate: boolean) => {
    state = { ...state, ...next };
    if (immediate || now() - lastEmitAt >= throttleMs) send();
  };

  const applyBytes = (rawLoaded: number, rawTotal: number | null, speedBps: number) => {
    const total = rawTotal ?? state.total;
    const sameWork = total === state.total;
    const loaded = sameWork ? Math.max(state.loaded, rawLoaded) : rawLoaded;
    const rawPercent = total && total > 0 ? (loaded / total) * 100 : null;
    const ceiling = options.holdCompleteUntilDone ? HELD_COMPLETE_PERCENT : 100;
    const percent =
      rawPercent === null
        ? null
        : Math.max(sameWork ? (state.percent ?? 0) : 0, Math.min(ceiling, rawPercent));
    const remaining = total === null ? null : Math.max(0, total - rawLoaded);
    const etaSeconds = remaining !== null && speedBps > 0 ? Math.ceil(remaining / speedBps) : null;
    const phaseChanged = state.phase !== 'downloading';
    update(
      {
        phase: 'downloading',
        loaded,
        total,
        percent,
        speedBps,
        etaSeconds,
        retryReason: undefined,
      },
      phaseChanged || (total !== null && rawLoaded >= total),
    );
  };

  const settled = () => !isDownloadProgressActive(state.phase);

  return {
    callbacks: {
      onProgress: (event) => {
        if (!settled()) applyBytes(event.loaded, event.total, event.speedBps);
      },
      onRetry: (event) => {
        if (settled()) return;
        update(
          {
            phase: 'retrying',
            attempt: event.attempt,
            retryReason: retryReasonOf(event.cause),
            speedBps: 0,
            etaSeconds: null,
          },
          true,
        );
      },
      onVerifying: () => {
        if (settled()) return;
        update({ phase: 'verifying', speedBps: 0, etaSeconds: null, retryReason: undefined }, true);
      },
    },
    setPhase(phase) {
      if (phase === state.phase) return;
      const done = phase === 'completed';
      update(
        {
          phase,
          speedBps: 0,
          etaSeconds: null,
          retryReason: undefined,
          ...(done && state.total !== null ? { loaded: state.total, percent: 100 } : {}),
        },
        true,
      );
    },
    setBytes(loaded, total, speedBps = 0) {
      applyBytes(loaded, total, speedBps);
    },
    reset(phase = 'preparing', total = null) {
      state = initialDownloadProgress(phase, total);
      send();
    },
    snapshot: () => ({ ...state }),
  };
}
