import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';

import { getClientEndpoint } from '../../clientEndpointsService.js';
import { createLogger } from '../../logger.js';
import { assertTrustedAppRendererEvent, isTrustedAppRendererWindow } from '../../security/trustedAppRenderer.js';
import { VOICE_LOCAL_ASR_CHANNELS, type VoiceLocalAsrStatus } from '../../../shared/voiceLocalAsr.js';
import { LocalAsrEngineHost, type LocalAsrDecodeEngine } from './localAsrEngineHost.js';
import { LocalAsrModelStore } from './localAsrModelStore.js';

const log = createLogger('voice-local-asr');

/** Platforms sherpa-onnx-node ships a prebuilt addon for and Cindy packages. */
const SUPPORTED_PLATFORMS = new Set(['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64', 'linux-arm64']);
/**
 * Own subdirectory: the speaker-filter store prunes unknown `.onnx` files in
 * `voice-models/` itself, which would otherwise delete this model.
 */
const MODEL_DIR = path.join('voice-models', 'asr');

/**
 * Offline voice input: downloads Cindy's chosen on-device model when the user
 * turns it on, and runs recognition in a worker. Settings decide when it is
 * used (fallback when the cloud is unreachable, or always); this service only
 * says whether it can be.
 */
class LocalAsrService {
  readonly supported = SUPPORTED_PLATFORMS.has(`${process.platform}-${process.arch}`);
  private readonly store = new LocalAsrModelStore({
    // Model files carry no personal data and are shared by every account on this device.
    dir: () => path.join(app.getPath('userData'), MODEL_DIR),
    cdnBaseUrl: () => {
      try {
        return getClientEndpoint('cdnBaseUrl');
      } catch {
        return '';
      }
    },
    onChange: () => this.notifyChanged(),
    logger: log,
  });
  private readonly engine = new LocalAsrEngineHost(() => this.store.getModelSpec());
  private readonly changeListeners = new Set<() => void>();
  private lastReady: boolean | null = null;

  onReadyChanged(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  getStatus(): VoiceLocalAsrStatus {
    if (!this.supported) {
      return { supported: false, modelState: 'missing', downloadedBytes: 0, totalBytes: 0 };
    }
    return { supported: true, ...this.store.getState() };
  }

  isReady(): boolean {
    return this.supported && this.store.getModelSpec() !== null;
  }

  getEngine(): LocalAsrDecodeEngine {
    return this.engine;
  }

  warm(language?: string): Promise<void> {
    if (!this.isReady()) return Promise.reject(new Error('The offline voice model is not downloaded yet.'));
    return this.engine.warm(language);
  }

  downloadModel(): void {
    if (!this.supported) return;
    void this.store.ensureDownloaded().catch(() => {
      // State and a classified error are already recorded and broadcast.
    });
  }

  cancelDownload(): void {
    this.store.cancelDownload();
  }

  /** Frees the model's memory, e.g. when the user turns offline input off. */
  releaseEngine(reason: string): void {
    this.engine.shutdown(reason);
  }

  shutdown(): void {
    this.engine.shutdown('quit');
  }

  private notifyChanged(): void {
    const status = this.getStatus();
    const ready = status.modelState === 'ready';
    if (this.lastReady !== ready) {
      this.lastReady = ready;
      for (const listener of this.changeListeners) {
        try {
          listener();
        } catch {
          // A listener failure must not stop the status push.
        }
      }
    }
    BrowserWindow.getAllWindows().forEach((window) => {
      if (!isTrustedAppRendererWindow(window)) return;
      window.webContents.send(VOICE_LOCAL_ASR_CHANNELS.statusChanged, status);
    });
  }
}

let service: LocalAsrService | null = null;

export function getLocalAsrService(): LocalAsrService {
  service ??= new LocalAsrService();
  return service;
}

let ipcRegistered = false;

export function registerVoiceLocalAsrIpc(onReadyChanged?: () => void): void {
  if (onReadyChanged) {
    getLocalAsrService().onReadyChanged(onReadyChanged);
  }
  if (ipcRegistered) return;
  ipcRegistered = true;
  const channels = VOICE_LOCAL_ASR_CHANNELS;

  ipcMain.handle(channels.getStatus, (event): VoiceLocalAsrStatus => {
    assertTrustedAppRendererEvent(event);
    return getLocalAsrService().getStatus();
  });

  ipcMain.handle(channels.downloadModel, (event): VoiceLocalAsrStatus => {
    assertTrustedAppRendererEvent(event);
    const local = getLocalAsrService();
    local.downloadModel();
    return local.getStatus();
  });

  ipcMain.handle(channels.cancelDownload, (event): VoiceLocalAsrStatus => {
    assertTrustedAppRendererEvent(event);
    const local = getLocalAsrService();
    local.cancelDownload();
    return local.getStatus();
  });

  app.once('before-quit', () => service?.shutdown());
}
