import fs from 'node:fs';
import path from 'node:path';

import {
  DownloadError,
  createDownloadProgressReporter,
  createDownloader,
  type DownloadOptions,
  type DownloadProgressReporter,
  type DownloadResult,
} from '../../downloader';
import {
  VOICE_LOCAL_ASR_MODEL_ASSETS,
  VOICE_LOCAL_ASR_MODEL_TOTAL_BYTES,
  voiceLocalAsrModelCdnPath,
  voiceLocalAsrModelLocalName,
  type VoiceLocalAsrModelAsset,
  type VoiceLocalAsrStatus,
} from '../../../shared/voiceLocalAsr';
import type { LocalAsrModelSpec } from './localAsrWorkerProtocol';

type ModelState = Pick<
  VoiceLocalAsrStatus,
  'modelState' | 'downloadedBytes' | 'totalBytes' | 'downloadError' | 'download'
>;

type LocalAsrModelStoreOptions = {
  /** Directory owned by this store; models are shared by every account on this device. */
  dir: () => string;
  cdnBaseUrl: () => string;
  download?: (options: DownloadOptions) => Promise<DownloadResult>;
  onChange?: () => void;
  logger?: { info(message: string, meta?: unknown): void; warn(message: string, meta?: unknown): void };
};

/** Written next to a model file once its SHA-256 matched; lets launches skip rehashing 240 MB. */
const VERIFIED_SUFFIX = '.verified';

/**
 * Downloads the offline recognition model on demand and reports where it is.
 *
 * Files come from the region CDN by content hash and the downloader checks
 * SHA-256 before they become visible. A small marker records the file identity
 * that passed, so status checks never hash the large model on the main thread.
 * A file replaced or touched afterwards no longer matches its marker and is
 * fetched again. One download runs at a time; asking again joins it.
 */
export class LocalAsrModelStore {
  private readonly download: (options: DownloadOptions) => Promise<DownloadResult>;
  private inflight: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private progress = new Map<string, number>();
  private reporter: DownloadProgressReporter | null = null;
  private lastError: VoiceLocalAsrStatus['downloadError'];

  constructor(private readonly options: LocalAsrModelStoreOptions) {
    this.download = options.download ?? createDownloader();
  }

  /** Model files ready to load, or null while any is missing. */
  getModelSpec(): LocalAsrModelSpec | null {
    if (!VOICE_LOCAL_ASR_MODEL_ASSETS.every((asset) => this.isInstalled(asset))) return null;
    return {
      model: this.localPath(assetFor('model')),
      tokens: this.localPath(assetFor('tokens')),
    };
  }

  getState(): ModelState {
    if (this.inflight) {
      return {
        modelState: 'downloading',
        downloadedBytes: this.downloadedBytes(),
        totalBytes: VOICE_LOCAL_ASR_MODEL_TOTAL_BYTES,
        ...(this.reporter ? { download: this.reporter.snapshot() } : {}),
      };
    }
    if (this.getModelSpec()) {
      return {
        modelState: 'ready',
        downloadedBytes: VOICE_LOCAL_ASR_MODEL_TOTAL_BYTES,
        totalBytes: VOICE_LOCAL_ASR_MODEL_TOTAL_BYTES,
      };
    }
    return {
      modelState: this.lastError ? 'failed' : 'missing',
      downloadedBytes: 0,
      totalBytes: VOICE_LOCAL_ASR_MODEL_TOTAL_BYTES,
      ...(this.lastError ? { downloadError: this.lastError } : {}),
    };
  }

  /** Starts (or joins) the download. Resolves when every file is in place. */
  ensureDownloaded(): Promise<void> {
    if (this.getModelSpec()) return Promise.resolve();
    if (this.inflight) return this.inflight;
    const controller = new AbortController();
    this.abort = controller;
    this.lastError = undefined;
    this.progress = new Map();
    // Throttled pushes to the renderer; the final state is sent on completion.
    this.reporter = createDownloadProgressReporter({
      initialPhase: 'preparing',
      total: VOICE_LOCAL_ASR_MODEL_TOTAL_BYTES,
      throttleMs: 250,
      emit: () => this.options.onChange?.(),
    });
    const run = this.downloadAll(controller.signal).finally(() => {
      if (this.inflight === run) {
        this.inflight = null;
        this.abort = null;
      }
      this.options.onChange?.();
    });
    this.inflight = run;
    this.options.onChange?.();
    return run;
  }

  cancelDownload(): void {
    this.abort?.abort();
  }

