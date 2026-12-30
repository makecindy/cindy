import type { RunDownload } from './partial-download.js';
import type { DownloadProgress } from '../../shared/downloadProgress.js';
import type { Manifest } from '../manifestService.js';

export type VendorKey = 'claude' | 'codex' | 'pi';

export interface BinaryProvisionerConfig {
  vendorKey: VendorKey;
  manifestField: string;
  installSubdir: string;
  artifact:
    | { kind: 'gz'; binaryName: string }
    | { kind: 'raw'; binaryName: string }
    | { kind: 'tar-gz-dir'; binaryName: string };
  optionalAsset?: boolean;
  localVersionResolver?: (binaryPath: string, signal?: AbortSignal) => Promise<string | null>;
}

export interface VendorRuntimeState {
  status: 'not_installed' | 'downloading' | 'verifying' | 'extracting' | 'ready' | 'failed';
  installedVersion?: string;
  availableVersion?: string;
  binaryPath?: string;
  downloadProgress?: { received: number; total: number; speedBps: number };
  download?: DownloadProgress;
  error?: { code: string; message: string };
}

export interface BinaryProvisioner {
  prefetch(opts?: { manifest?: Manifest; signal?: AbortSignal }): Promise<boolean>;

  getState(): Promise<VendorRuntimeState>;

  prepare(opts?: {
    manifest?: Manifest;
    localOnly?: boolean;
    onProgress?: (p: VendorRuntimeState) => void;
    checkForUpdates?: boolean;
    allowDownload?: boolean;
    preserveExistingVersions?: boolean;
    verifyBinary?: (binaryPath: string, signal?: AbortSignal) => Promise<boolean>;
    signal?: AbortSignal;
    download?: RunDownload;
  }): Promise<{ ready: boolean; binaryPath: string; error?: string }>;

  peekNeedsDownload(opts?: { checkForUpdates?: boolean }): Promise<boolean>;

  discardPartialDownloads(): Promise<void>;

  cleanup(keepVersion: string): Promise<void>;
}

export interface PrepareOpts {
  manifest?: Manifest;
  localOnly?: boolean;
  checkForUpdates?: boolean;
  allowDownload?: boolean;
  preserveExistingVersions?: boolean;
  step?: 1 | 2 | 3;
  totalSteps?: 2 | 3;
  broadcastProgress?: boolean;
  broadcastFailure?: boolean;
  signal?: AbortSignal;
  download?: RunDownload;
}

export interface PrepareResult {
  ready: boolean;
  path?: string;
  error?: string;
  downloaded?: boolean;
}

export interface ReadyBinaryChangeEvent {
  kind: 'claude-code' | 'codex';
  previousPath: string | undefined;
  binaryPath: string;
  version: string;
}

export interface HotUpdateResult {
  ready: boolean;
  applied: boolean;
  changed: boolean;
  path?: string;
  version?: string;
}

export interface BinaryDownloadProgressPayload {
  progress: number;
  speed?: string;
  downloaded?: string;
  total?: string;
  failed?: boolean;
  error?: string;
  step?: 1 | 2 | 3;
  totalSteps?: 2 | 3;
  reset?: boolean;
  vendor?: VendorKey;
  download?: DownloadProgress;
}

export interface CachedBinaryStatus {
  binaryReady: boolean;
  binaryPath?: string;
}
