import { DesktopFileHost } from '../../desktop/src/main/remote-desktop/desktopFilesTransportCore.js';
import type { ExplorerFiles } from '../../desktop/src/main/remote-desktop/windowsExplorerFiles.js';
import { desktopFileClipboard, fileClipboard, fileClipboardSupported } from '../../desktop/src/main/remote-desktop/fileClipboardCore.js';
import type { StandbyClipboard } from './platform/windowsClipboard.js';
import {
  desktopStunServers,
  isRemoteDesktopChannelRequest,
  parseRemoteDesktopRequest,
  selectDesktopAnswerIce,
  type DesktopIceServer,
  type DesktopVideoIceConfig,
  type DesktopInput,
  type RemoteDesktopCapabilities,
  type RemoteDesktopCursorFrame,
  type RemoteDesktopDisplay,
  type RemoteDesktopDisplayMode,
  type RemoteDesktopIceReply,
  type RemoteDesktopIceRequest,
  type RemoteDesktopLease,
  type RemoteDesktopVideoSettings,
} from '@cindy/device-link';
import type { ViewerDisplayHandle } from '../../desktop/src/main/remote-desktop/macViewerDisplayCore.js';
import {
  RemoteDesktopController,
  type DesktopStopReason,
} from '../../desktop/src/main/remote-desktop/controller.js';
import type { SessionPrivacy } from './platform/windowsPrivacy.js';
import type { RemoteCredentialProvider } from './credentials/credentialProvider.js';
import type { ActiveRemoteDesktopSummary, RemoteDaemonSettings } from './protocol.js';
import {
  NativeMediaClient,
  type NativeMediaReadyInfo,
  type NativeVideoSource,
} from './media/nativeMediaClient.js';

export const POST_UNLOCK_CAPTURE_SETTLE_MS = 750;
const RECENT_UNLOCK_WINDOW_MS = 2500;
const MAC_VIDEO_STARTUP_MS = 2500;
const WINDOWS_CAPTURE_PASSTHROUGH_ERRORS = new Set([
  'DESKTOP_AUDIO_UNAVAILABLE',
  'DESKTOP_DISPLAY_MISSING',
  'DESKTOP_LEASE_EXPIRED',
  'DESKTOP_VIDEO_STOPPED',
]);

function nativeDesktopIceServers(config: DesktopVideoIceConfig, region?: string, route?: Parameters<typeof selectDesktopAnswerIce>[2]) {
  const { iceServers, iceTransportPolicy } = selectDesktopAnswerIce(config, region, route);
  const compatible = iceServers.flatMap((server) => {
    const urls = server.urls.filter((url) => /^(?:stun|turns?):/.test(url));
    return urls.length ? [{ ...server, urls }] : [];
  });
  const relayOnly = route === 'relay' || iceTransportPolicy === 'relay';
  if (relayOnly && !compatible.some(server => server.urls.some(url => /^turns?:/.test(url)))) {
    throw new Error('DESKTOP_RELAY_UNAVAILABLE');
  }
  return { iceServers: compatible.length ? compatible : desktopStunServers(), relayOnly };
}

export interface ResolveVideoSourceContext {
  cursorOverlay?: boolean;
  postUnlockDelayMs?: number;
  systemAudio?: boolean;
}

export interface ExternalVideoSink {
  pushJpegFrame(lease: string, jpegBase64: string, durationMs?: number, cursor?: unknown): boolean;
  pushH264Frame(lease: string, data: Buffer | Uint8Array, durationMs?: number, cursor?: unknown): void;
  updateCursor(lease: string, cursor: unknown): boolean;
  canAcceptVideoUpdate?(): boolean;
  onVideoDrain?(listener: () => void): () => void;
}

