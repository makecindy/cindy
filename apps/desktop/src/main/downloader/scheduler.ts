import fs from 'node:fs';
import { DownloadError, type DownloadOptions, type DownloadResult, type Logger } from './types';
import { computeHash } from './integrity';
import { assertDownloadUrl, DownloadWriteRefused, executeOnce, type TransportContext } from './transport';
import { DEFAULT_RETRY, withRetry } from './retry';
import { deletePart, deleteMeta } from './resume';

import { createLogger } from '../logger';

const log = createLogger('scheduler');

interface ActiveTask {
  url: string;
  targetPath: string;
  loaded: number;
}

interface QueuedTask {
  key: string;
  opts: DownloadOptions;
  resolve: (r: DownloadResult) => void;
  reject: (e: Error) => void;
  onAbort?: () => void;
}

export interface SchedulerOptions {
  maxConcurrent: number;
}

const defaultLogger: Logger = {
  warn: (msg, meta) => log.warn(msg, meta ?? ''),
  info: (msg, meta) => log.info(msg, meta ?? ''),
  error: (msg, meta) => log.error(msg, meta ?? ''),
  debug: () => {
  },
};

export class Scheduler {
  private readonly maxConcurrent: number;
  private inflight = new Map<string, Promise<DownloadResult>>();
  private inputs = new Map<string, DownloadOptions>();
  private active = new Map<string, ActiveTask>();
  private queue: QueuedTask[] = [];

  constructor(opts: SchedulerOptions) {
    this.maxConcurrent = opts.maxConcurrent;
  }

  enqueue(opts: DownloadOptions): Promise<DownloadResult> {
    const key = this.makeKey(opts);
    if (opts.signal?.aborted)
      return Promise.reject(new DownloadError('ABORTED', 'Download aborted'));
    const existing = this.inflight.get(key);
    if (existing !== undefined) {
      const prior = this.inputs.get(key)!;
      const same = new Set([...Object.keys(prior), ...Object.keys(opts)]);
      if (
        [...same].every((name) => {
          const field = name as keyof DownloadOptions;
          return field === 'timeout' || field === 'retry'
            ? JSON.stringify(prior[field]) === JSON.stringify(opts[field])
            : prior[field] === opts[field];
        })
      )
        return existing;
      return Promise.reject(new DownloadError('INVALID_ARG', 'Download target is already in use'));
    }

    const promise = new Promise<DownloadResult>((resolve, reject) => {
      const task: QueuedTask = { key, opts, resolve, reject };
      task.onAbort = () => this.abortQueuedTask(task);
      opts.signal?.addEventListener('abort', task.onAbort, { once: true });
      this.queue.push(task);
      this.tryStart();
    });
    this.inflight.set(key, promise);
    this.inputs.set(key, opts);
    void promise.then(
      () => {
        this.inflight.delete(key);
        this.inputs.delete(key);
      },
      () => {
        this.inflight.delete(key);
        this.inputs.delete(key);
      },
    );
    return promise;
  }

  async cleanup(targetPath: string): Promise<void> {
    deletePart(targetPath);
    deleteMeta(targetPath);
  }

  listActive(): ReadonlyArray<{ url: string; targetPath: string; loaded: number }> {
    return Array.from(this.active.values()).map((t) => ({
      url: t.url,
      targetPath: t.targetPath,
      loaded: t.loaded,
    }));
  }

  private makeKey(opts: DownloadOptions): string {
    return opts.targetPath;
  }

  private tryStart(): void {
    while (this.active.size < this.maxConcurrent && this.queue.length > 0) {
      const task = this.queue.shift();
      if (task === undefined) return;

      if (task.onAbort) {
        task.opts.signal?.removeEventListener('abort', task.onAbort);
        task.onAbort = undefined;
      }

      if (task.opts.signal?.aborted === true) {
        task.reject(new DownloadError('ABORTED', 'aborted while queued'));
        continue;
      }

      void this.run(task);
    }
  }

