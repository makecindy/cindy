import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  SPEAKER_MODEL_ASSETS,
  SPEAKER_MODEL_TOTAL_BYTES,
  speakerModelAsset,
  speakerModelCdnPath,
  speakerModelLocalName,
  type SpeakerModelAsset,
} from '@cindy/voice-input-core';

import {
  DownloadError,
  createDownloadProgressReporter,
  createDownloader,
  type DownloadOptions,
  type DownloadProgressReporter,
  type DownloadResult,
} from '../../downloader';
import type { VoiceSpeakerFilterStatus } from '../../../shared/voiceSpeakerFilter';

export type SpeakerModelPaths = { vadModel: string; embeddingModel: string };

type ModelState = Pick<
  VoiceSpeakerFilterStatus,
  'modelState' | 'downloadedBytes' | 'totalBytes' | 'downloadError' | 'download'
>;

type SpeakerModelStoreOptions = {
  dir: () => string;
  fallbackDirs?: () => readonly string[];
  cdnBaseUrl: () => string;
  download?: (options: DownloadOptions) => Promise<DownloadResult>;
  onChange?: () => void;
  logger?: { info(message: string, meta?: unknown): void; warn(message: string, meta?: unknown): void };
};

export class SpeakerModelStore {
  private readonly download: (options: DownloadOptions) => Promise<DownloadResult>;
  private inflight: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private progress = new Map<string, number>();
  private reporter: DownloadProgressReporter | null = null;
  private lastError: VoiceSpeakerFilterStatus['downloadError'];
  private readonly checkedFiles = new Map<string, { file: string; stamp: string; valid: boolean }>();

  constructor(private readonly options: SpeakerModelStoreOptions) {
    this.download = options.download ?? createDownloader();
  }

  getModelPaths(): SpeakerModelPaths | null {
    const vadModel = this.resolveInstalledPath(speakerModelAsset('vad'));
    const embeddingModel = this.resolveInstalledPath(speakerModelAsset('embedding'));
    if (!vadModel || !embeddingModel) return null;
    return { vadModel, embeddingModel };
  }

  getState(): ModelState {
    if (this.inflight) {
      return {
        modelState: 'downloading',
        downloadedBytes: this.downloadedBytes(),
        totalBytes: SPEAKER_MODEL_TOTAL_BYTES,
        ...(this.reporter ? { download: this.reporter.snapshot() } : {}),
      };
    }
    if (this.getModelPaths()) {
      return { modelState: 'ready', downloadedBytes: SPEAKER_MODEL_TOTAL_BYTES, totalBytes: SPEAKER_MODEL_TOTAL_BYTES };
    }
    return {
      modelState: this.lastError ? 'failed' : 'missing',
      downloadedBytes: 0,
      totalBytes: SPEAKER_MODEL_TOTAL_BYTES,
      ...(this.lastError ? { downloadError: this.lastError } : {}),
    };
  }

  ensureDownloaded(): Promise<void> {
    if (this.getModelPaths()) return Promise.resolve();
    if (this.inflight) return this.inflight;
    const controller = new AbortController();
    this.abort = controller;
    this.lastError = undefined;
    this.progress = new Map();
    this.reporter = createDownloadProgressReporter({
      initialPhase: 'preparing',
      total: SPEAKER_MODEL_TOTAL_BYTES,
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
      throw new Error('speaker model CDN is not configured');
    }
    const dir = this.options.dir();
    try {
      fs.mkdirSync(dir, { recursive: true });
      let finishedBytes = 0;
      for (const asset of SPEAKER_MODEL_ASSETS) {
        if (this.isInstalled(asset)) {
          finishedBytes += asset.bytes;
          continue;
        }
        const reporter = this.reporter;
        const before = finishedBytes;
        await this.download({
          url: `${base}/${speakerModelCdnPath(asset)}`,
          targetPath: this.localPath(asset),
          sha256: asset.sha256,
          expectedSize: asset.bytes,
          maxBytes: asset.bytes,
          isUrlAllowed: (url) => /^https:\/\//i.test(url),
          signal,
          onProgress: (event) => {
            this.progress.set(asset.sha256, event.loaded);
            reporter?.setBytes(
              before + Math.min(asset.bytes, event.loaded),
              SPEAKER_MODEL_TOTAL_BYTES,
              event.speedBps,
            );
          },
          ...(reporter
            ? { onRetry: reporter.callbacks.onRetry, onVerifying: reporter.callbacks.onVerifying }
            : {}),
        });
        finishedBytes += asset.bytes;
        this.options.logger?.info('speaker model downloaded', { file: asset.fileName, bytes: asset.bytes });
      }
      this.removeStaleFiles(dir);
    } catch (error) {
      this.lastError = classifyDownloadError(error);
      this.options.logger?.warn('speaker model download failed', {
        kind: this.lastError ?? 'cancelled',
        code: error instanceof DownloadError ? error.code : undefined,
      });
      throw error;
    }
  }

  private downloadedBytes(): number {
    let downloaded = 0;
    for (const asset of SPEAKER_MODEL_ASSETS) {
      downloaded += this.isInstalled(asset)
        ? asset.bytes
        : Math.min(asset.bytes, this.progress.get(asset.sha256) ?? 0);
    }
    return downloaded;
  }

  private localPath(asset: SpeakerModelAsset, dir: string = this.options.dir()): string {
    return path.join(dir, speakerModelLocalName(asset));
  }

  private resolveInstalledPath(asset: SpeakerModelAsset): string | null {
    const primary = this.options.dir();
    const candidates = [primary, ...(this.options.fallbackDirs?.() ?? [])];
    for (const dir of candidates) {
      if (!dir) continue;
      const file = this.localPath(asset, dir);
      if (this.isInstalledAt(file, asset)) return file;
    }
    return null;
  }

  private isInstalled(asset: SpeakerModelAsset): boolean {
    return this.resolveInstalledPath(asset) !== null;
  }

  private isInstalledAt(file: string, asset: SpeakerModelAsset): boolean {
    const cacheKey = `${asset.sha256}\0${file}`;
    try {
      const stamp = this.fileStamp(file, asset.bytes);
      if (stamp === null) {
        this.checkedFiles.delete(cacheKey);
        return false;
      }
      const checked = this.checkedFiles.get(cacheKey);
      if (checked?.file === file && checked.stamp === stamp) return checked.valid;

      const valid = createHash('sha256').update(fs.readFileSync(file)).digest('hex') === asset.sha256;
      if (this.fileStamp(file, asset.bytes) !== stamp) {
        this.checkedFiles.delete(cacheKey);
        return false;
      }
      this.checkedFiles.set(cacheKey, { file, stamp, valid });
      return valid;
    } catch {
      this.checkedFiles.delete(cacheKey);
      return false;
    }
  }

  private fileStamp(file: string, bytes: number): string | null {
    const stat = fs.statSync(file, { bigint: true });
    if (!stat.isFile() || stat.size !== BigInt(bytes)) return null;
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  }

  private removeStaleFiles(dir: string): void {
    const keep = new Set(SPEAKER_MODEL_ASSETS.map(speakerModelLocalName));
    for (const name of fs.readdirSync(dir)) {
      if (keep.has(name) || !name.endsWith('.onnx')) continue;
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch {
      }
    }
  }
}

function classifyDownloadError(error: unknown): VoiceSpeakerFilterStatus['downloadError'] {
  if (!(error instanceof DownloadError)) return 'network';
  switch (error.code) {
    case 'ABORTED':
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
