import { hasWindowsMuteDiagnostic } from '../../../../remote-daemon/src/platform/windowsMute.js';
import type { DesktopFileHost } from './desktopFilesTransportCore';
import { ClipboardTransfer } from './clipboardTransfer';
import { createHash, randomUUID } from 'node:crypto';
import { createLogger } from '../logger';
import { DesktopHeartbeatHistory } from '../../shared/remoteDesktopDiagnostics';
import type { ViewerDisplayHandle } from './viewerDisplay';
import {
  distinguishDesktopDisplays,
  parseRemoteDesktopRequest,
  REMOTE_DESKTOP_CHANNEL_TIMEOUT_MS,
  REMOTE_DESKTOP_INVOKE_MS,
  REMOTE_DESKTOP_LEASE_MS,
  REMOTE_DESKTOP_MAX_FRAME_BYTES,
  type DesktopInput,
  type RemoteDesktopWindow,
  type RemoteDesktopCursorFrame,
  type RemoteClipboardContent,
  type RemoteDesktopVideoSettings,
  type RemoteDesktopDisplayMode,
  type RemoteDesktopCapabilities,
  type RemoteDesktopDisplay,
  type RemoteWindowDisplay,
  type RemoteDesktopRequest,
  type RemoteDesktopLease,
  type RemoteDesktopPermissions,
  type RemoteDesktopIceRequest,
  type RemoteDesktopIceReply,
  type RemoteDesktopLeaseScreen,
  type RemoteLiveScreen,
  type DesktopIceRouteOverride,
  desktopPermissionReady,
  isLiveScreenOnlyInput,
} from '@cindy/device-link';

const log = createLogger('remote-desktop:controller');
const PRIVACY_START_TIMEOUT_MS = 8_000;

export type DesktopStopReason =
  | 'host-stop'
  | 'authorization-lost'
  | 'authentication-changed'
  | 'handoff-ended'
  | 'heartbeat-expired'
  | 'idle-timeout'
  | 'peer-offline'
  | 'signaling-lost'
  | 'peer-closed'
  | 'capture-exited'
  | 'capture-stop'
  | 'user-stop'
  | 'remote-stop'
  | 'privacy-exit'
  | 'privacy-failed'
  | 'takeover'
  | 'resume-replaced'
  | 'shutdown'
  | 'disabled'
  | 'display-changed'
  | 'display-failed'
  | 'input-failed'
  | 'screen-ended';
const RESUMABLE_AFTER_COVER: ReadonlySet<DesktopStopReason> = new Set([
  'heartbeat-expired',
  'peer-offline',
  'signaling-lost',
  'privacy-failed',
]);

export interface DesktopHandoffWindow {
  requestId: string;
  windowId: number;
  pid: number;
  displayId: string;
  app: string;
  title?: string;
  width: number;
  height: number;
}

export interface DesktopLiveScreen {
  screen: RemoteDesktopLeaseScreen;
  width: number;
  height: number;
  shape?(): { width: number; height: number } | null;
  watchShape?(listener: (shape: { width: number; height: number }) => void): () => void;
}

const SCREEN_SHAPE_WAIT_MS = 6000;

function refusedOnLiveScreen(
  screen: RemoteDesktopLeaseScreen,
  event: { kind: string } & Record<string, unknown>,
): boolean {
  switch (event.kind) {
    case 'move':
    case 'button':
    case 'scroll':
      return true;
    case 'press':
      return !screen.buttons.some((button) => button.id === event.button);
    case 'touch':
      return (event.touches as unknown[]).length > screen.maxTouches;
    case 'key':
    case 'text':
      return !screen.keyboard;
    default:
      return false;
  }
}

const LIVE_SCREEN_OPS = new Set([
  'stop',
  'heartbeat',
  'control',
  'presentation',
  'input',
  'offer',
  'ice',
  'viewerHidden',
  'screenShape',
]);

const HANDOFF_WINDOW_OPS = new Set([
  'stop',
  'heartbeat',
  'control',
  'presentation',
  'input',
  'offer',
  'ice',
  'viewerHidden',
  'frame',
]);

function handoffPaste(request: { op: string; action?: unknown }): boolean {
  return request.op === 'clipboard' && request.action === 'paste';
}

export interface DesktopOfferIceContext {
  peerDeviceId: string;
  region?: string;
  route?: DesktopIceRouteOverride;
}

export interface DesktopControllerDeps {
  prepare?(current: () => boolean): Promise<void>;
  windowAction?(
    action: 'list' | 'activate' | 'desktop' | 'workspaceLeft' | 'workspaceRight' | 'omarchyMenu',
    id: string | undefined,
    displayId: string,
    current: () => boolean,
  ): Promise<RemoteDesktopWindow[] | null>;
  stopWindowActions?(): Promise<void>;
  authorized(peer: string): boolean;
  authenticationSession?(peer: string): string | null;
  capabilities(): Promise<RemoteDesktopCapabilities>;
  permissions?(action: 'check' | 'guide'): Promise<RemoteDesktopPermissions>;
  frame(
    displayId: string,
    cursorOverlay?: boolean,
    lease?: string,
  ): Promise<string | RemoteDesktopCursorFrame | null>;
  startInput(displayId: string, window?: DesktopHandoffWindow): Promise<void>;
  handoffWindow?(requestId: string, peer: string): Promise<DesktopHandoffWindow | null>;
  handoffCurrent?(requestId: string): boolean;
  handoffEnded?(requestId: string): void;
  liveScreens?: {
    list(): Promise<RemoteLiveScreen[]>;
    open(plugin: string, id: string, ended: () => void, identity?: string): Promise<DesktopLiveScreen>;
    close(): void;
  };
  input(events: DesktopInput[], sequence?: number): void | Promise<boolean>;
  windowDisplay?: {
    switchInput(displayId: string): Promise<boolean>;
    moveHere(displayId: string): Promise<boolean>;
    notify(lease: string, target: RemoteWindowDisplay): void;
  };
  stopInput(): void;
  releaseInput?(): Promise<void>;
  stopVideo(): void;
  pauseVideo?(): boolean;
  resumeVideo?(display: RemoteDesktopDisplay): Promise<boolean>;
  protectOnExit?(isCurrent: () => boolean, signal: AbortSignal): Promise<'covered' | void>;
  lockScreen?(isCurrent: () => boolean, signal: AbortSignal): Promise<void>;
  coverLockFailure?(): Promise<void>;
  hostIdle?(): { awayAfterMs: number; keepWhileWorking: boolean } | null;
  exitCoverUp?(): boolean;
  exitProtection?(): 'privacy-screen' | 'lock' | undefined;
  offer(
    lease: RemoteDesktopLease,
    sdp: string,
    settings?: RemoteDesktopVideoSettings,
    cursorOverlay?: boolean,
    attemptId?: string,
    ice?: DesktopOfferIceContext,
  ): Promise<string>;
  ice?(request: RemoteDesktopIceRequest): Promise<RemoteDesktopIceReply>;
  editableAvailable?(): Promise<boolean>;
  editableAt?(displayId: string, x: number, y: number): Promise<boolean>;
  displayModes?(displayId: string): Promise<RemoteDesktopDisplayMode[]>;
  displayPresent?(displayId: string): boolean | Promise<boolean>;
  resolution?(
    displayId: string,
    modeId: string,
    beforeChange: () => void,
    expected?: { width: number; height: number },
  ): Promise<void>;
  restoreResolution?(
    displayId: string,
    modeId: string,
    beforeChange: () => void,
    expected: { width: number; height: number },
  ): Promise<void>;
  createViewerDisplay?(
    displayId: string,
    isCurrent: () => boolean,
    onFailure: () => void,
  ): Promise<ViewerDisplayHandle>;
  clipboard?(
    action: 'copy' | 'paste',
    text: string | undefined,
    isCurrent: () => boolean,
    options?: { transient?: boolean },
  ): Promise<string | void>;
  clipboardContent?(
    action: 'copy' | 'paste',
    content: RemoteClipboardContent | undefined,
    isCurrent: () => boolean,
    options?: { sync?: boolean; version?: string },
  ): Promise<RemoteClipboardContent | { version: string } | void>;
  files?: DesktopFileHost;
  directFiles?(peer: string): boolean;
  clipboardVersion?(): Promise<string>;
  stopClipboardVersion?(): void;
  privacyScreen?(enabled: boolean, isCurrent: () => boolean, purpose?: 'protected-start'): Promise<void>;
  stopPrivacyScreen?(): void;
  hostMute?(enabled: boolean): Promise<void>;
  stopHostMute?(): Promise<void>;
  viewerHidden?(lease: string, hidden: boolean): Promise<void>;
  videoBackground?(lease: string, background: boolean): void;
  changed(): void;
  now?: () => number;
}

