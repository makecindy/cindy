import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';

import { resolveBusinessUserDataDir } from '../../attachedClientDataCore.js';
import { getClientEndpoint } from '../../clientEndpointsService.js';
import { createLogger } from '../../logger.js';
import { assertTrustedAppRendererEvent, isTrustedAppRendererWindow } from '../../security/trustedAppRenderer.js';
import { VOICE_LOCAL_ASR_CHANNELS, type VoiceLocalAsrStatus } from '../../../shared/voiceLocalAsr.js';
import { LocalAsrEngineHost, type LocalAsrDecodeEngine } from './localAsrEngineHost.js';
import { LocalAsrModelStore } from './localAsrModelStore.js';

const log = createLogger('voice-local-asr');

const SUPPORTED_PLATFORMS = new Set(['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64']);
const MODEL_DIR = path.join('voice-models', 'asr');

export function isLocalAsrPlatformSupported(
  platform: string = process.platform,
  arch: string = process.arch,
): boolean {
  return SUPPORTED_PLATFORMS.has(`${platform}-${arch}`);
}

class LocalAsrService {
  readonly supported = isLocalAsrPlatformSupported();
  private readonly store = new LocalAsrModelStore({
    dir: () => path.join(app.getPath('userData'), MODEL_DIR),
    fallbackDirs: () => {
      const current = app.getPath('userData');
      const business = resolveBusinessUserDataDir(current);
      return business !== current ? [path.join(business, MODEL_DIR)] : [];
    },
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
    });
  }

  cancelDownload(): void {
    this.store.cancelDownload();
  }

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
