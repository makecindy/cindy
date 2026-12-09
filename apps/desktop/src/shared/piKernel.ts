import type { DownloadProgress } from './downloadProgress';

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
  selectedVersion?: string;
  nextVersion?: string;
  error?: 'selection-invalid';
  restartRequired: boolean;
  official: PiKernelCheck;
  upstream: PiKernelCheck;
  operation: {
    source: PiKernelSource;
    phase: PiKernelPhase;
    download?: DownloadProgress;
  } | null;
}
export interface PiKernelInstallRequest {
  source: PiKernelSource;
  version: string;
}
