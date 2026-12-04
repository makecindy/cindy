import type { DownloadProgress } from './downloadProgress';

/** Device-local Pi runtime management. No paths or download URLs cross IPC. */
export type PiKernelSource = 'official' | 'upstream';
export type PiKernelPhase = 'lookup' | 'download' | 'verify' | 'activate';
export interface PiKernelRelease {
  version: string;
  size?: number;
  publishedAt?: string;
  releaseUrl?: string;
}
export interface PiKernelCheck {
  release: PiKernelRelease | null;
  checkedAt: number | null;
  error: boolean;
}
export interface PiKernelState {
  currentVersion: string | null;
  /** A saved selection can be unusable while the management surface remains recoverable. */
  error?: 'selection-invalid';
  restartRequired: boolean;
  official: PiKernelCheck;
  upstream: PiKernelCheck;
  operation: {
    source: PiKernelSource;
    phase: PiKernelPhase;
    /** Standard progress while `phase` is 'download'; numbers only, no paths or URLs. */
    download?: DownloadProgress;
  } | null;
}
export interface PiKernelInstallRequest {
  source: PiKernelSource;
  /** The exact version shown when the user chose to install. */
  version: string;
}
