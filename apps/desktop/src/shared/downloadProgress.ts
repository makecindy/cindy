export const DOWNLOAD_PROGRESS_PHASES = [
  'preparing',
  'queued',
  'downloading',
  'retrying',
  'verifying',
  'installing',
  'paused',
  'completed',
  'failed',
  'cancelled',
] as const;

export type DownloadProgressPhase = (typeof DOWNLOAD_PROGRESS_PHASES)[number];

export type DownloadRetryReason = 'slow' | 'network' | 'timeout' | 'server';

export interface DownloadProgress {
  phase: DownloadProgressPhase;
  loaded: number;
  total: number | null;
  percent: number | null;
  speedBps: number;
  etaSeconds: number | null;
  attempt?: number;
  retryReason?: DownloadRetryReason;
}

export function initialDownloadProgress(
  phase: DownloadProgressPhase = 'preparing',
  total: number | null = null,
): DownloadProgress {
  return { phase, loaded: 0, total, percent: total ? 0 : null, speedBps: 0, etaSeconds: null };
}

export function isDownloadProgressActive(phase: DownloadProgressPhase): boolean {
  return !['paused', 'completed', 'failed', 'cancelled'].includes(phase);
}
