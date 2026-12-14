import { DownloadError, type RetryConfig, type Logger } from './types';

export const DEFAULT_RETRY: RetryConfig = {
  maxAttempts: 6,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
  jitterRatio: 0.25,
};

export interface RetryOptions {
  config?: Partial<RetryConfig>;
  signal?: AbortSignal;
  logger: Logger;
  onRetry?: (e: { attempt: number; delayMs: number; cause: Error }) => void;
  keptProgress?: () => number;
}

export const PROGRESS_RETRY_MIN_BYTES = 64 * 1024;
export const PROGRESS_RETRY_LIMIT = 20;

export async function withRetry<T>(task: () => Promise<T>, opts: RetryOptions): Promise<T> {
  const cfg: RetryConfig = { ...DEFAULT_RETRY, ...(opts.config ?? {}) };
  let attempt = 0;
  let failures = 0;
  let progressRetries = 0;
  let lastError: Error | null = null;

  while (failures < cfg.maxAttempts) {
    if (opts.signal?.aborted) throw new DownloadError('ABORTED', 'Download aborted');
    attempt++;
    try {
      return await task();
    } catch (err) {
      lastError = err as Error;

      if (!isRetryable(err)) throw err;
      const slowProbe = err instanceof DownloadError && err.timeoutReason === 'slow';
      const progressed =
        !slowProbe &&
        progressRetries < PROGRESS_RETRY_LIMIT &&
        (opts.keptProgress?.() ?? 0) >= PROGRESS_RETRY_MIN_BYTES;
      if (progressed) {
        progressRetries++;
        failures = 0;
      } else if (!slowProbe) {
        failures++;
      }
      if (failures >= cfg.maxAttempts) throw err;
      if (opts.signal?.aborted === true) {
        throw new DownloadError('ABORTED', 'aborted during retry');
      }

      const delayMs = computeBackoff(Math.max(1, failures), cfg);
      const code = err instanceof DownloadError ? err.code : 'UNKNOWN';
      opts.logger.warn?.(
        `[downloader] attempt ${attempt} failed (${code}); retry in ${delayMs}ms`,
        { error: (err as Error).message },
      );
      opts.onRetry?.({ attempt: attempt + 1, delayMs, cause: err as Error });

      await sleepInterruptible(delayMs, opts.signal);
    }
  }

  throw lastError ?? new DownloadError('NETWORK', 'unknown retry exhaustion');
}

function isRetryable(err: unknown): boolean {
  if (!(err instanceof DownloadError)) return false;
  return err.code === 'NETWORK' || err.code === 'HTTP_5XX' || err.code === 'TIMEOUT';
}

function computeBackoff(attempt: number, cfg: RetryConfig): number {
  const exp = Math.min(cfg.baseDelayMs * Math.pow(2, attempt - 1), cfg.maxDelayMs);
  const jitter = (Math.random() * 2 - 1) * cfg.jitterRatio;
  return Math.max(0, Math.round(exp * (1 + jitter)));
}

function sleepInterruptible(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new DownloadError('ABORTED', 'aborted during backoff'));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = (): void => {
      if (timer !== null) clearTimeout(timer);
      reject(new DownloadError('ABORTED', 'aborted during backoff'));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