export interface PlatformDesktopAdapter {
  privacy?: SessionPrivacy;
  clipboard?: StandbyClipboard;
  canCapture?: () => Promise<boolean>;
  readLockState?: () => Promise<'locked' | 'unlocked' | 'unavailable'>;
  lockState?: () => Promise<'locked' | 'unlocked' | 'unavailable'>;
  lockScreenServiceReady?: () => Promise<boolean>;
  windowsSupport?: () => Promise<'ready' | 'missing' | 'installRequired' | 'unavailable'>;
  hostMute?: {
    available(): Promise<boolean>;
    set(enabled: boolean): Promise<void>;
  };
  readonly platform: NodeJS.Platform;
  listDisplays(): Promise<RemoteDesktopDisplay[]>;
  canControl(): Promise<boolean>;
  readFrame?(
    displayId: string,
    cursorOverlay?: boolean,
    signal?: AbortSignal,
    lease?: string,
  ): Promise<string | RemoteDesktopCursorFrame | null>;
  startInput?(displayId: string, onFailure?: () => void, lease?: string): Promise<void>;
  switchInput?(displayId: string, lease?: string): Promise<boolean>;
  editableAvailable?(): Promise<boolean>;
  editableAt?(displayId: string, x: number, y: number): Promise<boolean>;
  dropFolder?(displayId: string, point: { x: number; y: number }): Promise<string>;
  explorerFiles?: ExplorerFiles;
  injectInput?(events: DesktopInput[], displayId?: string): void | Promise<boolean>;
  stopInput?(lease?: string, displayId?: string): void;
  releaseInput?(): Promise<void>;
  lockScreen?(isCurrent: () => boolean, signal: AbortSignal): Promise<void>;
  displayModesAvailable?(): Promise<boolean>;
  displayModes?(displayId: string): Promise<RemoteDesktopDisplayMode[]>;
  displayPresent?(displayId: string): Promise<boolean>;
  setDisplayMode?(
    displayId: string,
    modeId: string,
    beforeChange: () => void,
    expected?: { width: number; height: number },
  ): Promise<void>;
  restoreDisplayMode?(
    displayId: string,
    modeId: string,
    beforeChange: () => void,
    expected?: { width: number; height: number },
  ): Promise<void>;
  viewerDisplayAvailable?(): Promise<boolean>;
  createViewerDisplay?(
    sourceDisplayId: string,
    isCurrent: () => boolean,
    onFailure: () => void,
  ): Promise<ViewerDisplayHandle>;
  systemAudioAvailable?(): Promise<boolean>;
  resolveVideoSource?(
    lease: RemoteDesktopLease,
    settings?: RemoteDesktopVideoSettings,
    context?: ResolveVideoSourceContext,
  ): Promise<NativeVideoSource>;
  startVideoPump?(
    lease: RemoteDesktopLease,
    sink: ExternalVideoSink,
    settings?: RemoteDesktopVideoSettings,
    context?: ResolveVideoSourceContext,
  ): void;
  setVideoPumpHidden?(lease: string, hidden: boolean): void;
  setVideoPumpBackground?(lease: string, background: boolean): void;
  stopVideoPump?(lease?: string): void;
  loadIceServers?(): Promise<DesktopIceServer[]>;
  requestKeyframe?(lease: string): void;
  setDisplayAwake?(awake: boolean): void;
  isAwayPrivacyCoverActive?(): boolean;
}

export interface RemoteDesktopServiceOptions {
  directFiles?(peer: string): boolean;
  adapter: PlatformDesktopAdapter;
  loadDesktopVideoIce?: (peerDeviceId: string) => Promise<DesktopVideoIceConfig>;
  getSettings: () => RemoteDaemonSettings;
  credentialProvider?: RemoteCredentialProvider;
  mediaBinaryPath?: string;
  mediaClient?: NativeMediaClient;
  onActivityChanged?: (active: ActiveRemoteDesktopSummary | null) => void;
  now?: () => number;
}

interface MediaOffer {
  lease: string;
  attemptId?: string;
  retireSent?: boolean;
  userStopped?: boolean;
  resumeSnapshotsAt?: number;
  previewSent?: boolean;
}

function isCredentialRequest(value: unknown): value is { op: 'credential'; version?: unknown; kind?: unknown } {
  return (
    value !== null &&
    typeof value === 'object' &&
    'op' in value &&
    (value as { op?: unknown }).op === 'credential'
  );
}

export class RemoteDesktopService {
  readonly controller: RemoteDesktopController;
  readonly media: NativeMediaClient;
  private readonly adapter: PlatformDesktopAdapter;
  private readonly getSettings: () => RemoteDaemonSettings;
  private readonly credentialProvider?: RemoteCredentialProvider;
  private readonly onActivityChanged?: (active: ActiveRemoteDesktopSummary | null) => void;
  private readonly now: () => number;
  private readonly pendingOffers = new Map<string, MediaOffer>();
  private readonly mediaOffers = new Map<string, MediaOffer>();
  private readonly stoppedOffers = new Map<string, MediaOffer>();
  private readonly macSnapshots = new Map<string, AbortController>();
  private activeConnectedAt = 0;
  private displayAwake = false;
  private pendingPermissions?: Promise<{ capture: boolean; control: boolean }>;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;