export class RemoteDesktopController {
  private liveShape: DesktopLiveScreen['shape'] = undefined;
  private watchLiveShape: DesktopLiveScreen['watchShape'] = undefined;
  private active:
    | (RemoteDesktopLease & {
        peer: string;
        sourceDisplayId: string;
        windowSequence?: number;
        windowTarget?: { hint: RemoteWindowDisplay; expires: number };
        expires: number;
        lastInputAt: number;
        idleTimeoutMinutes?: number;
        hostIdle?: boolean;
        diagnostics: {
          id: string;
          startedAt: number;
          heartbeats: DesktopHeartbeatHistory;
          stopReason?: DesktopStopReason;
        };
        sequence: number;
        moveSequence: number;
        lastClick?: {
          x: number;
          y: number;
          generation: number;
          delivered: Promise<boolean>;
        };
        authenticationSession: string | undefined;
        backgroundViewing?: boolean;
        mediaHeartbeatAt?: number;
        clipboardSync?: boolean;
        hostMute?: boolean;
        lockOnExit?: boolean;
        privacyLockOnExit?: boolean;
        handoff?: DesktopHandoffWindow;
      })
    | null = null;
  private idleStopped = new Set<string>();
  private starting = false;
  private viewerDisplay: ViewerDisplayHandle | null = null;
  private viewerDisplaySourceId: string | null = null;
  private lastReplacedDisplay: { fromId: string; toId: string } | null = null;
  private viewerDisplayCreating: Promise<void> | null = null;
  private displayRestoring: Promise<{ fromId: string; toId: string } | null> | null = null;
  private originalResolution: {
    displayId: string;
    modeId: string;
    width: number;
    height: number;
  } | null = null;
  private resolutionWrite: Promise<void> | null = null;
  private displayChanging = false;
  private switchingScreen = false;
  private viewerGeometryManaged = false;
  private locking = false;
  private lockAbort: AbortController | null = null;
  private stopping: Promise<void> | null = null;
  private startingPeer: string | null = null;
  private framePending = false;
  private clipboardPending = false;
  private syncGeneration = 0;
  private pendingPrivacy: { peer: string; current(): boolean; cancel(): void } | null = null;
  private readonly protectedPeers = new Set<string>();
  private privacyGeneration = 0;
  private privacyOperation: { enabled: boolean; promise: Promise<{ enabled: boolean }> } | null =
    null;
  private stopClipboardSync(): void {
    this.syncGeneration++;
    this.deps.stopClipboardVersion?.();
    if (this.active) this.active.clipboardSync = false;
  }
  private async clearSafety(preservePrivacy = false): Promise<void> {
    if (!preservePrivacy) {
      this.privacyGeneration++;
      this.privacyOperation = null;
    }
    this.stopClipboardSync();
    try {
      if (!preservePrivacy) this.deps.stopPrivacyScreen?.();
    } finally {
      await Promise.all([this.deps.stopHostMute?.(), this.deps.stopWindowActions?.()]);
    }
  }
  private revokeControl(preserveSafety = false, cancelRecovery = !preserveSafety): Promise<void> {
    if (cancelRecovery) this.settleInputRecovery('cancelled');
    if (this.active) {
      this.active.controlling = false;
      this.active.windowSequence = undefined;
      this.active.windowTarget = undefined;
    }
    this.controlRevocation++;
    this.controlGeneration++;
    this.clipboardTransfer.reset();
    this.deps.files?.reset();
    this.deps.stopInput();
    const restoring = preserveSafety
      ? Promise.resolve()
      : this.clearSafety(this.active?.privacyActive).catch((error) => {
          if (!hasWindowsMuteDiagnostic(error)) log.warn('Safety restoration failed after control loss', error);
          throw error;
        });
    if (!preserveSafety) {
      this.trackSafetyRestoration(restoring);
    }
    this.deps.changed();
    return restoring;
  }
  private trackSafetyRestoration(restoring: Promise<void>): void {
    const settled = restoring.catch(() => {});
    const chain = (this.safetyRestoring ?? Promise.resolve()).then(() => settled);
    this.safetyRestoring = chain;
    void chain.finally(() => {
      if (this.safetyRestoring === chain) this.safetyRestoring = null;
    });
  }
  private async waitForSafetyRestoration(): Promise<boolean> {
    if (!this.safetyRestoring) return false;
    while (this.safetyRestoring) {
      const pending: Promise<void> = this.safetyRestoring;
      await pending;
      if (this.safetyRestoring === pending) break;
    }
    return true;
  }
  private settleInputRecovery(outcome: 'completed' | 'cancelled'): void {
    const recovery = this.inputRecovery;
    if (!recovery) return;
    this.inputRecovery = null;
    recovery.settle(outcome);
  }
  private clipboardTransfer = new ClipboardTransfer();
  private lastFrame = -Infinity;
  private controlGeneration = 0;
  private controlRevocation = 0;
  private inputStarting: Promise<void> | null = null;
  private startGeneration = 0;
  private inputRecoveryUsed = false;
  private safetyRestoring: Promise<void> | null = null;
  private inputRecovery: {
    active: NonNullable<RemoteDesktopController['active']>;
    promise: Promise<'completed' | 'cancelled'>;
    settle: (outcome: 'completed' | 'cancelled') => void;
  } | null = null;
  private userStopped = new Map<string, string>();
  private coveredExits = new Map<string, string>();
  private lastEnded: { peer: string; lease: string } | null = null;
  constructor(private readonly deps: DesktopControllerDeps) {}
  get state(): { peer: string; controlling: boolean } | null {
    this.tick();
    return this.active ? { peer: this.active.peer, controlling: this.active.controlling } : null;
  }
  get displayId(): string | null {
    return this.active?.display.id ?? null;
  }
  get leaseId(): string | null {
    return this.active?.lease ?? null;
  }
  get privacyActive(): boolean {
    return this.active?.privacyActive === true;
  }
  get changingDisplay(): boolean {
    return this.displayChanging && !this.switchingScreen;
  }
  displayGeometryMatches(id: string, width: number, height: number, tolerance = 0): boolean {
    const display = this.active?.display;
    const limit = Math.max(0, tolerance);
    return (
      this.viewerGeometryManaged &&
      display?.id === id &&
      Math.abs(display.width - width) <= limit &&
      Math.abs(display.height - height) <= limit
    );
  }
  hasLease(lease: string): boolean {
    this.tick();
    return this.active?.lease === lease && !(this.locking && this.active.privacyActive);
  }
  handoffWindow(lease: string): DesktopHandoffWindow | null {
    return this.active?.lease === lease ? (this.active.handoff ?? null) : null;
  }
  liveScreen(lease: string): RemoteDesktopLeaseScreen | null {
    return this.active?.lease === lease ? (this.active.screen ?? null) : null;
  }
  endHandoff(requestId: string): void {
    const active = this.active;
    if (active?.handoff?.requestId === requestId)
      void this.stop(active.peer, false, 'handoff-ended');
  }
  get viewOnlyBackground(): boolean {
    return this.active?.backgroundViewing === true && !this.active.controlling;
  }
  isBackgroundViewing(lease: string): boolean {
    return this.active?.lease === lease && this.active.backgroundViewing === true;
  }
  private setBackgroundViewing(
    active: NonNullable<RemoteDesktopController['active']>,
    enabled: boolean,
  ) {
    if ((active.backgroundViewing === true) === enabled) return;
    active.backgroundViewing = enabled;
    this.deps.videoBackground?.(active.lease, enabled);
  }
  private idleNow(): number {
    return this.deps.now?.() ?? performance.now();
  }
  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
  private authenticationSession(peer: string): string | undefined {
    if (!this.deps.authenticationSession) return undefined;
    try {
      const session = this.deps.authenticationSession(peer);
      if (typeof session === 'string' && session.length > 0) return session;
    } catch {
    }
    throw new Error('DESKTOP_AUTHENTICATION_REQUIRED');
  }
  private authenticationCurrent(peer: string, session: string | undefined): boolean {
    try {
      return this.authenticationSession(peer) === session;
    } catch {
      return false;
    }
  }
  tick(): void {
    if (this.pendingPrivacy && !this.pendingPrivacy.current()) this.pendingPrivacy.cancel();
    const active = this.active;
    if (!active) return;
    if (!this.deps.authorized(active.peer)) {
      this.lockAbort?.abort();
      void this.stop(undefined, false, 'authorization-lost');
    } else if (!this.authenticationCurrent(active.peer, active.authenticationSession)) {
      this.lockAbort?.abort();
      void this.stop(undefined, false, 'authentication-changed');
    } else if (active.handoff && this.deps.handoffCurrent?.(active.handoff.requestId) === false) {
      void this.stop(undefined, false, 'handoff-ended');
    } else if (!this.locking && this.idleExpired(active)) {
      this.idleStopped.add(active.peer);
      this.userStopped.set(active.peer, active.lease);
      void this.stop(active.peer, true, 'idle-timeout');
    } else if (!this.locking && active.expires <= this.now()) {
      void this.stop(undefined, undefined, 'heartbeat-expired');
    }
  }
  private idleExpired(active: NonNullable<RemoteDesktopController['active']>): boolean {
    if (!active.hostIdle) {
      return Boolean(
        active.idleTimeoutMinutes &&
          this.idleNow() - active.lastInputAt >= active.idleTimeoutMinutes * 60_000,
      );
    }
    const policy = this.deps.hostIdle?.() ?? { awayAfterMs: 10 * 60_000, keepWhileWorking: false };
    if (policy.keepWhileWorking) {
      active.lastInputAt = this.idleNow();
      return false;
    }
    return this.idleNow() - active.lastInputAt >= policy.awayAfterMs;
  }
  signalingLost(peer?: string): void {
    this.tick();
    const active = this.active;
    if (
      active &&
      (!peer || active.peer === peer) &&
      ((active.backgroundViewing && !active.controlling) ||
        (active.mediaHeartbeatAt !== undefined &&
          this.now() - active.mediaHeartbeatAt < REMOTE_DESKTOP_LEASE_MS))
    )
      return;
    this.stop(peer, undefined, peer ? 'peer-offline' : 'signaling-lost');
  }
  stop(
    peer?: string,
    lockScreen = this.exitLockEnabled(),
    reason: DesktopStopReason = 'host-stop',
  ): Promise<void> {
    if (this.pendingPrivacy && (!peer || peer === this.pendingPrivacy.peer)) {
      this.pendingPrivacy.cancel();
      return Promise.resolve();
    }
    const localUserStop = reason === 'user-stop' || reason === 'privacy-exit';
    if (peer && this.active?.peer !== peer) {
      if (localUserStop) {
        this.startGeneration++;
        this.startingPeer = null;
      } else if (this.startingPeer === peer) {
        this.startingPeer = null;
      }
      return Promise.resolve();
    }
    const cancelsStarting =
      reason !== 'takeover' &&
      reason !== 'resume-replaced' &&
      (localUserStop || !peer || this.startingPeer === peer);
    if (cancelsStarting) {
      this.startGeneration++;
      if (localUserStop || !peer || this.startingPeer === peer) this.startingPeer = null;
    }
    if (this.stopping) return this.stopping;
    const active = this.active;
    if (['heartbeat-expired', 'peer-offline', 'signaling-lost', 'peer-closed', 'resume-replaced', 'remote-stop'].includes(reason))
      this.deps.files?.disconnect();
    else if (['authorization-lost', 'authentication-changed', 'user-stop', 'disabled', 'shutdown', 'takeover'].includes(reason))
      this.deps.files?.reset(true);
    if (active && reason === 'takeover') {
      this.userStopped.set(active.peer, active.lease);
    }
    if (active && !active.diagnostics.stopReason) {
      active.diagnostics.stopReason = reason;
      const at = this.now();
      const heartbeats = active.diagnostics.heartbeats.snapshot();
      try {
        log.debug('lease stopping', {
          at,
          session: active.diagnostics.id,
          reason,
          lockScreen,
          controlling: active.controlling,
          backgroundViewing: active.backgroundViewing === true,
          startedAt: active.diagnostics.startedAt,
          expiresAt: active.expires,
          heartbeats,
        });
      } catch {
      }
    }
    const protect =
      reason === 'privacy-exit'
        ? this.lockOrCover()
        : reason === 'shutdown'
          ? this.deps.lockScreen
          : this.deps.protectOnExit ?? this.deps.lockScreen;
    if (active && lockScreen && protect) {
      if (active.idleTimeoutMinutes || active.hostIdle)
        this.userStopped.set(active.peer, active.lease);
      let covered = false;
      this.locking = true;
      const cancellation = new AbortController();
      this.lockAbort = cancellation;
      active.controlling = false;
      this.controlRevocation++;
      this.controlGeneration++;
      this.deps.files?.reset();
      this.settleInputRecovery('cancelled');
      this.deps.stopInput();
      if (active.privacyActive) this.deps.stopVideo();
      const pending = Promise.resolve()
        .then(() =>
          protect(
            () =>
              this.active === active &&
              !cancellation.signal.aborted &&
              this.deps.authorized(active.peer) &&
              this.authenticationCurrent(active.peer, active.authenticationSession),
            cancellation.signal,
          ),
        )
        .then((outcome) => {
          covered = outcome === 'covered';
        })
        .finally(async () => {
          this.stopping = null;
          this.lockAbort = null;
          this.locking = false;
          if (this.active === active) await this.stop(active.peer, false, reason);
          if (
            covered &&
            RESUMABLE_AFTER_COVER.has(reason) &&
            this.userStopped.get(active.peer) === active.lease
          )
            this.coveredExits.set(active.peer, active.lease);
        });
      this.stopping = pending;
      void pending.catch(() => log.warn('Screen lock failed while ending remote desktop'));
      return pending;
    }
    if (this.active) this.lastEnded = { peer: this.active.peer, lease: this.active.lease };
    this.clipboardTransfer.reset();
    this.deps.files?.reset();
    this.controlRevocation++;
    this.controlGeneration++;
    this.settleInputRecovery('cancelled');
    this.active = null;
    let restoring: Promise<void>;
    try {
      try {
        this.stopTransport();
      } finally {
        restoring = this.clearSafety().catch((error) => {
          if (!hasWindowsMuteDiagnostic(error)) log.warn('Safety restoration failed after stop');
        });
        this.trackSafetyRestoration(restoring);
      }
      if (active?.handoff) this.deps.handoffEnded?.(active.handoff.requestId);
      if (active?.screen) this.deps.liveScreens?.close();
      this.viewerDisplay?.dispose();
      if (!this.viewerDisplay?.restore) this.clearViewerDisplay();
      if (this.viewerDisplay || this.viewerDisplayCreating || this.originalResolution)
        void this.restoreStoppedDisplay().catch(() => {});
      this.viewerGeometryManaged = false;
    } catch (cleanupError) {
      try {
        this.deps.changed();
      } catch (notificationError) {
        throw new AggregateError([cleanupError, notificationError], 'Remote desktop stop failed');
      }
      throw cleanupError;
    }
    this.deps.changed();
    return restoring;
  }
  private stopTransport(): void {
    try {
      this.deps.stopVideo();
    } finally {
      this.deps.stopInput();
    }
  }
  private resumeOverCover(peer: string): boolean {
    const stopped = this.userStopped.get(peer);
    return (
      stopped !== undefined &&
      this.coveredExits.get(peer) === stopped &&
      this.deps.exitCoverUp?.() === true
    );
  }
  private lockOrCover(): DesktopControllerDeps['lockScreen'] {
    const { lockScreen, coverLockFailure } = this.deps;
    if (!lockScreen || !coverLockFailure) return lockScreen;
    return async (isCurrent, signal) => {
      try {
        await lockScreen(isCurrent, signal);
      } catch (error) {
        log.warn('Privacy exit lock not confirmed; keeping the desktop covered', error);
        await coverLockFailure().catch(() => {
          throw error;
        });
      }
    };
  }
  private exitLockEnabled(): boolean {
    if (this.active?.lockOnExit !== undefined) return this.active.lockOnExit;
    return (
      this.active?.privacyLockOnExit === true ||
      Boolean(this.active?.idleTimeoutMinutes || this.active?.hostIdle)
    );
  }
  private holdVideo(keepVideo: boolean | undefined): boolean {
    if (keepVideo && this.deps.pauseVideo?.()) return true;
    this.deps.stopVideo();
    return false;
  }
  private async resumeVideo(display: RemoteDesktopDisplay): Promise<boolean> {
    if (await this.deps.resumeVideo?.(display).catch(() => false)) return true;
    this.deps.stopVideo();
    return false;
  }
  private async temporaryResolution(
    peer: string,
    active: NonNullable<RemoteDesktopController['active']>,
    modeId: string,
    keepVideo?: boolean,
    control?: boolean,
    source: 'relay' | 'media' = 'relay',
  ): Promise<RemoteDesktopLease> {
    if (!active.controlling) throw new Error('DESKTOP_VIEW_ONLY');
    if (!this.deps.resolution || !this.deps.displayModes)
      throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    if (this.inputStarting || this.clipboardPending || this.locking || this.starting)
      throw new Error('DESKTOP_DISPLAY_BUSY');
    const generation = this.controlGeneration;
    const current = () => {
      this.tick();
      return this.active === active && active.controlling && this.controlGeneration === generation;
    };
    const requireCurrent = () => {
      if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
    };
    this.displayChanging = true;
    try {
      this.deps.stopInput();
      const videoKept = this.holdVideo(keepVideo);
      await this.clearSafety();
      requireCurrent();
      await this.deps.releaseInput?.();
      requireCurrent();
      if (this.viewerDisplay) {
        if (!this.viewerDisplay.restore) throw new Error('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE');
        const restored = await this.viewerDisplay.restore(current);
        requireCurrent();
        if (restored.width <= 0 || restored.height <= 0) {
          throw new Error('DESKTOP_DISPLAY_MISSING');
        }
        active.sourceDisplayId = restored.id;
        active.display = restored;
        this.rebindOriginalResolution(restored.id);
        this.clearViewerDisplay();
      }
      const modes = await this.deps.displayModes(active.sourceDisplayId);
      requireCurrent();
      const original = modes.find((mode) => mode.current);
      const selected = modes.find((mode) => mode.id === modeId);
      if (!original || !selected) throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
      this.originalResolution ??= {
        displayId: active.sourceDisplayId,
        modeId: original.id,
        width: original.width,
        height: original.height,
      };
      this.resolutionWrite = this.deps.resolution(
        active.sourceDisplayId,
        modeId,
        requireCurrent,
        selected,
      );
      await this.resolutionWrite;
      requireCurrent();
      const display = {
        id: active.sourceDisplayId,
        name: active.display.name,
        width: selected.width,
        height: selected.height,
      };
      const resumed = videoKept && (await this.resumeVideo(display));
      requireCurrent();
      active.display = display;
      this.viewerGeometryManaged = true;
      active.controlling = false;
      this.controlRevocation++;
      this.controlGeneration++;
      this.deps.files?.reset();
      this.deps.changed();
      const reply: RemoteDesktopLease = {
        lease: active.lease,
        display: active.display,
        controlling: false,
        ...(resumed ? { videoKept: true } : {}),
      };
      return control ? await this.withControl(peer, active, reply, source) : reply;
    } catch (error) {
      if (this.active === active) this.stop(peer, false, 'display-failed');
      throw error;
    } finally {
      this.resolutionWrite = null;
      this.displayChanging = false;
    }
  }
  private clearViewerDisplay(): void {
    this.viewerDisplay = null;
    this.viewerDisplaySourceId = null;
  }
  private rebindOriginalResolution(displayId: string): void {
    if (this.originalResolution) {
      this.originalResolution = { ...this.originalResolution, displayId };
    }
  }
  private resolveStartDisplay(
    displays: readonly RemoteDesktopDisplay[],
    displayId: string,
    allowReplacement: boolean,
    replacedDisplay: { fromId: string; toId: string } | null,
  ): { displayId: string; display: RemoteDesktopDisplay | undefined } {
    const direct = displays.find((d) => d.id === displayId);
    if (direct || !allowReplacement) return { displayId, display: direct };
    const replacement = replacedDisplay ?? this.lastReplacedDisplay;
    if (replacement && displayId === replacement.fromId) {
      const replaced = displays.find((d) => d.id === replacement.toId);
      if (replaced) return { displayId: replacement.toId, display: replaced };
    }
    return { displayId, display: undefined };
  }
  private restoreStoppedDisplay(): Promise<{ fromId: string; toId: string } | null> {
    if (this.displayRestoring) return this.displayRestoring;
    if (
      this.active ||
      (!this.viewerDisplay && !this.viewerDisplayCreating && !this.originalResolution)
    ) {
      return Promise.resolve(null);
    }
    const pending = (async (): Promise<{ fromId: string; toId: string } | null> => {
      if (this.viewerDisplayCreating) await this.viewerDisplayCreating.catch(() => {});
      if (this.resolutionWrite) await this.resolutionWrite.catch(() => {});
      const handle = this.viewerDisplay;
      const fromId = this.viewerDisplaySourceId;
      const restored = await handle?.restore?.(() => !this.active && this.viewerDisplay === handle);
      if (this.viewerDisplay === handle) this.clearViewerDisplay();
      if (restored?.id) this.rebindOriginalResolution(restored.id);
      const replaced =
        fromId && restored?.id && restored.id !== fromId
          ? { fromId, toId: restored.id }
          : null;
      if (handle) this.lastReplacedDisplay = replaced;
      const original = this.originalResolution;
      if (original) {
        if ((await this.deps.displayPresent?.(original.displayId)) !== false)
          await (this.deps.restoreResolution ?? this.deps.resolution)!(
            original.displayId,
            original.modeId,
            () => {
              if (this.active || this.originalResolution !== original)
                throw new Error('DESKTOP_LEASE_EXPIRED');
            },
            original,
          );
        if (this.originalResolution === original) this.originalResolution = null;
      }
      return replaced;
    })();
    this.displayRestoring = pending;
    void pending
      .finally(() => {
        if (this.displayRestoring === pending) this.displayRestoring = null;
      })
      .catch(() => {});
    return pending;
  }
  async stopAndRestore(): Promise<void> {
    try {
      await this.stop(undefined, undefined, 'shutdown');
    } finally {
      await this.restoreStoppedDisplay();
    }
  }
  async releaseControl(recoverInput = false): Promise<void> {
    this.pendingPrivacy?.cancel();
    const active = this.active;
    if (!active || (!active.controlling && !this.inputStarting)) return;
    const recover =
      recoverInput &&
      active.controlling &&
      !this.inputStarting &&
      !this.inputRecoveryUsed &&
      !this.starting &&
      !this.displayChanging &&
      !active.backgroundViewing;
    let recovery: NonNullable<RemoteDesktopController['inputRecovery']> | null = null;
    let recoveryOutcome: 'completed' | 'cancelled' = 'cancelled';
    if (recover) {
      this.inputRecoveryUsed = true;
      let settle!: (outcome: 'completed' | 'cancelled') => void;
      const promise = new Promise<'completed' | 'cancelled'>((resolve) => {
        settle = resolve;
      });
      recovery = { active, promise, settle };
      this.inputRecovery = recovery;
    }
    try {
      const restoring = this.revokeControl(recover, !recover);
      const generation = this.controlGeneration;
      await restoring;
      if (
        !recover ||
        this.starting ||
        this.displayChanging ||
        this.active !== active ||
        generation !== this.controlGeneration
      )
        return;
      this.require(active.peer, active.lease);
      const restarting = this.takeControl(active.peer, active, true, 'relay');
      const restartGeneration = this.controlGeneration;
      try {
        await restarting;
        recoveryOutcome = 'completed';
      } catch (error) {
        if (this.active === active && restartGeneration === this.controlGeneration) {
          await this.revokeControl(false, false);
          recoveryOutcome = 'completed';
        }
        throw error;
      }
    } catch (error) {
      if (recover) log.debug('Input recovery deferred', error);
    } finally {
      if (recovery) {
        if (this.inputRecovery === recovery) this.inputRecovery = null;
        recovery.settle(recoveryOutcome);
      }
    }
  }
  private controlWaitBudgetMs(source: 'relay' | 'media'): number {
    return source === 'media' ? REMOTE_DESKTOP_CHANNEL_TIMEOUT_MS : REMOTE_DESKTOP_INVOKE_MS;
  }
  private async takeControl(
    peer: string,
    active: NonNullable<RemoteDesktopController['active']>,
    recovering = false,
    source: 'relay' | 'media' = 'relay',
  ): Promise<void> {
    if (this.locking) throw new Error('DESKTOP_BUSY');
    const queuedAt = performance.now();
    const awaited = this.controlRevocation;
    let inFlight = this.inputStarting;
    while (inFlight) {
      await inFlight.catch(() => {});
      if (this.active !== active) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (awaited !== this.controlRevocation)
        throw new Error(
          this.userStopped.get(peer) === active.lease
            ? 'DESKTOP_STOPPED'
            : 'DESKTOP_LEASE_EXPIRED',
        );
      if (active.controlling) {
        this.require(peer, active.lease);
        this.deps.changed();
        return;
      }
      if (performance.now() - queuedAt >= this.controlWaitBudgetMs(source))
        throw new Error('DESKTOP_INPUT_UNAVAILABLE');
      inFlight = this.inputStarting;
    }
    if (!recovering) this.inputRecoveryUsed = false;
    this.setBackgroundViewing(active, false);
    this.clipboardTransfer.reset();
    this.deps.files?.reset();
    const generation = ++this.controlGeneration;
    if (!active.controlling) {
      let settle!: () => void;
      const starting = new Promise<void>((resolve) => {
        settle = resolve;
      });
      this.inputStarting = starting;
      try {
        if (!active.screen)
          await (active.handoff
            ? this.deps.startInput(active.display.id, active.handoff)
            : this.deps.startInput(active.display.id));
        if (
          generation !== this.controlGeneration ||
          this.active !== active ||
          !this.deps.authorized(peer)
        ) {
          this.deps.stopInput();
          throw new Error(
            this.userStopped.get(peer) === active.lease
              ? 'DESKTOP_STOPPED'
              : 'DESKTOP_LEASE_EXPIRED',
          );
        }
        this.require(peer, active.lease);
        active.controlling = true;
      } catch (error) {
        if (!recovering && this.active === active && generation === this.controlGeneration)
          await this.clearSafety(active.privacyActive).catch((restoreError) => {
            if (!hasWindowsMuteDiagnostic(restoreError)) {
              log.warn('Safety restoration failed after control reacquisition', restoreError);
            }
          });
        throw error;
      } finally {
        this.inputStarting = null;
        settle();
      }
    }
    this.deps.changed();
  }
  private async withControl(
    peer: string,
    active: NonNullable<RemoteDesktopController['active']>,
    reply: RemoteDesktopLease,
    source: 'relay' | 'media' = 'relay',
  ): Promise<RemoteDesktopLease> {
    try {
      await this.takeControl(peer, active, false, source);
    } catch (error) {
      if (this.active !== active) throw error;
    }
    return { ...reply, controlling: active.controlling };
  }
  stopByUser(): void {
    const target = this.active ?? this.lastEnded;
    if (target) this.userStopped.set(target.peer, target.lease);
    this.stop(undefined, undefined, 'user-stop');
  }
  async stopPrivacyByUser(): Promise<void> {
    const active = this.active;
    if (!active || !this.exitLockEnabled()) {
      this.stopByUser();
      return;
    }
    const ending = this.stop(active.peer, true, 'privacy-exit');
    this.userStopped.set(active.peer, active.lease);
    try {
      await ending;
    } finally {
      if (this.active === active) this.stop(active.peer, undefined, 'user-stop');
    }
  }
  privacyFailed(terminateOnly = false): Promise<void> {
    this.pendingPrivacy?.cancel();
    if (this.active?.privacyActive) terminateOnly = true;
    const active = this.active;
    if (!active) return Promise.resolve();
    if (terminateOnly) this.userStopped.set(active.peer, active.lease);
    return this.stop(active.peer, terminateOnly ? false : undefined, 'privacy-failed');
  }
  private require(peer: string, lease: string) {
    this.tick();
    if (this.userStopped.get(peer) === lease)
      throw new Error(this.idleStopped.has(peer) ? 'DESKTOP_IDLE_TIMEOUT' : 'DESKTOP_STOPPED');
    const active = this.active;
    if (!active || active.peer !== peer || active.lease !== lease || (this.locking && active.privacyActive))
      throw new Error('DESKTOP_LEASE_EXPIRED');
    return active;
  }
  viewHeartbeat(lease: string): void {
    this.tick();
    const active = this.active;
    if (active?.lease !== lease) return;
    active.mediaHeartbeatAt = this.now();
    if (active.backgroundViewing && !active.controlling) {
      active.expires = this.now() + REMOTE_DESKTOP_LEASE_MS;
      active.diagnostics.heartbeats.add({ receivedAt: this.now(), result: 'media-accepted' });
    }
  }
  windowFocused(id: string, serial: number): void {
    this.tick();
    const active = this.active;
    if (!this.deps.windowDisplay || !active?.controlling || active.handoff || active.screen ||
        active.backgroundViewing || this.displayChanging || active.windowSequence !== serial ||
        active.display.id === id) return;
    const hint = { id, serial };
    active.windowTarget = { hint, expires: this.now() + 5000 };
    this.deps.windowDisplay.notify(active.lease, hint);
  }
  private windowHint(active: NonNullable<RemoteDesktopController['active']>): RemoteWindowDisplay | undefined {
    return active.controlling && !active.backgroundViewing && active.windowTarget &&
      active.windowTarget.expires > this.now() ? active.windowTarget.hint : undefined;
  }
  private async switchDisplay(
    peer: string,
    active: NonNullable<RemoteDesktopController['active']>,
    request: Extract<RemoteDesktopRequest, { op: 'switchDisplay' }>,
  ): Promise<RemoteDesktopLease | null> {
    if (!active.controlling || active.backgroundViewing) throw new Error('DESKTOP_VIEW_ONLY');
    const adapter = this.deps.windowDisplay;
    if (!adapter) throw new Error('DESKTOP_INPUT_UNSUPPORTED');
    const checkAvailable = () => {
      if (this.displayChanging || this.inputStarting || this.clipboardPending ||
          this.privacyOperation || this.locking || this.starting) throw new Error('DESKTOP_DISPLAY_BUSY');
    };
    checkAvailable();
    if (this.viewerDisplay || this.originalResolution) return null;
    const generation = this.controlGeneration;
    const current = () => this.require(peer, request.lease) === active &&
      generation === this.controlGeneration && active.controlling && !active.backgroundViewing;
    const matches = () => {
      const hint = this.windowHint(active);
      return request.serial === undefined || (hint?.serial === request.serial && hint.id === request.displayId);
    };
    if (!matches()) return null;
    const caps = await this.deps.capabilities();
    const display = caps.displays.find((item) => item.id === request.displayId);
    if (!current() || !caps.enabled || !caps.canControl) throw new Error('DESKTOP_LEASE_EXPIRED');
    if (!matches()) return null;
    if (!display) throw new Error('DESKTOP_DISPLAY_BUSY');
    checkAvailable();
    if (this.viewerDisplay || this.originalResolution) return null;
    this.switchingScreen = this.displayChanging = true;
    active.lastClick = undefined;
    active.windowSequence = undefined;
    active.windowTarget = undefined;
    let inputSwitched: boolean | undefined;
    try {
      inputSwitched = await adapter.switchInput(display.id);
      if (!inputSwitched) throw new Error('DESKTOP_DISPLAY_BUSY');
      if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      active.display = display;
      active.sourceDisplayId = display.id;
      this.viewerGeometryManaged = false;
      const videoKept = this.holdVideo(true) && await this.resumeVideo(display);
      if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      this.deps.changed();
      return { lease: active.lease, display, controlling: true, videoKept };
    } catch (error) {
      if (inputSwitched !== false && this.active === active)
        void this.stop(peer, false, 'display-failed');
      throw error;
    } finally {
      this.switchingScreen = this.displayChanging = false;
    }
  }
  input(lease: string, sequence: number, events: unknown, unordered = false): void {
    const active = this.active;
    if (!active)
      throw new Error(
        [...this.userStopped.values()].includes(lease)
          ? 'DESKTOP_STOPPED'
          : 'DESKTOP_LEASE_EXPIRED',
      );
    const request = parseRemoteDesktopRequest({ op: 'input', lease, sequence, events });
    if (request.op !== 'input') return;
    this.require(active.peer, lease);
    if (this.displayChanging) return;
    if (!active.controlling) throw new Error('DESKTOP_VIEW_ONLY');
    if (
      request.events.some((event) =>
        active.screen ? refusedOnLiveScreen(active.screen, event) : isLiveScreenOnlyInput(event),
      )
    )
      throw new Error('INVALID_REQUEST');
    if (unordered) {
      if (
        !request.events.every(
          (event) =>
            event.kind === 'move' ||
            (event.kind === 'touch' &&
              event.touches.every(
                (touch) => touch.phase === 'moved' || touch.phase === 'stationary',
              )),
        )
      )
        throw new Error('INVALID_REQUEST');
      if (sequence <= active.moveSequence) return;
      active.moveSequence = sequence;
    } else {
      if (sequence <= active.sequence) return;
      active.sequence = sequence;
    }
    const generation = this.controlGeneration;
    const follow = this.deps.windowDisplay && !active.handoff && !active.screen;
    if (follow && request.events.some((event) => event.kind !== 'move' && event.kind !== 'release')) {
      active.windowSequence = sequence;
      active.windowTarget = undefined;
    }
    active.lastClick = undefined;
    const delivered = follow ? this.deps.input(request.events, sequence) : this.deps.input(request.events);
    const last = request.events.at(-1);
    active.lastClick =
      this.deps.editableAt && last?.kind === 'button' && last.button === 0 && !last.down
        ? {
            x: last.x,
            y: last.y,
            generation,
            delivered: Promise.resolve(delivered).then(
              (value) => this.deps.editableAvailable ? value === true : value !== false,
              () => false,
            ),
          }
        : undefined;
    if (request.events.some((event) => event.kind !== 'release'))
      active.lastInputAt = this.idleNow();
    if (generation === this.controlGeneration) this.inputRecoveryUsed = false;
  }
  async request(peer: string, raw: unknown, source: 'relay' | 'media' = 'relay'): Promise<unknown> {
    const request = parseRemoteDesktopRequest(raw);
    this.tick();
    if (request.op === 'capabilities') {
      const session = this.authenticationSession(peer);
      if (session !== undefined && !this.deps.authorized(peer)) throw new Error('DESKTOP_DISABLED');
      const viewerDisplay = this.viewerDisplay;
      const caps = await this.deps.capabilities();
      const editableClick = this.deps.editableAt && (!this.deps.editableAvailable ||
        (caps.enabled && caps.canControl && await this.deps.editableAvailable()));
      if (!this.authenticationCurrent(peer, session))
        throw new Error('DESKTOP_AUTHENTICATION_REQUIRED');
      if (session !== undefined && !this.deps.authorized(peer)) throw new Error('DESKTOP_DISABLED');
      const publicDisplays = caps.displays.filter(
        (display) =>
          display.id !== viewerDisplay?.displayId && display.id !== this.viewerDisplay?.displayId,
      );
      const advertised = { ...caps };
      delete advertised.privacyScreenOnStart;
      if (publicDisplays.length && this.deps.authorized(peer) && this.canStartPrivately(caps))
        advertised.privacyScreenOnStart = true;
      return {
        ...advertised,
        ...(this.deps.files && caps.enabled && caps.canControl ? { desktopFiles: true, desktopFileStream: true, desktopFileDirect: true } : {}),
        displays: distinguishDesktopDisplays(publicDisplays),
        automaticReconnect: true,
        idleLock: Boolean(this.deps.lockScreen && caps.lockOnExit !== false),
        ...(this.deps.lockScreen && this.deps.hostIdle?.() ? { hostIdle: true } : {}),
        ...(this.deps.lockScreen && this.deps.exitProtection?.()
          ? { exitProtection: this.deps.exitProtection() }
          : {}),
        connectionTakeover: true,
        autoControl: caps.canControl === true,
        ...(editableClick ? { editableClick: true } : {}),
        ...(this.deps.windowDisplay && caps.canControl && publicDisplays.length > 1 ? { windowDisplay: true } : {}),
        resolutionRestore: Boolean(
          caps.displayModes && this.deps.resolution && this.deps.displayModes,
        ),
        ...(this.deps.handoffWindow ? { handoffWindow: true } : {}),
        ...(this.deps.liveScreens ? { liveScreens: true } : {}),
      };
    }
    if (!this.deps.authorized(peer)) throw new Error('DESKTOP_DISABLED');
    if (request.op === 'permissions') {
      const session = this.authenticationSession(peer);
      if (!this.deps.permissions) throw new Error('DESKTOP_PERMISSIONS_UNAVAILABLE');
      const permissions = await this.deps.permissions(request.action);
      if (!this.authenticationCurrent(peer, session))
        throw new Error('DESKTOP_AUTHENTICATION_REQUIRED');
      return permissions;
    }
    if (request.op === 'screens') {
      const session = this.authenticationSession(peer);
      if (!this.deps.liveScreens) throw new Error('DESKTOP_SCREEN_UNAVAILABLE');
      const screens = await this.deps.liveScreens.list();
      if (!this.authenticationCurrent(peer, session))
        throw new Error('DESKTOP_AUTHENTICATION_REQUIRED');
      if (!this.deps.authorized(peer)) throw new Error('DESKTOP_DISABLED');
      return { screens };
    }
    if (request.op === 'start') {
      if (source === 'media' && (request.privacyScreenOnStart || this.active?.privacyActive))
        throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      const lease = request.screen
        ? await this.startScreen(peer, request)
        : await this.start(peer, request);
      if (request.privacyScreenOnStart) {
        const active = this.require(peer, lease.lease);
        if (!active.controlling || !active.privacyActive) {
          await this.stop(peer, false, 'privacy-failed');
          throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
        }
        return lease;
      }
      return request.control && this.active?.lease === lease.lease
        ? this.withControl(peer, this.active, lease, source)
        : lease;
    }
    return this.leaseRequest(peer, request, source);
  }
  private canStartPrivately(caps: RemoteDesktopCapabilities): boolean {
    return caps.platform === 'win32' && caps.enabled === true && caps.canControl === true &&
      caps.privacyScreen === true && caps.privacyScreenOnStart === true && caps.displays.length > 0 &&
      Boolean(this.deps.privacyScreen && this.deps.stopPrivacyScreen) &&
      (!caps.permissions || (desktopPermissionReady(caps.permissions.screenRecording) &&
        desktopPermissionReady(caps.permissions.accessibility)));
  }