  private abortQueuedTask(task: QueuedTask): void {
    const index = this.queue.indexOf(task);
    if (index < 0) return;
    this.queue.splice(index, 1);
    task.onAbort = undefined;
    task.reject(new DownloadError('ABORTED', 'aborted while queued'));
    this.tryStart();
  }

  private async run(task: QueuedTask): Promise<void> {
    const startedAt = Date.now();
    const logger: Logger = task.opts.logger ?? defaultLogger;
    const controller = new AbortController();
    const abort = () => controller.abort();
    task.opts.signal?.addEventListener('abort', abort, { once: true });
    if (task.opts.signal?.aborted) abort();
    let timedOut = false;
    const timer = task.opts.timeout?.totalMs
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, task.opts.timeout.totalMs)
      : undefined;

    this.active.set(task.key, { url: task.opts.url, targetPath: task.opts.targetPath, loaded: 0 });
    try {
      assertDownloadUrl(task.opts.url, task.opts);
      if (task.opts.existingTarget === 'error' && fs.existsSync(task.opts.targetPath)) {
        throw new DownloadError('EXISTS', 'Download target already exists');
      }
      try {
        if (fs.existsSync(task.opts.targetPath)) {
          const hash = await computeHash(task.opts.targetPath, controller.signal);
          const size = fs.statSync(task.opts.targetPath).size;
          if (controller.signal.aborted) throw new DownloadError('ABORTED', 'Download aborted');
          if (
            hash === task.opts.sha256 &&
            size <= (task.opts.maxBytes ?? Infinity) &&
            (task.opts.expectedSize === undefined || size === task.opts.expectedSize)
          ) {
            task.resolve({
              path: task.opts.targetPath,
              size: fs.statSync(task.opts.targetPath).size,
              sha256: hash,
              fromCache: true,
              durationMs: Date.now() - startedAt,
              resumedFromBytes: 0,
            });
            return;
          }
        }
      } catch (err) {
        if (controller.signal.aborted) throw new DownloadError('ABORTED', 'Download aborted');
        if (err instanceof DownloadError) throw err;
        logger.debug?.('[downloader] fromCache check failed; falling through', {
          err: (err as Error).message,
        });
      }

      const ctx: TransportContext = {
        opts: {
          ...task.opts,
          signal: controller.signal,
          onProgress: (event) => {
            const active = this.active.get(task.key);
            if (active) active.loaded = event.loaded;
            task.opts.onProgress?.(event);
          },
        },
        logger,
        signal: controller.signal,
        resumedFromBytes: 0,
        reconnectKeepsBytes:
          task.opts.resume !== false &&
          (task.opts.retry?.maxAttempts ?? DEFAULT_RETRY.maxAttempts) > 1,
      };

      const result = await withRetry(() => executeOnce(ctx), {
        config: task.opts.retry,
        signal: controller.signal,
        logger,
        onRetry: task.opts.onRetry,
        keptProgress: ctx.reconnectKeepsBytes ? () => ctx.keptBytes ?? 0 : undefined,
      });
      task.resolve({
        path: task.opts.targetPath,
        ...(result.publishedStat && { publishedStat: result.publishedStat }),
        size: result.size,
        sha256: result.sha256,
        fromCache: false,
        durationMs: Date.now() - startedAt,
        resumedFromBytes: ctx.resumedFromBytes,
      });
    } catch (err) {
      if (task.opts.assertBeforeWrite && err instanceof DownloadWriteRefused) {
        task.reject(err.original as Error);
        return;
      }
      task.reject(
        timedOut
          ? new DownloadError(
              'TIMEOUT',
              'Download total time limit exceeded',
              undefined,
              undefined,
              'total',
            )
          : (err as Error),
      );
    } finally {
      clearTimeout(timer);
      task.opts.signal?.removeEventListener('abort', abort);
      this.active.delete(task.key);
      this.tryStart();
    }
  }
}