  constructor(options: RemoteDesktopServiceOptions) {
    this.adapter = options.adapter;
    this.getSettings = options.getSettings;
    this.credentialProvider = options.credentialProvider;
    this.onActivityChanged = options.onActivityChanged;
    this.now = options.now ?? (() => Date.now());

    this.media =
      options.mediaClient ??
      new NativeMediaClient({
        binaryPath: options.mediaBinaryPath,
        callbacks: {
          onInput: (lease, sequence, events, unordered) => {
            try {
              this.controller.input(lease, sequence, events, unordered);
            } catch {
            }
          },
          onViewHeartbeat: (lease) => {
            this.controller.viewHeartbeat(lease);
          },
          onConnectionState: (lease, state) => {
            if (state === 'connected') this.controller.viewHeartbeat(lease);
          },
          onChannelRequest: (lease, id, request) => {
            void this.handleMediaChannelRequest(lease, id, request);
          },
          onKeyframeNeeded: (lease) => {
            if (this.controller.hasLease(lease)) this.adapter.requestKeyframe?.(lease);
          },
          onStopped: (lease, reason) => {
            const offer = this.mediaOffers.get(lease);
            if (reason === 'command-stop' && !offer?.retireSent) return;
            const userStopped = reason === 'capture-user-stopped';
            if (offer) {
              if (userStopped) offer.userStopped = true;
              this.stoppedOffers.set(lease, offer);
              this.retireMedia(offer, userStopped);
            }
            if (userStopped) {
              this.stopLeaseByUser(lease);
            }
          },
          onExit: () => {
            for (const offer of Array.from(this.mediaOffers.values())) {
              this.retireMedia(offer, false);
            }
          },
        },
      });

    const privacy = this.adapter.platform === 'win32' ? this.adapter.privacy : undefined;
    const clipboard = this.adapter.clipboard;
    const nativeFileBoard = clipboard && this.adapter.platform === 'win32'
      ? desktopFileClipboard(clipboard.ports.clipboardVersion, () => []) : undefined;
    let clipboardAvailable = false;
    this.controller = new RemoteDesktopController({
      multiDisplay: true,
      directFiles: options.directFiles,
      files: fileClipboardSupported && this.adapter.platform === process.platform && this.adapter.injectInput
        ? new DesktopFileHost(
          (args, check) => (clipboardAvailable && nativeFileBoard ? nativeFileBoard : fileClipboard)(args, check),
          this.adapter.dropFolder,
          this.adapter.explorerFiles,
        ) : undefined,
      ...(privacy ? {
        privacyScreen: (enabled: boolean, current: () => boolean) =>
          privacy.set(enabled, current, (local) => {
            if (!current()) return;
            const ending = local
              ? this.controller.stopPrivacyByUser()
              : this.controller.privacyFailed(true);
            void ending.catch(() => console.warn('[cindy-remote-daemon] privacy stop failed'));
          }),
        stopPrivacyScreen: () => { void privacy.stop(); },
      } : {}),
      get clipboard() { return clipboardAvailable ? clipboard?.ports.clipboard : undefined; },
      get clipboardContent() { return clipboardAvailable ? clipboard?.ports.clipboardContent : undefined; },
      get clipboardVersion() { return clipboardAvailable ? clipboard?.ports.clipboardVersion : undefined; },
      stopClipboardVersion: clipboard?.ports.stopClipboardVersion,
      authorized: (peer) => this.isAuthorized(peer),
      ...(this.credentialProvider
        ? {
            authenticationSession: (peer: string) =>
              this.credentialProvider!.authenticationSession(peer),
          }
        : {}),
      capabilities: async (): Promise<RemoteDesktopCapabilities> => {
        const settings = this.getSettings();
        const enabled = settings.remoteControlEnabled && settings.remoteDesktopEnabled;
        const [displays, canControl] = await Promise.all([
          enabled ? this.adapter.listDisplays() : [],
          enabled && this.adapter.canControl(),
        ]);
        const canConfigure = canControl && displays.length > 0;
        const [supportsClipboard, displayModes, viewerDisplay, systemAudio, hostMute, privacyScreen] = await Promise.all([
          canControl && clipboard?.supported(),
          canConfigure && this.adapter.displayModes && this.adapter.setDisplayMode &&
            this.adapter.displayModesAvailable?.().catch(() => false),
          canConfigure && this.adapter.createViewerDisplay && this.adapter.viewerDisplayAvailable?.().catch(() => false),
          displays.length > 0 && this.adapter.systemAudioAvailable?.().catch(() => false),
          canControl && this.adapter.hostMute?.available(),
          canConfigure && privacy?.available(),
        ]);
        clipboardAvailable = !!supportsClipboard;
        return {
          version: 1,
          enabled,
          canControl,
          ...(canControl ? { extendedKeys: true } : {}),
          ...(displayModes ? { displayModes: true } : {}),
          ...(viewerDisplay ? { viewerDisplay: true, viewerDisplayRestore: true } : {}),
          ...(systemAudio ? { systemAudio: true } : {}),
          ...(hostMute ? { hostMute: true } : {}),
          ...(privacyScreen
            ? {
                privacyScreen: true,
                privacyScreenOnStart: Boolean(this.adapter.startInput && this.adapter.injectInput &&
                  (await this.adapter.canCapture?.() ?? true)),
              } : {}),
          platform: this.adapter.platform,
          displays,
          automaticReconnect: true,
          connectionTakeover: true,
          lockOnExit: typeof this.adapter.lockScreen === 'function',
          idleLock: typeof this.adapter.lockScreen === 'function',
          videoSettings: true,
          trickleIce: true,
          iceRegion: true,
          iceTransportPolicy: true,
          backgroundViewing: true,
          cursorOverlay: true,
          channelRequests: true,
          signalingContinuity: true,
          viewerHidden: true,
          ...(clipboardAvailable ? {
            clipboardText: true,
            clipboardContent: true,
            clipboardSync: true,
            clipboardInline: true,
            clipboardClear: true,
            clipboardEmptyIsCleared: true,
          } : {}),
        };
      },
      listDisplays: () => this.adapter.listDisplays(),
      frame: async (displayId, cursorOverlay, lease) => {
        if (!this.adapter.readFrame) return null;
        if (this.adapter.platform !== 'darwin') {
          const frameCurrent = () => {
            if (lease && !this.controller.hasLease(lease)) throw new Error('DESKTOP_LEASE_EXPIRED');
          };
          let frame: string | RemoteDesktopCursorFrame | null;
          try {
            frame = await this.adapter.readFrame(displayId, cursorOverlay, undefined, lease);
          } catch (error) {
            await this.diagnoseWindowsCaptureFailure('frame', error, frameCurrent);
            throw error;
          }
          const empty = frame === null || frame === '' || (typeof frame === 'object' && !frame.jpeg);
          if (this.adapter.platform === 'win32' && empty) {
            await this.diagnoseWindowsCaptureFailure(
              'frame',
              new Error('DESKTOP_VIDEO_UNAVAILABLE'),
              frameCurrent,
            );
          }
          return frame;
        }
        const offer = lease ? this.mediaOffers.get(lease) : undefined;
        if (offer && offer.resumeSnapshotsAt && this.now() < offer.resumeSnapshotsAt) {
          if (offer.previewSent || !offer.attemptId || offer.retireSent || this.pendingOffers.has(offer.lease)) return null;
          const jpeg = await this.media.startupPreview?.(offer.lease, offer.attemptId).catch(() => null);
          if (!jpeg || this.mediaOffers.get(offer.lease) !== offer || offer.retireSent ||
              !this.controller.hasLease(offer.lease)) return null;
          offer.previewSent = true;
          return jpeg;
        }
        const snapshotKey = lease ?? displayId;
        this.macSnapshots.get(snapshotKey)?.abort();
        const snapshot = new AbortController();
        this.macSnapshots.set(snapshotKey, snapshot);
        try {
          const frame = await this.adapter.readFrame(displayId, cursorOverlay, snapshot.signal);
          return snapshot.signal.aborted ? null : frame;
        } finally {
          if (this.macSnapshots.get(snapshotKey) === snapshot) this.macSnapshots.delete(snapshotKey);
        }
      },
      ...(this.adapter.hostMute ? {
        hostMute: (enabled) => this.adapter.hostMute!.set(enabled),
        stopHostMute: () => this.adapter.hostMute!.set(false),
      } : {}),
      editableAvailable: this.adapter.editableAvailable,
      editableAt: this.adapter.editableAt,
      startInput: async (displayId, _window, lease) => {
        if (!this.adapter.startInput) return;
        await this.adapter.startInput(displayId, () => {
          void this.controller.releaseControl();
        }, lease);
      },
      ...(this.adapter.switchInput
        ? {
            switchInput: (displayId, lease) => this.adapter.switchInput!(displayId, lease),
          }
        : {}),
      input: (events, _sequence, displayId) => {
        if (!this.adapter.injectInput) return;
        return this.adapter.injectInput(events, displayId);
      },
      stopInput: (lease, displayId) => {
        if (!lease || !this.controller.state) clipboard?.stop();
        this.adapter.stopInput?.(lease, displayId);
      },
      releaseInput: this.adapter.releaseInput
        ? () => this.adapter.releaseInput!()
        : undefined,
      lockScreen: this.adapter.lockScreen
        ? (isCurrent, signal) => this.adapter.lockScreen!(isCurrent, signal)
        : undefined,
      ...(this.adapter.displayModes && this.adapter.setDisplayMode
        ? {
            displayModes: (displayId: string) => this.adapter.displayModes!(displayId),
            displayPresent: this.adapter.displayPresent
              ? (displayId: string) => this.adapter.displayPresent!(displayId)
              : undefined,
            resolution: (displayId: string, modeId: string, beforeChange: () => void, expected?: { width: number; height: number }) =>
              this.adapter.setDisplayMode!(displayId, modeId, beforeChange, expected),
            restoreResolution: this.adapter.restoreDisplayMode
              ? (displayId: string, modeId: string, beforeChange: () => void, expected?: { width: number; height: number }) =>
                  this.adapter.restoreDisplayMode!(displayId, modeId, beforeChange, expected)
              : undefined,
          }
        : {}),
      ...(this.adapter.createViewerDisplay
        ? { createViewerDisplay: this.adapter.createViewerDisplay }
        : {}),
      offer: async (lease, sdp, settings, cursorOverlay, attemptId, ice) => {
        if (this.pendingOffers.has(lease.lease)) throw new Error('DESKTOP_VIDEO_BUSY');
        const offer: MediaOffer = { lease: lease.lease, attemptId };
        this.pendingOffers.set(lease.lease, offer);
        let replacedNativeLease: string | null = null;
        let capturePhase = false;
        const requireCurrentLease = () => {
          if (!this.controller.hasLease(offer.lease) || this.pendingOffers.get(offer.lease) !== offer ||
            (ice && !this.isAuthorized(ice.peerDeviceId))) {
            throw new Error('DESKTOP_LEASE_EXPIRED');
          }
        };
        try {
          const resolveTransport = async () => {
            if (ice?.route === 'direct') return { iceServers: desktopStunServers(), relayOnly: false };
            if (this.adapter.loadIceServers) return { iceServers: await this.adapter.loadIceServers(), relayOnly: ice?.route === 'relay' };
            const config = options.loadDesktopVideoIce && ice
              ? await options.loadDesktopVideoIce(ice.peerDeviceId).catch(() => ({ kind: 'stun' as const }))
              : { kind: 'stun' as const };
            return nativeDesktopIceServers(config, ice?.region, ice?.route);
          };
          const transport = await resolveTransport();
          requireCurrentLease();
          const lastUnlockedAt = this.credentialProvider?.getLastUnlockedAt?.() ?? null;
          const recentlyUnlocked =
            lastUnlockedAt !== null && this.now() - lastUnlockedAt <= RECENT_UNLOCK_WINDOW_MS;
          const systemAudio = Boolean(
            settings?.audio === true &&
            (await this.adapter.systemAudioAvailable?.().catch(() => false)),
          );
          requireCurrentLease();
          const videoContext: ResolveVideoSourceContext = {
            cursorOverlay: cursorOverlay === true,
            postUnlockDelayMs: recentlyUnlocked ? POST_UNLOCK_CAPTURE_SETTLE_MS : 0,
            ...(systemAudio ? { systemAudio: true } : {}),
          };
          capturePhase = true;
          const videoSource = this.adapter.resolveVideoSource
            ? await this.adapter.resolveVideoSource(lease, settings, videoContext)
            : { kind: 'external' as const };
          requireCurrentLease();
          for (const [activeLease, activeOffer] of Array.from(this.mediaOffers.entries())) {
            if (activeLease !== offer.lease && !this.controller.hasLease(activeLease)) {
              this.retireMedia(activeOffer);
            }
          }
          const existingOffer = this.mediaOffers.get(offer.lease);
          if (existingOffer?.retireSent) {
            if (await this.media.ping() !== 'pong') throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
            requireCurrentLease();
          }
          if (existingOffer) {
            replacedNativeLease = existingOffer.lease;
            this.retireMedia(existingOffer, false);
          }
          this.stoppedOffers.delete(offer.lease);
          this.mediaOffers.set(offer.lease, offer);
          const protectMacCaptureStartup = () => {
            if (this.adapter.platform !== 'darwin' || videoSource.kind !== 'h264-command') return;
            offer.resumeSnapshotsAt = this.now() + MAC_VIDEO_STARTUP_MS + (videoContext.postUnlockDelayMs ?? 0);
            this.macSnapshots.get(offer.lease)?.abort();
          };
          protectMacCaptureStartup();
          const requireCurrentMedia = () => {
            requireCurrentLease();
            if (this.mediaOffers.get(offer.lease) !== offer) throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
          };
          const offerSettings = settings ? { ...settings, audio: systemAudio } : settings;
          const answer = await this.media.offer({
            lease: offer.lease,
            attemptId,
            sdp,
            ...transport,
            settings: offerSettings,
            cursorOverlay: cursorOverlay === true,
            videoSource,
          }, requireCurrentMedia);
          replacedNativeLease = null;
          requireCurrentMedia();
          protectMacCaptureStartup();
          if (videoSource.kind === 'external' && this.adapter.startVideoPump) {
            const current = (target: string) => target === offer.lease &&
              this.mediaOffers.get(target) === offer && this.controller.hasLease(target);
            const sink: ExternalVideoSink = {
              pushJpegFrame: (targetLease, jpegBase64, durationMs, cursor) =>
                current(targetLease) && this.media.pushJpegFrame(targetLease, jpegBase64, durationMs, cursor),
              pushH264Frame: (targetLease, data, durationMs, cursor) => {
                if (current(targetLease)) this.media.pushH264Frame(targetLease, data, durationMs, cursor);
              },
              updateCursor: (targetLease, cursor) => current(targetLease) && this.media.updateCursor(targetLease, cursor),
              canAcceptVideoUpdate: () => this.media.canAcceptVideoUpdate(),
              onVideoDrain: (listener) => this.media.onVideoDrain(listener),
            };
            this.adapter.startVideoPump(lease, sink, settings, videoContext);
          }
          return answer;
        } catch (error) {
          this.retireMedia(offer);
          if (offer.userStopped && !this.mediaOffers.has(offer.lease)) {
            void this.media.stop(offer.lease).catch(() => {});
          }
          if (replacedNativeLease && replacedNativeLease !== offer.lease && !this.mediaOffers.has(replacedNativeLease)) {
            void this.media.stop(replacedNativeLease).catch(() => {});
          }
          if (capturePhase) {
            await this.diagnoseWindowsCaptureFailure('offer', error, requireCurrentLease);
          }
          throw error;
        } finally {
          if (this.pendingOffers.get(offer.lease) === offer) this.pendingOffers.delete(offer.lease);
        }
      },
      ice: async (request: RemoteDesktopIceRequest): Promise<RemoteDesktopIceReply> => {
        if (request.retire) return this.retireAttempt(request);
        return this.media.ice({
          lease: request.lease,
          attemptId: request.attemptId,
          candidates: request.candidates,
          after: request.after,
        });
      },
      stopVideo: (lease) => this.cancelVideo(lease),
      viewerHidden: async (lease, hidden) => {
        this.adapter.setVideoPumpHidden?.(lease, hidden);
        await this.media.setViewerHidden(lease, hidden);
      },
      videoBackground: async (lease, background) => {
        this.adapter.setVideoPumpBackground?.(lease, background);
        await this.media.setBackgroundViewing(lease, background);
      },
      changed: () => {
        const summary = this.getActiveSummary();
        if (summary && this.activeConnectedAt === 0) {
          this.activeConnectedAt = this.now();
        } else if (!summary) {
          this.activeConnectedAt = 0;
        }
        this.syncDisplayAwake(summary !== null);
        this.syncTickTimer();
        this.onActivityChanged?.(summary);
      },
    });
  }