  private async startProtected(
    candidate: NonNullable<RemoteDesktopController['active']>,
    lease: RemoteDesktopLease,
    assertCurrent: () => void,
  ): Promise<RemoteDesktopLease> {
    const { peer, authenticationSession } = candidate;
    const generation = ++this.privacyGeneration;
    const deadline = performance.now() + PRIVACY_START_TIMEOUT_MS;
    let cancelled = false;
    let input: Promise<void> | undefined;
    let rejectStart!: (reason: Error) => void;
    const cancellation = new Promise<never>((_, reject) => { rejectStart = reject; });
    const cancel = (code = 'DESKTOP_PRIVACY_UNAVAILABLE') => {
      cancelled = true;
      rejectStart(new Error(code));
    };
    const current = (): boolean => !cancelled && generation === this.privacyGeneration &&
      (this.active === candidate || (this.pendingPrivacy?.current === current &&
        this.startingPeer === peer && !this.active)) &&
      this.deps.authorized(peer) && this.authenticationCurrent(peer, authenticationSession);
    const check = () => {
      if (performance.now() >= deadline) throw new Error('DESKTOP_PRIVACY_TIMEOUT');
      assertCurrent();
      if (!current()) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    };
    this.pendingPrivacy = { peer, current, cancel };
    const timer = setTimeout(() => cancel('DESKTOP_PRIVACY_TIMEOUT'), PRIVACY_START_TIMEOUT_MS);
    const authorization = setInterval(() => {
      if (!current()) cancel();
    }, 250);
    try {
      await Promise.race([this.deps.privacyScreen!(true, current, 'protected-start'), cancellation]);
      check();
      if (this.inputStarting) throw new Error('DESKTOP_BUSY');
      input = Promise.resolve().then(() => {
        check();
        return this.deps.startInput(candidate.display.id);
      }).finally(() => {
        if (this.inputStarting === input) this.inputStarting = null;
      });
      this.inputStarting = input;
      await Promise.race([input, cancellation]);
      check();
      candidate.controlling = true;
      candidate.privacyActive = true;
      candidate.expires = this.now() + REMOTE_DESKTOP_LEASE_MS;
      this.inputRecoveryUsed = false;
      this.pendingPrivacy = null;
      this.lastReplacedDisplay = null;
      this.active = candidate;
      this.deps.changed();
      return { ...lease, controlling: true, privacyActive: true };
    } catch (error) {
      cancelled = true;
      if (this.active === candidate) {
        void this.stop(peer, false, 'privacy-failed');
      } else if (this.pendingPrivacy?.current === current) {
        this.pendingPrivacy = null;
        try {
          if (input) {
            if (this.inputStarting === input) this.inputStarting = null;
            this.deps.stopInput();
          }
        } catch {
          log.warn('Input cleanup failed after protected startup');
        }
        try {
          this.deps.stopPrivacyScreen?.();
        } catch {
          log.warn('Privacy cleanup failed after protected startup');
        }
      }
      if (error instanceof Error && error.message === 'DESKTOP_PRIVACY_TIMEOUT')
        throw new Error('DESKTOP_PRIVACY_TIMEOUT');
      throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    } finally {
      clearInterval(authorization);
      clearTimeout(timer);
    }
  }
  private async start(
    peer: string,
    request: Extract<ReturnType<typeof parseRemoteDesktopRequest>, { op: 'start' }>,
  ): Promise<RemoteDesktopLease> {
    const authenticationSession = this.authenticationSession(peer);
    if (request.resume && this.userStopped.has(peer) && !this.resumeOverCover(peer))
      throw new Error(this.idleStopped.has(peer) ? 'DESKTOP_IDLE_TIMEOUT' : 'DESKTOP_STOPPED');
    if (request.handoff !== undefined && !this.deps.handoffWindow)
      throw new Error('DESKTOP_HANDOFF_UNAVAILABLE');
    if (request.resume && request.handoff === undefined && !request.privacyScreenOnStart &&
        this.protectedPeers.has(peer)) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    const resumesActive =
      request.resume &&
      this.active?.peer === peer &&
      (request.handoff !== undefined
        ? this.active.handoff?.requestId === request.handoff
        : !this.active.handoff &&
          !this.active.screen &&
          this.active.sourceDisplayId === request.displayId);
    if (
      this.locking ||
      this.starting ||
      this.displayChanging ||
      (this.active && !request.takeover && !resumesActive)
    )
      throw new Error('DESKTOP_BUSY');
    const lastInputAt = resumesActive ? this.active!.lastInputAt : this.idleNow();
    this.starting = true;
    this.startingPeer = peer;
    const generation = this.startGeneration;
    try {
      let replacedDisplay: { fromId: string; toId: string } | null = null;
      if (
        !this.active &&
        (this.viewerDisplay ||
          this.viewerDisplayCreating ||
          this.originalResolution ||
          this.displayRestoring)
      ) {
        replacedDisplay = (await this.restoreStoppedDisplay()) ?? replacedDisplay;
      }
      if (!this.active && this.deps.prepare) {
        const current = () =>
          this.startingPeer === peer &&
          generation === this.startGeneration &&
          this.deps.authorized(peer) &&
          this.authenticationCurrent(peer, authenticationSession);
        if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
        await this.deps.prepare(current);
        if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      }
      const assertStartCurrent = (requireNoActive: boolean): void => {
        if (
          this.startingPeer !== peer ||
          generation !== this.startGeneration ||
          !this.deps.authorized(peer)
        )
          throw new Error('DESKTOP_DISABLED');
        if (!this.authenticationCurrent(peer, authenticationSession))
          throw new Error('DESKTOP_AUTHENTICATION_REQUIRED');
        if (this.locking || (requireNoActive && this.active)) throw new Error('DESKTOP_BUSY');
        if (request.resume && this.userStopped.has(peer) && !this.resumeOverCover(peer))
          throw new Error(this.idleStopped.has(peer) ? 'DESKTOP_IDLE_TIMEOUT' : 'DESKTOP_STOPPED');
      };
      const hadCleanup = Boolean(
        this.active ||
          this.safetyRestoring ||
          this.viewerDisplay ||
          this.viewerDisplayCreating ||
          this.originalResolution ||
          this.displayRestoring,
      );
      const caps = await this.deps.capabilities();
      if (!this.authenticationCurrent(peer, authenticationSession))
        throw new Error('DESKTOP_AUTHENTICATION_REQUIRED');
      let handoff: DesktopHandoffWindow | undefined;
      if (request.handoff !== undefined) {
        handoff = (await this.deps.handoffWindow!(request.handoff, peer)) ?? undefined;
        if (!handoff || handoff.requestId !== request.handoff)
          throw new Error('DESKTOP_HANDOFF_ENDED');
        if (!this.authenticationCurrent(peer, authenticationSession))
          throw new Error('DESKTOP_AUTHENTICATION_REQUIRED');
      }
      let { displayId, display } = this.resolveStartDisplay(
        caps.displays,
        handoff?.displayId ?? request.displayId,
        handoff === undefined,
        replacedDisplay,
      );
      const deferredDisplayCheck =
        !display &&
        handoff === undefined &&
        ((Boolean(this.viewerDisplay) &&
          Boolean(this.active) &&
          (request.takeover === true || resumesActive) &&
          displayId === this.active!.sourceDisplayId) ||
          (Boolean(this.displayRestoring) && displayId === this.viewerDisplaySourceId) ||
          (hadCleanup && this.lastReplacedDisplay?.fromId === displayId));
      if (!display && !deferredDisplayCheck) throw new Error('DESKTOP_DISPLAY_MISSING');
      assertStartCurrent(false);
      if (caps.permissions && !desktopPermissionReady(caps.permissions.screenRecording))
        throw new Error('DESKTOP_SCREEN_PERMISSION_REQUIRED');
      if (request.privacyScreenOnStart && !this.canStartPrivately(caps))
        throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      let stoppedActive = false;
      if (request.takeover && this.active) {
        this.userStopped.set(this.active.peer, this.active.lease);
        stoppedActive = true;
        await this.stop(this.active.peer, false, 'takeover');
      } else if (resumesActive && this.active) {
        stoppedActive = true;
        await this.stop(peer, false, 'resume-replaced');
      }
      const hadSafetyWait = await this.waitForSafetyRestoration();
      assertStartCurrent(true);
      const restoredDisplay = Boolean(
        this.viewerDisplay ||
          this.viewerDisplayCreating ||
          this.originalResolution ||
          this.displayRestoring,
      );
      if (restoredDisplay) {
        replacedDisplay = (await this.restoreStoppedDisplay()) ?? replacedDisplay;
      }
      if (hadCleanup || stoppedActive || hadSafetyWait || restoredDisplay) {
        const refreshed = await this.deps.capabilities();
        assertStartCurrent(true);
        if (refreshed.permissions && !desktopPermissionReady(refreshed.permissions.screenRecording))
          throw new Error('DESKTOP_SCREEN_PERMISSION_REQUIRED');
        if (request.privacyScreenOnStart && !this.canStartPrivately(refreshed))
          throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
        ({ displayId, display } = this.resolveStartDisplay(
          refreshed.displays,
          displayId,
          handoff === undefined,
          replacedDisplay,
        ));
        if (!display) throw new Error('DESKTOP_DISPLAY_MISSING');
      }
      if (!display) throw new Error('DESKTOP_DISPLAY_MISSING');
      if (!request.resume || this.resumeOverCover(peer)) {
        this.userStopped.delete(peer);
        this.idleStopped.delete(peer);
        this.coveredExits.delete(peer);
      }
      const lease: RemoteDesktopLease = handoff
        ? {
            lease: randomUUID(),
            display: { ...display, width: handoff.width, height: handoff.height },
            controlling: false,
            window: { app: handoff.app, ...(handoff.title ? { title: handoff.title } : {}) },
          }
        : { lease: randomUUID(), display, controlling: false };
      const candidate: NonNullable<RemoteDesktopController['active']> = {
        ...lease,
        peer,
        sourceDisplayId: display.id,
        expires: this.now() + REMOTE_DESKTOP_LEASE_MS,
        lastInputAt,
        idleTimeoutMinutes:
          !handoff && this.deps.lockScreen && !this.deps.hostIdle?.()
            ? request.idleTimeoutMinutes
            : undefined,
        hostIdle: !handoff && Boolean(this.deps.lockScreen && this.deps.hostIdle?.()),
        diagnostics: {
          id: createHash('sha256').update(lease.lease).digest('hex').slice(0, 16),
          startedAt: this.now(),
          heartbeats: new DesktopHeartbeatHistory(),
        },
        sequence: -1,
        moveSequence: -1,
        authenticationSession,
        lockOnExit: handoff ? undefined : request.lockOnExit,
        ...(handoff ? { handoff } : {}),
      };
      if (request.privacyScreenOnStart) {
        this.protectedPeers.add(peer);
        return await this.startProtected(candidate, lease, () => assertStartCurrent(true));
      }
      if (!handoff) this.protectedPeers.delete(peer);
      this.lastReplacedDisplay = null;
      this.active = candidate;
      this.deps.changed();
      return lease;
    } finally {
      this.starting = false;
      this.startingPeer = null;
    }
  }
  private async startScreen(
    peer: string,
    request: Extract<ReturnType<typeof parseRemoteDesktopRequest>, { op: 'start' }>,
  ): Promise<RemoteDesktopLease> {
    const target = request.screen!;
    const authenticationSession = this.authenticationSession(peer);
    if (!this.deps.liveScreens) throw new Error('DESKTOP_SCREEN_UNAVAILABLE');
    if (request.resume && this.userStopped.has(peer) && !this.resumeOverCover(peer)) throw new Error('DESKTOP_STOPPED');
    const resumesActive =
      request.resume &&
      this.active?.peer === peer &&
      this.active.screen?.plugin === target.plugin &&
      this.active.screen.id === target.id;
    if (
      this.locking ||
      this.starting ||
      this.displayChanging ||
      (this.active && !request.takeover && !resumesActive)
    )
      throw new Error('DESKTOP_BUSY');
    this.starting = true;
    this.startingPeer = peer;
    const generation = this.startGeneration;
    const current = () =>
      this.startingPeer === peer &&
      generation === this.startGeneration &&
      this.deps.authorized(peer) &&
      this.authenticationCurrent(peer, authenticationSession);
    try {
      if (
        !this.active &&
        (this.viewerDisplay ||
          this.viewerDisplayCreating ||
          this.originalResolution ||
          this.displayRestoring)
      )
        await this.restoreStoppedDisplay();
      if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (this.locking) throw new Error('DESKTOP_BUSY');
      if (request.takeover && this.active) {
        this.userStopped.set(this.active.peer, this.active.lease);
        await this.stop(this.active.peer, false, 'takeover');
      } else if (resumesActive && this.active) {
        await this.stop(peer, false, 'resume-replaced');
      }
      await this.waitForSafetyRestoration();
      if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (this.locking || this.active) throw new Error('DESKTOP_BUSY');
      if (request.resume && this.userStopped.has(peer) && !this.resumeOverCover(peer))
        throw new Error('DESKTOP_STOPPED');
      if (
        this.viewerDisplay ||
        this.viewerDisplayCreating ||
        this.originalResolution ||
        this.displayRestoring
      ) {
        await this.restoreStoppedDisplay();
        if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
        if (this.locking || this.active) throw new Error('DESKTOP_BUSY');
      }
      const leaseId = randomUUID();
      const opened = await this.deps.liveScreens.open(target.plugin, target.id, () => {
        if (this.active?.lease === leaseId) void this.stop(undefined, false, 'screen-ended');
      }, target.pluginIdentity);
      if (!current() || this.active) {
        this.deps.liveScreens.close();
        throw new Error('DESKTOP_LEASE_EXPIRED');
      }
      if (request.resume && this.userStopped.has(peer) && !this.resumeOverCover(peer)) {
        this.deps.liveScreens.close();
        throw new Error('DESKTOP_STOPPED');
      }
      if (!request.resume || this.resumeOverCover(peer)) {
        this.userStopped.delete(peer);
        this.coveredExits.delete(peer);
      }
      this.liveShape = opened.shape;
      this.watchLiveShape = opened.watchShape;
      const lease: RemoteDesktopLease = {
        lease: leaseId,
        display: {
          id: `live-screen:${opened.screen.id}`,
          name: opened.screen.name,
          width: opened.width,
          height: opened.height,
        },
        controlling: false,
        screen: opened.screen,
      };
      this.lastReplacedDisplay = null;
      this.active = {
        ...lease,
        peer,
        sourceDisplayId: lease.display.id,
        expires: this.now() + REMOTE_DESKTOP_LEASE_MS,
        diagnostics: {
          id: createHash('sha256').update(lease.lease).digest('hex').slice(0, 16),
          startedAt: this.now(),
          heartbeats: new DesktopHeartbeatHistory(),
        },
        sequence: -1,
        moveSequence: -1,
        authenticationSession,
        lastInputAt: this.idleNow(),
      };
      this.deps.changed();
      return lease;
    } finally {
      this.starting = false;
      this.startingPeer = null;
    }
  }
  private async leaseRequest(
    peer: string,
    request: Exclude<
      ReturnType<typeof parseRemoteDesktopRequest>,
      { op: 'capabilities' | 'permissions' | 'screens' | 'start' }
    >,
    source: 'relay' | 'media',
  ): Promise<unknown> {
    const active = this.require(peer, request.lease);
    if (active.privacyActive && ['switchDisplay', 'viewerDisplay', 'restoreViewerDisplay', 'resolution'].includes(request.op))
      throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    if (active.handoff && !HANDOFF_WINDOW_OPS.has(request.op) && !handoffPaste(request))
      throw new Error('DESKTOP_HANDOFF_WINDOW_ONLY');
    if (active.screen && request.op === 'frame') return { jpeg: null };
    if (active.screen && !LIVE_SCREEN_OPS.has(request.op)) throw new Error('DESKTOP_SCREEN_ONLY');
    if (
      this.displayChanging &&
      !['stop', 'heartbeat', 'frame', 'input', 'viewerHidden'].includes(request.op)
    )
      throw new Error('DESKTOP_DISPLAY_BUSY');
    switch (request.op) {
      case 'switchDisplay':
        return this.switchDisplay(peer, active, request);
      case 'moveWindowHere': {
        if (!active.controlling || active.backgroundViewing) throw new Error('DESKTOP_VIEW_ONLY');
        if (!this.deps.windowDisplay) throw new Error('DESKTOP_INPUT_UNSUPPORTED');
        if (this.locking || this.starting || this.privacyOperation || this.inputStarting)
          throw new Error('DESKTOP_DISPLAY_BUSY');
        active.windowTarget = undefined;
        active.windowSequence = undefined;
        active.lastInputAt = this.idleNow();
        const moved = await this.deps.windowDisplay.moveHere(active.display.id);
        this.require(peer, active.lease);
        return { moved };
      }
      case 'windowAction': {
        if (!active.controlling) throw new Error('DESKTOP_VIEW_ONLY');
        if (!this.deps.windowAction) throw new Error('DESKTOP_INPUT_UNSUPPORTED');
        const generation = this.controlGeneration;
        const current = () => {
          this.tick();
          return (
            this.active === active && active.controlling && this.controlGeneration === generation
          );
        };
        const result = await this.deps.windowAction(
          request.action,
          request.action === 'activate' ? request.id : undefined,
          active.display.id,
          current,
        );
        if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
        return result;
      }
      case 'privacyScreen': {
        if (!active.controlling) throw new Error('DESKTOP_VIEW_ONLY');
        if (active.privacyActive) {
          if (!request.enabled) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
          return { enabled: true };
        }
        if (!this.deps.privacyScreen) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
        active.privacyLockOnExit = request.lockOnExit === true;
        if (this.privacyOperation?.enabled === request.enabled)
          return this.privacyOperation.promise;
        const generation = ++this.privacyGeneration;
        const current = () => {
          this.tick();
          return this.active === active && generation === this.privacyGeneration;
        };
        const promise = this.deps
          .privacyScreen(request.enabled, current)
          .then(() => {
            if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
            return { enabled: request.enabled };
          })
          .catch((error) => {
            if (generation === this.privacyGeneration) this.privacyOperation = null;
            throw error;
          });
        this.privacyOperation = { enabled: request.enabled, promise };
        return promise;
      }
      case 'clipboardSync': {
        if (request.enabled && (!active.controlling || !this.deps.clipboardVersion))
          throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
        if (active.clipboardSync !== request.enabled) {
          this.syncGeneration++;
          this.clipboardTransfer.resetSync();
        }
        active.clipboardSync = request.enabled;
        if (!request.enabled) this.deps.stopClipboardVersion?.();
        return { enabled: request.enabled };
      }
      case 'hostMute': {
        if (!active.controlling) throw new Error('DESKTOP_VIEW_ONLY');
        if (!this.deps.hostMute) throw new Error('DESKTOP_HOST_MUTE_UNAVAILABLE');
        active.hostMute = request.enabled;
        await this.deps.hostMute(request.enabled);
        return { enabled: request.enabled };
      }
      case 'viewerHidden': {
        if (!this.deps.viewerHidden) throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
        await this.deps.viewerHidden(active.lease, request.hidden);
        return { hidden: request.hidden };
      }
      case 'clipboardVersion': {
        if (!active.controlling || !active.clipboardSync || !this.deps.clipboardVersion)
          throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
        const generation = this.syncGeneration;
        const version = await this.deps.clipboardVersion();
        this.require(peer, request.lease);
        if (!active.controlling || !active.clipboardSync || generation !== this.syncGeneration)
          throw new Error('DESKTOP_LEASE_EXPIRED');
        return { version };
      }
      case 'restoreViewerDisplay':
      case 'viewerDisplay': {
        if (!active.controlling) throw new Error('DESKTOP_VIEW_ONLY');
        if (this.inputStarting || this.clipboardPending || this.locking || this.starting)
          throw new Error('DESKTOP_DISPLAY_BUSY');
        if (!this.deps.createViewerDisplay) throw new Error('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE');
        const generation = this.controlGeneration;
        const current = () => {
          this.tick();
          return (
            this.active === active && generation === this.controlGeneration && active.controlling
          );
        };
        this.displayChanging = true;
        try {
          this.deps.stopInput();
          const videoKept = this.holdVideo(request.keepVideo);
          await this.clearSafety();
          if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
          if (this.deps.releaseInput) await this.deps.releaseInput();
          if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
          if (request.op === 'restoreViewerDisplay' && !this.viewerDisplay?.restore)
            throw new Error('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE');
          if (!this.viewerDisplay) {
            let settleCreate!: () => void;
            const creating = new Promise<void>((resolve) => {
              settleCreate = resolve;
            });
            this.viewerDisplayCreating = creating;
            let handle: ViewerDisplayHandle;
            try {
              handle = await this.deps.createViewerDisplay(active.display.id, current, () => {
                if (this.active === active) this.stop(peer, undefined, 'display-failed');
              });
            } finally {
              if (this.viewerDisplayCreating === creating) this.viewerDisplayCreating = null;
              settleCreate();
            }
            if (!current()) {
              handle.dispose();
              throw new Error('DESKTOP_LEASE_EXPIRED');
            }
            this.viewerDisplay = handle;
            this.viewerDisplaySourceId = active.sourceDisplayId;
          }
          let display =
            request.op === 'restoreViewerDisplay'
              ? await this.viewerDisplay.restore!(current)
              : await this.viewerDisplay.resize(request.width, request.height, current);
          if (
            request.op === 'restoreViewerDisplay' &&
            !(await this.deps.capabilities()).displays.some(
              (item) => item.id === display.id,
            )
          )
            throw new Error('DESKTOP_DISPLAY_MISSING');
          if (request.op === 'restoreViewerDisplay') {
            active.sourceDisplayId = display.id;
            this.clearViewerDisplay();
            this.rebindOriginalResolution(display.id);
            const original = this.originalResolution;
            if (original) {
              this.resolutionWrite = (this.deps.restoreResolution ?? this.deps.resolution)!(
                original.displayId,
                original.modeId,
                () => {
                  if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
                },
                original,
              );
              await this.resolutionWrite;
              if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
              this.originalResolution = null;
              display = { ...display, width: original.width, height: original.height };
            }
          }
          if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
          const resumed = videoKept && (await this.resumeVideo(display));
          if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
          this.viewerGeometryManaged = true;
          active.display = display;
          active.controlling = false;
          this.controlRevocation++;
          this.controlGeneration++;
          this.deps.files?.reset();
          this.deps.changed();
          const reply: RemoteDesktopLease = {
            lease: active.lease,
            display,
            controlling: false,
            ...(resumed ? { videoKept: true } : {}),
            ...(request.op === 'viewerDisplay'
              ? {
                  viewerDisplayRequest: { width: request.width, height: request.height },
                }
              : {}),
          };
          return request.control ? await this.withControl(peer, active, reply, source) : reply;
        } catch (error) {
          if (this.active === active) this.stop(peer, false, 'display-failed');
          throw error;
        } finally {
          this.resolutionWrite = null;
          this.displayChanging = false;
        }
      }
      case 'stop': {
        if (request.lockScreen && !this.deps.lockScreen)
          throw new Error('DESKTOP_LOCK_UNAVAILABLE');
        await this.stop(
          peer,
          request.lockScreen === true && !active.handoff && !active.screen,
          'remote-stop',
        );
        return { ok: true };
      }
      case 'screenShape': {
        if (!active.screen) throw new Error('INVALID_REQUEST');
        const { known } = request;
        const differs = (shape: { width: number; height: number } | null | undefined) =>
          !!shape && (!known || shape.width !== known.width || shape.height !== known.height);
        const now = this.liveShape?.();
        if (differs(now) || !this.watchLiveShape) return { shape: now ?? null };
        const watch = this.watchLiveShape;
        return await new Promise<{ shape: { width: number; height: number } | null }>((resolve) => {
          let unsubscribe = () => {};
          const timer = setTimeout(() => {
            unsubscribe();
            resolve({ shape: this.liveShape?.() ?? null });
          }, SCREEN_SHAPE_WAIT_MS);
          unsubscribe = watch((shape) => {
            if (!differs(shape)) return;
            clearTimeout(timer);
            unsubscribe();
            resolve({ shape });
          });
        });
      }
      case 'heartbeat':
        if (source === 'media') active.mediaHeartbeatAt = this.now();
        if (
          request.idleTimeoutMinutes !== undefined &&
          !active.handoff &&
          !active.screen &&
          !active.hostIdle &&
          this.deps.lockScreen
        ) {
          if (active.idleTimeoutMinutes !== request.idleTimeoutMinutes)
            active.lastInputAt = this.idleNow();
          active.idleTimeoutMinutes = request.idleTimeoutMinutes;
        }
        if (request.lockOnExit !== undefined && !active.handoff && !active.screen)
          active.lockOnExit = request.lockOnExit;
        active.expires = this.now() + REMOTE_DESKTOP_LEASE_MS;
        if (this.inputRecovery?.active === active) {
          await this.inputRecovery.promise;
          this.require(peer, request.lease);
          active.expires = this.now() + REMOTE_DESKTOP_LEASE_MS;
        }
        active.diagnostics.heartbeats.add({ receivedAt: this.now(), result: 'request-accepted' });
        {
          const shape = active.screen ? this.liveShape?.() : null;
          const windowDisplay = this.windowHint(active);
          return {
            controlling: active.controlling,
            ...(shape ? { shape } : {}),
            ...(windowDisplay ? { windowDisplay } : {}),
          };
        }
      case 'presentation': {
        this.setBackgroundViewing(active, request.enabled);
        if (request.enabled) {
          await this.revokeControl(true, true);
          this.stopClipboardSync();
        } else {
          this.deps.changed();
        }
        return { controlling: active.controlling };
      }
      case 'control': {
        if (!request.enabled) {
          if (this.locking) throw new Error('DESKTOP_BUSY');
          await this.revokeControl(false, true);
          return { controlling: active.controlling };
        }
        if (this.inputRecovery?.active === active) {
          const outcome = await this.inputRecovery.promise;
          this.require(peer, request.lease);
          if (outcome === 'cancelled') return { controlling: active.controlling };
        }
        await this.takeControl(peer, active, false, source);
        return { controlling: active.controlling };
      }
      case 'desktopFiles': {
        if (!active.controlling || active.backgroundViewing) throw new Error('DESKTOP_VIEW_ONLY');
        if (!this.deps.files || source !== 'relay') throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
        const generation = this.controlGeneration;
        const current = () => {
          this.tick();
          return this.active === active && active.controlling && generation === this.controlGeneration &&
            !active.backgroundViewing && !this.locking && this.deps.authorized(peer);
        };
        const touch = () => {
          if (current()) active.lastInputAt = this.idleNow();
        };
        const files = this.deps.files;
        const handle = () => files.handle(request, current, events => this.deps.input(events),
          JSON.stringify([peer, active.authenticationSession]), active.display.id, () => this.deps.directFiles?.(peer) === true, touch);
        if (request.action === 'read' || request.action === 'write') {
          const result = await handle();
          if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
          active.lastInputAt = this.idleNow();
          return result;
        }
        if (this.clipboardPending) throw new Error('DESKTOP_CLIPBOARD_BUSY');
        this.clipboardPending = true;
        try {
          const result = await handle();
          if (request.action !== 'cancel' && request.action !== 'pause') {
            if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
            active.lastInputAt = this.idleNow();
          }
          return result;
        } finally {
          this.clipboardPending = false;
        }
      }
      case 'clipboardContent':
      case 'clipboard': {
        if (!active.controlling) throw new Error('DESKTOP_VIEW_ONLY');
        if (request.op === 'clipboardContent' && request.sync && !active.clipboardSync)
          throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
        if (request.op === 'clipboard' ? !this.deps.clipboard : !this.deps.clipboardContent)
          throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
        if (this.clipboardPending) throw new Error('DESKTOP_CLIPBOARD_BUSY');
        const generation = this.controlGeneration;
        const syncGeneration = this.syncGeneration;
        const isCurrent = () => {
          this.tick();
          return (
            this.active === active &&
            active.controlling &&
            generation === this.controlGeneration &&
            !(
              request.op === 'clipboardContent' &&
              request.sync &&
              (!active.clipboardSync || syncGeneration !== this.syncGeneration)
            )
          );
        };
        if (request.op === 'clipboard' || !request.sync) active.lastInputAt = this.idleNow();
        this.clipboardPending = true;
        try {
          if (request.op === 'clipboardContent') {
            const result = await this.clipboardTransfer.handle(
              request,
              isCurrent,
              this.deps.clipboardContent!,
            );
            if (!isCurrent()) {
              this.clipboardTransfer.reset();
              throw new Error('DESKTOP_LEASE_EXPIRED');
            }
            return result;
          }
          const text = await this.deps.clipboard!(
            request.action,
            request.action === 'paste' ? request.text : undefined,
            isCurrent,
            { transient: Boolean(active.handoff) },
          );
          this.require(peer, request.lease);
          if (!isCurrent()) throw new Error('DESKTOP_VIEW_ONLY');
          return request.action === 'copy' ? { text } : { ok: true };
        } finally {
          this.clipboardPending = false;
        }
      }
      case 'editableClick': {
        if (!active.controlling) throw new Error('DESKTOP_VIEW_ONLY');
        const click = active.lastClick;
        if (
          !click ||
          click.generation !== this.controlGeneration ||
          request.sequence !== active.sequence ||
          !this.deps.editableAt
        ) return { editable: false };
        active.lastClick = undefined;
        const display = active.display;
        const isCurrent = () =>
          this.active === active &&
          active.controlling &&
          active.sequence === request.sequence &&
          click.generation === this.controlGeneration &&
          active.display === display &&
          !this.displayChanging;
        if (!(await click.delivered) || !isCurrent()) return { editable: false };
        this.require(peer, request.lease);
        const editable = await this.deps.editableAt(display.id, click.x, click.y);
        this.require(peer, request.lease);
        return { editable: editable && isCurrent() };
      }
      case 'input':
        this.input(request.lease, request.sequence, request.events);
        return { ok: true };
      case 'frame': {
        if (this.displayChanging) return { jpeg: null };
        const display = active.display;
        if (this.framePending || this.now() - this.lastFrame < 250) return { jpeg: null };
        this.framePending = true;
        this.lastFrame = this.now();
        try {
          const jpeg = await this.deps.frame(
            active.display.id,
            request.cursorOverlay,
            active.lease,
          );
          this.require(peer, request.lease);
          if (this.displayChanging || active.display !== display) return { jpeg: null };
          const frame = typeof jpeg === 'object' && jpeg !== null ? jpeg : { jpeg };
          if (frame.jpeg && frame.jpeg.length > Math.ceil(REMOTE_DESKTOP_MAX_FRAME_BYTES / 3) * 4)
            return { jpeg: null };
          return frame;
        } finally {
          this.framePending = false;
        }
      }
      case 'displayModes': {
        if (!this.deps.displayModes) throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
        const modes = await this.deps.displayModes(active.sourceDisplayId);
        this.require(peer, request.lease);
        return modes;
      }
      case 'resolution': {
        if (request.temporary)
          return this.temporaryResolution(
            peer,
            active,
            request.modeId,
            request.keepVideo,
            request.control,
            source,
          );
        if (!active.controlling) throw new Error('DESKTOP_VIEW_ONLY');
        if (!this.deps.resolution) throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
        if (this.inputStarting || this.clipboardPending || this.locking || this.starting)
          throw new Error('DESKTOP_DISPLAY_BUSY');
        const restoringViewer = this.viewerDisplay !== null;
        const generation = this.controlGeneration;
        const current = () => {
          this.tick();
          return (
            this.active === active && active.controlling && generation === this.controlGeneration
          );
        };
        const beforeChange = () => {
          if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
          this.originalResolution = null;
          this.stop(peer, false, 'display-changed');
        };
        try {
          if (this.viewerDisplay) {
            this.displayChanging = true;
            try {
              this.deps.stopInput();
              this.deps.stopVideo();
              if (this.deps.releaseInput) await this.deps.releaseInput();
              if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
              if (!this.viewerDisplay.restore)
                throw new Error('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE');
              const restored = await this.viewerDisplay.restore(current);
              if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
              if (restored.width <= 0 || restored.height <= 0)
                throw new Error('DESKTOP_DISPLAY_MISSING');
              const restoredCaps = await this.deps.capabilities();
              if (!restoredCaps.displays.some((display) => display.id === restored.id))
                throw new Error('DESKTOP_DISPLAY_MISSING');
              active.sourceDisplayId = restored.id;
              this.rebindOriginalResolution(restored.id);
              this.clearViewerDisplay();
              active.display = restored;
            } finally {
              this.displayChanging = false;
            }
          }
          await this.deps.resolution(active.sourceDisplayId, request.modeId, beforeChange);
          return { ok: true };
        } catch (error) {
          if (restoringViewer && current()) this.stop(peer, false, 'display-failed');
          throw error;
        }
      }
      case 'offer': {
        const sdp = await this.deps.offer(
          active,
          request.sdp,
          request.settings,
          request.cursorOverlay,
          request.attemptId,
          {
            peerDeviceId: active.peer,
            region: request.iceRegion,
            ...(request.iceRoute === undefined ? {} : { route: request.iceRoute }),
          },
        );
        this.require(peer, request.lease);
        return { sdp };
      }
      case 'ice': {
        if (!this.deps.ice) throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
        const result = await this.deps.ice(request);
        this.require(peer, request.lease);
        return result;
      }
    }
  }
}
