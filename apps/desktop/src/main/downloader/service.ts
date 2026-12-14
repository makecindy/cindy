import path from 'node:path';
import { Scheduler } from './scheduler';
import { DownloadError, type DownloadOptions, type DownloadResult } from './types';

let _scheduler: Scheduler | null = null;
function getScheduler(): Scheduler {
  if (_scheduler === null) {
    _scheduler = new Scheduler({ maxConcurrent: 1 });
  }
  return _scheduler;
}

function validate(opts: DownloadOptions): void {
  if (typeof opts?.url !== 'string' || opts.url.length === 0) {
    throw new DownloadError('INVALID_ARG', 'url is required');
  }
  if (typeof opts?.targetPath !== 'string' || !path.isAbsolute(opts.targetPath)) {
    throw new DownloadError('INVALID_ARG', 'targetPath must be absolute');
  }
  if (typeof opts?.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(opts.sha256)) {
    throw new DownloadError('INVALID_ARG', 'sha256 must be 64-char hex');
  }
  for (const value of [opts.expectedSize, opts.maxBytes]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new DownloadError('INVALID_ARG', 'Download size must be a nonnegative integer');
    }
  }
  if ((opts.expectedSize ?? 0) > (opts.maxBytes ?? Infinity)) {
    throw new DownloadError('SIZE', 'Expected download exceeds allowed size');
  }
  for (const value of Object.values(opts.timeout ?? {})) {
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new DownloadError('INVALID_ARG', 'Invalid download timeout');
  }
}

function normalize(opts: DownloadOptions): DownloadOptions {
  validate(opts);
  return { ...opts, targetPath: path.resolve(opts.targetPath), sha256: opts.sha256.toLowerCase() };
}

export function createDownloader() {
  const scheduler = new Scheduler({ maxConcurrent: 1 });
  return (opts: DownloadOptions): Promise<DownloadResult> => scheduler.enqueue(normalize(opts));
}

export function download(opts: DownloadOptions): Promise<DownloadResult> {
  return getScheduler().enqueue(normalize(opts));
}

export function cleanup(targetPath: string): Promise<void> {
  if (!path.isAbsolute(targetPath)) {
    return Promise.reject(new DownloadError('INVALID_ARG', 'targetPath must be absolute'));
  }
  return getScheduler().cleanup(targetPath);
}

export function getActive(): ReadonlyArray<{
  url: string;
  targetPath: string;
  loaded: number;
}> {
  return getScheduler().listActive();
}

export type {
  DownloadOptions,
  DownloadResult,
  ProgressEvent,
  RetryEvent,
  ResumeEvent,
  DownloadErrorCode,
  RetryConfig,
  TimeoutConfig,
  DownloadTimeoutReason,
  Logger,
  DownloadRequest,
} from './types';
export { DownloadError } from './types';
export {
  createDownloadProgressReporter,
  retryReasonOf,
  type DownloadProgressReporter,
  type DownloadProgressReporterOptions,
} from './progressReporter';