  private syncDisplayAwake(active: boolean): void {
    if (this.displayAwake === active) return;
    this.displayAwake = active;
    try {
      this.adapter.setDisplayAwake?.(active);
    } catch {
    }
  }

  start(): void {
    this.started = true;
    this.syncTickTimer();
  }

  isTickTimerRunning(): boolean {
    return this.tickTimer !== null;
  }

  private syncTickTimer(): void {
    const shouldTick =
      this.started && (this.controller.state !== null || this.isAwayPrivacyCoverActive());
    if (shouldTick) {
      if (!this.tickTimer) {
        this.tickTimer = setInterval(() => {
          this.controller.tick();
          this.syncTickTimer();
        }, 1000);
        this.tickTimer.unref?.();
      }
      return;
    }
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  async warmMedia(): Promise<NativeMediaReadyInfo> {
    return this.media.ensureStarted();
  }

  private async handleMediaChannelRequest(
    lease: string,
    id: string,
    rawRequest: unknown,
  ): Promise<void> {
    const state = this.controller.state;
    if (!state || !this.controller.hasLease(lease)) {
      this.media.sendChannelReply(lease, {
        type: 'reply',
        id,
        ok: false,
        error: 'DESKTOP_LEASE_EXPIRED',
      });
      return;
    }
    try {
      const request = parseRemoteDesktopRequest(rawRequest);
      if (
        !('lease' in request) ||
        request.lease !== lease ||
        !isRemoteDesktopChannelRequest(request)
      ) {
        throw new Error('INVALID_REQUEST');
      }
      const result = await this.handleControllerRequest(state.peer, request, 'media');
      this.media.sendChannelReply(lease, {
        type: 'reply',
        id,
        ok: true,
        result,
      });
    } catch (err) {
      this.media.sendChannelReply(lease, {
        type: 'reply',
        id,
        ok: false,
        error: err instanceof Error ? err.message : 'DESKTOP_REQUEST_FAILED',
      });
    }
  }

  private async handleControllerRequest(
    peer: string,
    raw: unknown,
    source: 'relay' | 'media',
  ): Promise<unknown> {
    const result = await this.controller.request(peer, raw, source);
    if (
      raw &&
      typeof raw === 'object' &&
      (raw as { op?: unknown }).op === 'start' &&
      result &&
      typeof result === 'object' &&
      typeof (result as { lease?: unknown }).lease === 'string'
    ) {
      if (this.activeConnectedAt === 0) this.activeConnectedAt = this.now();
      this.syncTickTimer();
      this.onActivityChanged?.(this.getActiveSummary());
    }
    return result;
  }

  private isAuthorized(peer: string): boolean {
    const settings = this.getSettings();
    return settings.remoteControlEnabled &&
      settings.remoteDesktopEnabled &&
      !settings.revokedControllers.includes(peer);
  }

  async handleRequest(
    peer: string,
    raw: unknown,
    source: 'relay' | 'media' = 'relay',
  ): Promise<unknown> {
    if (isCredentialRequest(raw)) {
      if (!this.isAuthorized(peer)) throw new Error('DESKTOP_DISABLED');
      if (raw.version === 1 && raw.kind === 'status') {
        const state = this.credentialProvider
          ? await this.credentialProvider.readLockState()
          : 'unavailable';
        return { version: 1, state };
      }
      if (raw.version === 1 && raw.kind === 'prepare') {
        if (!this.credentialProvider) throw new Error('CREDENTIAL_UNAVAILABLE');
        const descriptor = await this.credentialProvider.prepare();
        return { version: 1, ready: true, descriptor };
      }
      if (!this.credentialProvider) {
        throw new Error('CREDENTIAL_UNAVAILABLE');
      }
      try {
        return await this.credentialProvider.handleCredentialRequest(peer, raw, (body) =>
          this.handleControllerRequest(peer, body, source),
        );
      } finally {
        this.syncTickTimer();
        this.onActivityChanged?.(this.getActiveSummary());
      }
    }
    return this.handleControllerRequest(peer, raw, source);
  }

  private async retireAttempt({ lease, attemptId }: RemoteDesktopIceRequest): Promise<RemoteDesktopIceReply> {
    const active = this.mediaOffers.get(lease);
    const offer = active ?? this.stoppedOffers.get(lease);
    if (!offer || offer.lease !== lease || offer.attemptId !== attemptId || this.pendingOffers.has(lease))
      throw new Error('DESKTOP_VIDEO_STOPPED');
    if (active === offer) {
      this.pendingOffers.set(lease, offer);
      try {
        await this.media.retire(lease, () => {
          if (this.mediaOffers.get(lease) !== offer || this.pendingOffers.get(lease) !== offer || !this.controller.hasLease(lease))
            throw new Error('DESKTOP_VIDEO_STOPPED');
          offer.retireSent = true;
        });
        if (this.pendingOffers.get(lease) !== offer) throw new Error('DESKTOP_VIDEO_STOPPED');
        this.retireMedia(offer, false);
        this.stoppedOffers.set(lease, offer);
      } finally {
        if (this.pendingOffers.get(lease) === offer) this.pendingOffers.delete(lease);
      }
    }
    return { attemptId, complete: true, next: 0, candidates: [] };
  }

  private cancelVideo(lease?: string): void {
    if (lease !== undefined) {
      this.macSnapshots.get(lease)?.abort();
      this.macSnapshots.delete(lease);
      this.pendingOffers.delete(lease);
      this.stoppedOffers.delete(lease);
      const offer = this.mediaOffers.get(lease);
      if (offer) this.retireMedia(offer);
      else this.adapter.stopVideoPump?.(lease);
      return;
    }
    for (const snapshot of this.macSnapshots.values()) snapshot.abort();
    this.macSnapshots.clear();
    this.pendingOffers.clear();
    this.stoppedOffers.clear();
    for (const offer of Array.from(this.mediaOffers.values())) this.retireMedia(offer);
    this.adapter.stopVideoPump?.();
  }

  private retireMedia(offer: MediaOffer, stopNative = true): void {
    if (this.mediaOffers.get(offer.lease) !== offer) return;
    this.mediaOffers.delete(offer.lease);
    this.adapter.stopVideoPump?.(offer.lease);
    if (stopNative) void this.media.stop(offer.lease);
  }

  permissions() {
    if (this.adapter.platform !== 'darwin') return this.probePermissions();
    return this.pendingPermissions ??= this.probePermissions().finally(() => {
      this.pendingPermissions = undefined;
    });
  }

  private async readAdapterLockState(): Promise<'locked' | 'unlocked' | 'unavailable'> {
    if (this.adapter.platform !== 'win32') return 'unavailable';
    const read = this.adapter.readLockState ?? this.adapter.lockState;
    if (read) return read().catch(() => 'unavailable' as const);
    if (this.credentialProvider) {
      return this.credentialProvider.readLockState().catch(() => 'unavailable' as const);
    }
    return 'unavailable';
  }

  private async readLockScreenServiceReady(): Promise<boolean> {
    if (this.adapter.platform !== 'win32') return false;
    if (this.adapter.lockScreenServiceReady) {
      return this.adapter.lockScreenServiceReady().catch(() => false);
    }
    if (this.adapter.windowsSupport) {
      return (await this.adapter.windowsSupport().catch(() => 'unavailable' as const)) === 'ready';
    }
    if (this.adapter.canCapture) {
      return this.adapter.canCapture().catch(() => false);
    }
    return false;
  }

  private async diagnoseWindowsCaptureFailure(
    op: 'offer' | 'frame',
    error: unknown,
    ensureCurrent: () => void,
  ): Promise<void> {
    if (this.adapter.platform !== 'win32') return;
    const message = error instanceof Error ? error.message : String(error ?? '');
    if (
      message === 'DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED' ||
      WINDOWS_CAPTURE_PASSTHROUGH_ERRORS.has(message)
    ) {
      return;
    }
    const lockState = await this.readAdapterLockState();
    ensureCurrent();
    if (lockState !== 'locked') return;
    const serviceReady = await this.readLockScreenServiceReady();
    ensureCurrent();
    if (serviceReady) return;
    console.warn('[cindy-remote-daemon] Windows capture requires lock-screen service on locked desktop', {
      op,
      lockState,
    });
    throw new Error('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
  }

  private async probePermissions() {
    const [capture, control] = await Promise.all([this.adapter.canCapture?.() ?? true, this.adapter.canControl()]);
    if (this.adapter.platform !== 'win32') return { capture, control };
    const hasLockInfo =
      typeof this.adapter.readLockState === 'function' ||
      typeof this.adapter.lockState === 'function' ||
      typeof this.adapter.lockScreenServiceReady === 'function' ||
      typeof this.adapter.windowsSupport === 'function' ||
      Boolean(this.credentialProvider);
    if (!hasLockInfo) return { capture, control };
    const lockState = await this.readAdapterLockState();
    const lockScreenServiceReady = await this.readLockScreenServiceReady();
    return { capture, control, lockState, lockScreenServiceReady };
  }

  hasActiveSession(): boolean {
    return this.controller.state !== null;
  }

  hasActiveCredentialSession(): boolean {
    return this.credentialProvider?.hasActiveAuthSessions() === true;
  }

  isAwayPrivacyCoverActive(): boolean {
    return this.adapter.isAwayPrivacyCoverActive?.() === true;
  }

  getActiveSummary(): ActiveRemoteDesktopSummary | null {
    const state = this.controller.state;
    const displayId = this.controller.displayId;
    const lease = this.controller.leaseId;
    if (!state || !displayId || !lease) return null;
    const leases = this.controller.activeLeases.map((entry) => entry.lease);
    return {
      lease,
      ...(leases.length > 1 ? { leases } : {}),
      peer: state.peer,
      displayId,
      controlling: state.controlling,
      ...(this.controller.privacyActive ? { privacyActive: true as const } : {}),
      connectedAt: this.activeConnectedAt || this.now(),
    };
  }

  signalingLost(peer?: string): void {
    this.controller.signalingLost(peer);
  }

  stopLeaseByUser(lease: string): boolean {
    if (!lease || !this.controller.hasLease(lease)) return false;
    this.controller.stopByUser();
    return true;
  }

  stop(peer?: string, lockScreen?: boolean, reason: DesktopStopReason = 'host-stop'): void {
    this.controller.stop(peer, lockScreen, reason);
    if (peer) {
      void this.credentialProvider?.closePeer(peer).catch(() => {});
    } else if (reason === 'shutdown') {
      void this.credentialProvider?.closeAll().catch(() => {});
    }
    this.syncTickTimer();
  }

  async stopAndRestore(): Promise<void> {
    await this.controller.stopAndRestore();
    void this.credentialProvider?.closeAll().catch(() => {});
    this.syncTickTimer();
  }

  dispose(): void {
    this.started = false;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.controller.stop(undefined, undefined, 'shutdown');
    this.syncDisplayAwake(false);
    this.cancelVideo();
    this.credentialProvider?.dispose();
    this.media.dispose();
  }
}
