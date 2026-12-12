import type { BigIntStats } from 'node:fs';

export interface DownloadOptions {
  assertBeforeWrite?: () => void;
  url: string;
  targetPath: string;
  sha256: string;
  expectedSize?: number;
  maxBytes?: number;
  redirect?: 'follow' | 'error';
  isUrlAllowed?: (url: string) => boolean;
  request?: DownloadRequest;
  resume?: boolean;
  existingTarget?: 'replace' | 'error';
  onProgress?: (e: ProgressEvent) => void;
  onRetry?: (e: RetryEvent) => void;
  onResume?: (e: ResumeEvent) => void;
  onVerifying?: () => void;
  signal?: AbortSignal;
  logger?: Logger;
  retry?: Partial<RetryConfig>;
  timeout?: Partial<TimeoutConfig>;
}

export type DownloadRequest = (
  url: string,
  init: RequestInit,
) => Promise<{ response: Response; release?: () => Promise<void> }>;

export interface DownloadResult {
  publishedStat?: BigIntStats;
  path: string;
  size: number;
  sha256: string;
  fromCache: boolean;
  durationMs: number;
  resumedFromBytes: number;
}

export interface ProgressEvent {
  loaded: number;
  total: number | null;
  percent: number | null;
  speedBps: number;
}

export interface RetryEvent {
  attempt: number;
  delayMs: number;
  cause: Error;
}

export interface ResumeEvent {
  fromBytes: number;
  totalBytes: number | null;
}

export type DownloadErrorCode =
  | 'NETWORK'
  | 'HTTP_4XX'
  | 'HTTP_5XX'
  | 'CHECKSUM'
  | 'SIZE'
  | 'TIMEOUT'
  | 'URL_POLICY'
  | 'EXISTS'
  | 'DISK'
  | 'ABORTED'
  | 'INVALID_ARG';

export type DownloadTimeoutReason = 'connect' | 'idle' | 'slow' | 'total';

export class DownloadError extends Error {
  public readonly code: DownloadErrorCode;
  public readonly cause?: Error;
  public readonly httpStatus?: number;
  public readonly timeoutReason?: DownloadTimeoutReason;

  constructor(
    code: DownloadErrorCode,
    message: string,
    cause?: Error,
    httpStatus?: number,
    timeoutReason?: DownloadTimeoutReason,
  ) {
    super(message);
    this.name = 'DownloadError';
    this.code = code;
    this.cause = cause;
    this.httpStatus = httpStatus;
    this.timeoutReason = timeoutReason;
  }
}

export interface RetryConfig {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
}

export interface TimeoutConfig {
  connectMs: number;
  idleMs: number;
  lowSpeedWindowMs: number;
  lowSpeedBytesPerSecond: number;
  totalMs?: number;
}

export interface Logger {
  debug?(msg: string, meta?: unknown): void;
  info?(msg: string, meta?: unknown): void;
  warn?(msg: string, meta?: unknown): void;
  error?(msg: string, meta?: unknown): void;
}
