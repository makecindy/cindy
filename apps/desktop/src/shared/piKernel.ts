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
  /**
   * The version the saved selection names: what the next start uses. It differs from
   * `currentVersion` while an older kernel keeps running until a restart. Absent when nothing
   * is selected or the selection cannot be read.
   */
  selectedVersion?: string;
  /**
   * The version the selected executable reports now: what the next start runs. Newer than
   * `selectedVersion` after a native in-place update. Absent when nothing is selected or the
   * selection is unusable; an older Host never reports it (read `selectedVersion` then).
   */
  nextVersion?: string;
  /**
   * A saved selection can be unusable while the management surface remains recoverable. With
   * `selectedVersion` the selection was read and names an unusable directory; without it the
   * selection itself could not be read (no conclusion about what is selected).
   */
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