  private async downloadAll(signal: AbortSignal): Promise<void> {
    const base = this.options.cdnBaseUrl().replace(/\/+$/, '');
    if (!/^https:\/\//i.test(base)) {
      this.lastError = 'unavailable';
      throw new Error('offline voice model CDN is not configured');
    }
    const dir = this.options.dir();
    try {
      fs.mkdirSync(dir, { recursive: true });
      let finishedBytes = 0;
      for (const asset of VOICE_LOCAL_ASR_MODEL_ASSETS) {
        if (this.isInstalled(asset)) {
          finishedBytes += asset.bytes;
          continue;
        }
        const reporter = this.reporter;
        const before = finishedBytes;
        const target = this.localPath(asset);
        fs.rmSync(markerPath(target), { force: true });
        await this.download({
          url: `${base}/${voiceLocalAsrModelCdnPath(asset)}`,
          targetPath: target,
          sha256: asset.sha256,
          expectedSize: asset.bytes,
          maxBytes: asset.bytes,
          // CDN edges may redirect; content is pinned by SHA-256 either way.
          isUrlAllowed: (url) => /^https:\/\//i.test(url),
          signal,
          onProgress: (event) => {
            this.progress.set(asset.sha256, event.loaded);
            reporter?.setBytes(
              before + Math.min(asset.bytes, event.loaded),
              VOICE_LOCAL_ASR_MODEL_TOTAL_BYTES,
              event.speedBps,
            );
          },
          ...(reporter
            ? { onRetry: reporter.callbacks.onRetry, onVerifying: reporter.callbacks.onVerifying }
            : {}),
        });
        // The downloader only publishes the file after its SHA-256 matched.
        this.writeMarker(asset, target);
        finishedBytes += asset.bytes;
        this.options.logger?.info('offline voice model downloaded', { file: asset.fileName, bytes: asset.bytes });
      }
      this.removeStaleFiles(dir);
    } catch (error) {
      this.lastError = classifyDownloadError(error);
      this.options.logger?.warn('offline voice model download failed', {
        kind: this.lastError ?? 'cancelled',
        code: error instanceof DownloadError ? error.code : undefined,
      });
      throw error;
    }
  }

  private downloadedBytes(): number {
    let downloaded = 0;
    for (const asset of VOICE_LOCAL_ASR_MODEL_ASSETS) {
      downloaded += this.isInstalled(asset)
        ? asset.bytes
        : Math.min(asset.bytes, this.progress.get(asset.sha256) ?? 0);
    }
    return downloaded;
  }

  private localPath(asset: VoiceLocalAsrModelAsset): string {
    return path.join(this.options.dir(), voiceLocalAsrModelLocalName(asset));
  }

  private isInstalled(asset: VoiceLocalAsrModelAsset): boolean {
    const file = this.localPath(asset);
    try {
      const stamp = fileStamp(file, asset.bytes);
      if (stamp === null) return false;
      const marker = JSON.parse(fs.readFileSync(markerPath(file), 'utf8')) as { sha256?: unknown; stamp?: unknown };
      return marker.sha256 === asset.sha256 && marker.stamp === stamp;
    } catch {
      return false;
    }
  }

  private writeMarker(asset: VoiceLocalAsrModelAsset, file: string): void {
    const stamp = fileStamp(file, asset.bytes);
    if (stamp === null) throw new DownloadError('SIZE', 'offline voice model size changed after download');
    const marker = markerPath(file);
    const tmp = `${marker}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ sha256: asset.sha256, stamp }), 'utf8');
    fs.renameSync(tmp, marker);
  }

  /** Drops files from older model versions; keeps partial downloads of current ones. */
  private removeStaleFiles(dir: string): void {
    const keep = new Set<string>();
    for (const asset of VOICE_LOCAL_ASR_MODEL_ASSETS) {
      const name = voiceLocalAsrModelLocalName(asset);
      keep.add(name);
      keep.add(`${name}${VERIFIED_SUFFIX}`);
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || keep.has(entry.name)) continue;
      // Only files this store names: `<16 hex>-<name>` plus its marker.
      if (!/^[0-9a-f]{16}-/.test(entry.name)) continue;
      try {
        fs.rmSync(path.join(dir, entry.name), { force: true });
      } catch {
        // A file still open elsewhere is retried after the next download.
      }
    }
  }
}

function assetFor(role: VoiceLocalAsrModelAsset['role']): VoiceLocalAsrModelAsset {
  const asset = VOICE_LOCAL_ASR_MODEL_ASSETS.find((candidate) => candidate.role === role);
  if (!asset) throw new Error(`missing offline voice model asset: ${role}`);
  return asset;
}

function markerPath(file: string): string {
  return `${file}${VERIFIED_SUFFIX}`;
}

function fileStamp(file: string, bytes: number): string | null {
  const stat = fs.statSync(file, { bigint: true });
  if (!stat.isFile() || stat.size !== BigInt(bytes)) return null;
  // ctime and file identity catch replacements even when mtime is preserved.
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function classifyDownloadError(error: unknown): VoiceLocalAsrStatus['downloadError'] {
  if (!(error instanceof DownloadError)) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (typeof code === 'string' && new Set([
      'EACCES', 'EPERM', 'ENOSPC', 'EDQUOT', 'EROFS', 'ENOTDIR',
      'EISDIR', 'EIO', 'EMFILE', 'ENFILE', 'EEXIST', 'ENOENT',
    ]).has(code)) return 'disk';
    return 'network';
  }
  switch (error.code) {
    case 'ABORTED':
      // User cancelled: back to "missing", no error to show.
      return undefined;
    case 'DISK':
    case 'EXISTS':
      return 'disk';
    case 'CHECKSUM':
    case 'SIZE':
      return 'checksum';
    case 'HTTP_4XX':
    case 'URL_POLICY':
    case 'INVALID_ARG':
      return 'unavailable';
    default:
      return 'network';
  }
}
