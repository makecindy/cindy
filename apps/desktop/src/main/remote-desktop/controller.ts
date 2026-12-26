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
  type RemoteDesktopActiveSession,
  type RemoteDesktopForceStopReply,
  type RemoteDesktopSessionsReply,
  type RemoteDesktopStandaloneLockReply,
  type DesktopIceRouteOverride,
  desktopPermissionReady,
  isLiveScreenOnlyInput,
} from '@cindy/device-link';

const log = createLogger('remote-desktop:controller');
const PRIVACY_START_TIMEOUT_MS = 8_000;
const STANDALONE_LOCK_TIMEOUT_MS = 9_000;
const MAX_MULTI_DISPLAY_LEASES = 8;
const MAX_STOPPED_LEASES_PER_PEER = 32;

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
  | 'remote-force-stop'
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
const FORCED_REVOCATION_REASONS: ReadonlySet<DesktopStopReason> = new Set([
  'authorization-lost',
  'authentication-changed',
  'handoff-ended',
  'disabled',
  'shutdown',
  'takeover',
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
  'editableClick',
  'switchInputSource',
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
  startInput(displayId: string, window?: DesktopHandoffWindow, lease?: string): Promise<void>;
  handoffWindow?(requestId: string, peer: string): Promise<DesktopHandoffWindow | null>;
  handoffCurrent?(requestId: string): boolean;
  handoffEnded?(requestId: string): void;
  liveScreens?: {
    list(): Promise<RemoteLiveScreen[]>;
    open(plugin: string, id: string, ended: () => void, identity?: string): Promise<DesktopLiveScreen>;
    close(): void;
  };
  input(
    events: DesktopInput[],
    sequence?: number,
    displayId?: string,
    lease?: string,
  ): void | Promise<boolean>;
  switchInputSource?(): Promise<boolean>;
  windowDisplay?: {
    switchInput(displayId: string, lease?: string): Promise<boolean>;
    moveHere(displayId: string): Promise<boolean>;
    notify(lease: string, target: RemoteWindowDisplay): void;
  };
  switchInput?(displayId: string, lease?: string): Promise<boolean>;
  listDisplays?(): Promise<RemoteDesktopDisplay[]> | RemoteDesktopDisplay[];
  multiDisplay?: boolean;
  stopInput(lease?: string, displayId?: string): void;
  releaseInput?(): Promise<void>;
  stopVideo(lease?: string): void;
  pauseVideo?(lease?: string): boolean;
  resumeVideo?(display: RemoteDesktopDisplay, lease?: string): Promise<boolean>;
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
  editableAt?(displayId: string, x: number, y: number, window?: DesktopHandoffWindow): Promise<boolean>;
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
  recheckPrivacyScreen?(): Promise<void>;
  stopPrivacyScreen?(): void;
  hostMute?(enabled: boolean): Promise<void>;
  stopHostMute?(): Promise<void>;
  viewerHidden?(lease: string, hidden: boolean): Promise<void>;
  videoBackground?(lease: string, background: boolean): void;
  changed(): void;
  now?: () => number;
}

type ActiveLease = RemoteDesktopLease & {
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
  controlGeneration: number;
  controlRevocation: number;
  inputStarting: Promise<void> | null;
  framePending: boolean;
  lastFrame: number;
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
};

export interface ActiveDesktopLeaseSummary {
  lease: string;
  peer: string;
  displayId: string;
  controlling: boolean;
  privacyActive?: true;
}

export class RemoteDesktopController {
  private liveShape: DesktopLiveScreen['shape'] = undefined;
  private watchLiveShape: DesktopLiveScreen['watchShape'] = undefined;
  private leases = new Map<string, ActiveLease>();
  private get active(): ActiveLease | null {
    return this.leases.values().next().value ?? null;
  }
  private hasActiveLease(lease: ActiveLease): boolean {
    return this.leases.get(lease.lease) === lease;
  }
  private hasControllingLease(): boolean {
    for (const item of this.leases.values()) {
      if (item.controlling) return true;
    }
    return false;
  }
  private anyInputStarting(): boolean {
    for (const item of this.leases.values()) {
      if (item.inputStarting) return true;
    }
    return false;
  }
  private hasProtectedLease(peer?: string): boolean {
    for (const item of this.leases.values()) {
      if (item.privacyActive && (!peer || item.peer === peer)) return true;
    }
    return false;
  }
  private markUserStopped(peer: string, lease: string): void {
    let stopped = this.userStopped.get(peer);
    if (!stopped) {
      stopped = new Set();
      this.userStopped.set(peer, stopped);
    }
    const covered = this.coveredExits.get(peer);
    if (covered) {
      covered.delete(lease);
      if (covered.size === 0) this.coveredExits.delete(peer);
    }
    stopped.delete(lease);
    stopped.add(lease);
    while (stopped.size > MAX_STOPPED_LEASES_PER_PEER) {
      const oldest = stopped.values().next().value;
      if (oldest === undefined) break;
      stopped.delete(oldest);
      const covers = this.coveredExits.get(peer);
      if (covers) {
        covers.delete(oldest);
        if (covers.size === 0) this.coveredExits.delete(peer);
      }
    }
  }
  private clearUserStopped(peer: string, lease: string): void {
    const stopped = this.userStopped.get(peer);
    if (!stopped) return;
    stopped.delete(lease);
    if (stopped.size === 0) this.userStopped.delete(peer);
  }
  private markCoveredExit(peer: string, lease: string): void {
    if (!this.isUserStoppedLease(peer, lease)) return;
    let covers = this.coveredExits.get(peer);
    if (!covers) {
      covers = new Set();
      this.coveredExits.set(peer, covers);
    }
    covers.delete(lease);
    covers.add(lease);
    while (covers.size > MAX_STOPPED_LEASES_PER_PEER) {
      const oldest = covers.values().next().value;
      if (oldest === undefined) break;
      covers.delete(oldest);
    }
  }
  private isUserStoppedLease(peer: string, lease: string): boolean {
    return this.userStopped.get(peer)?.has(lease) === true;
  }
  private isAnyUserStoppedLease(lease: string): boolean {
    for (const stopped of this.userStopped.values()) {
      if (stopped.has(lease)) return true;
    }
    return false;
  }
  private hasUserStopped(peer: string): boolean {
    return (this.userStopped.get(peer)?.size ?? 0) > 0;
  }
  private idleStopped = new Set<string>();
  private starting = false;
  private startQueue: Promise<void> = Promise.resolve();
  private startQueuePeer: string | null = null;
  private startQueuePending = 0;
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
  private stoppingMode: 'remote-force-stop' | 'other' | null = null;
  private stoppingControlRevoked = false;
  private get lockingForExit(): boolean {
    return this.locking && this.stoppingMode !== 'remote-force-stop';
  }
  private isForcedRevocation(reason: DesktopStopReason | null | undefined): boolean {
    return reason !== null && reason !== undefined && FORCED_REVOCATION_REASONS.has(reason);
  }
  private deferredStopPriority(reason: DesktopStopReason | null | undefined): number {
    if (!reason) return 0;
    if (reason === 'privacy-exit') return 4;
    if (RESUMABLE_AFTER_COVER.has(reason)) return 2;
    return 3;
  }
  private accessRevoked(active: ActiveLease): boolean {
    return !this.deps.authorized(active.peer)
      || !this.authenticationCurrent(active.peer, active.authenticationSession)
      || this.isForcedRevocation(this.deferredStopReason)
      || this.isForcedRevocation(this.stoppingReason)
      || this.deferredLeaseStops.has(active.lease);
  }
  private stoppingReason: DesktopStopReason | null = null;
  private deferredStopReason: DesktopStopReason | null = null;
  private deferredStopPeer: string | undefined;
  private deferredStopLockScreen = false;
  private deferredStopPromise: Promise<void> | null = null;
  private readonly deferredLeaseStops = new Set<string>();
  private readonly deferredLeaseControl = new Map<
    string,
    { controlling: boolean; lockScreen: boolean }
  >();
  private deferredSafetyNeedsRestore = false;
  private deferredSafetyRestored = false;
  private startingPeer: string | null = null;
  private clipboardPending = false;
  private syncGeneration = 0;
  private pendingPrivacy: { peer: string; current(): boolean; cancel(): void } | null = null;
  private readonly protectedPeers = new Set<string>();
  private privacyGeneration = 0;
  private privacyInFlight: { enabled: boolean; promise: Promise<{ enabled: boolean }> } | null =
    null;
  private privacyApplied: boolean | null = null;
  private stopClipboardSync(lease?: ActiveLease): void {
    if (lease) {
      lease.clipboardSync = false;
      for (const item of this.leases.values()) {
        if (item.controlling && item.clipboardSync) return;
      }
    } else {
      for (const item of this.leases.values()) item.clipboardSync = false;
    }
    this.syncGeneration++;
    this.deps.stopClipboardVersion?.();
  }
  private deferLeaseStop(active: ActiveLease, lockScreen = false): void {
    if (!this.hasActiveLease(active)) return;
    const deferred = this.deferredLeaseControl.get(active.lease);
    if (deferred) {
      deferred.lockScreen ||= lockScreen;
      return;
    }
    if (this.deferredLeaseStops.size === 0) this.deferredSafetyRestored = false;
    this.deferredLeaseStops.add(active.lease);
    this.deferredLeaseControl.set(active.lease, { controlling: active.controlling, lockScreen });
    if (active.controlling) this.deferredSafetyNeedsRestore = true;
    void this.revokeControl(true, true, active);
  }
  private async clearSafety(preservePrivacy = false): Promise<void> {
    if (!preservePrivacy) {
      this.privacyGeneration++;
      this.privacyInFlight = null;
      this.privacyApplied = null;
    }
    this.stopClipboardSync();
    try {
      if (!preservePrivacy) this.deps.stopPrivacyScreen?.();
    } finally {
      await Promise.all([this.deps.stopHostMute?.(), this.deps.stopWindowActions?.()]);
    }
  }
  private revokeControl(
    preserveSafety = false,
    cancelRecovery = !preserveSafety,
    target?: ActiveLease,
  ): Promise<void> {
    if (cancelRecovery) this.settleInputRecovery('cancelled');
    const targets = target ? [target] : [...this.leases.values()];
    for (const item of targets) {
      item.controlling = false;
      item.windowSequence = undefined;
      item.windowTarget = undefined;
      item.controlGeneration++;
      item.controlRevocation++;
    }
    this.controlRevocation++;
    this.controlGeneration++;
    const stillControlling = this.hasControllingLease();
    if (!stillControlling) {
      this.clipboardTransfer.reset();
      this.deps.files?.reset();
      this.deps.stopInput();
    } else if (target) {
      this.deps.stopInput(target.lease, target.display.id);
      this.stopClipboardSync(target);
    }
    const restoring =
      preserveSafety || stillControlling
        ? Promise.resolve()
        : this.clearSafety(this.privacyActive).catch((error) => {
            if (!hasWindowsMuteDiagnostic(error))
              log.warn('Safety restoration failed after control loss', error);
            throw error;
          });
    if (!preserveSafety && !stillControlling) {
      this.trackSafetyRestoration(restoring);
    }
    this.deps.changed();
    return restoring;
  }
  private revokeControlForForcedStop(): void {
    const all = [...this.leases.values()];
    if (all.length === 0) return;
    const hadPrivacy = all.some((item) => item.privacyActive);
    for (const item of all) {
      item.controlling = false;
      item.windowSequence = undefined;
      item.windowTarget = undefined;
      item.controlGeneration++;
      item.controlRevocation++;
    }
    this.controlRevocation++;
    this.controlGeneration++;
    this.clipboardTransfer.reset();
    this.deps.files?.reset(true);
    this.stopClipboardSync();
    this.settleInputRecovery('cancelled');
    this.deps.stopInput();
    if (hadPrivacy) this.deps.stopVideo();
    this.deps.changed();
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
  private controlGeneration = 0;
  private controlRevocation = 0;
  private startGeneration = 0;
  private inputRecoveryUsed = false;
  private safetyRestoring: Promise<void> | null = null;
  private inputRecovery: {
    leases: Set<ActiveLease>;
    promise: Promise<'completed' | 'cancelled'>;
    settle: (outcome: 'completed' | 'cancelled') => void;
  } | null = null;
  private userStopped = new Map<string, Set<string>>();
  private coveredExits = new Map<string, Set<string>>();
  private lastEnded: { peer: string; lease: string } | null = null;
  private standaloneLockState: {
    promise: Promise<void>;
    abort: AbortController;
    peer: string;
    authSession: string | undefined;
  } | null = null;
  private stoppingLocked = false;
  private forceStopCancelledCover = false;
  constructor(private readonly deps: DesktopControllerDeps) {}
  get state(): { peer: string; controlling: boolean } | null {
    this.tick();
    const active = this.active;
    return active ? { peer: active.peer, controlling: this.hasControllingLease() } : null;
  }
  get displayId(): string | null {
    return this.active?.display.id ?? null;
  }
  get displayIds(): string[] {
    return [...this.leases.values()].map((item) => item.display.id);
  }
  get leaseId(): string | null {
    return this.active?.lease ?? null;
  }
  get activeLeases(): ActiveDesktopLeaseSummary[] {
    this.tick();
    return [...this.leases.values()].map((item) => ({
      lease: item.lease,
      peer: item.peer,
      displayId: item.display.id,
      controlling: item.controlling,
      ...(item.privacyActive ? { privacyActive: true as const } : {}),
    }));
  }
  activeSessions(): RemoteDesktopActiveSession[] {
    this.tick();
    const grouped = new Map<string, RemoteDesktopActiveSession>();
    for (const item of this.leases.values()) {
      const kind = item.handoff ? 'handoff' : item.screen ? 'screen' : 'desktop';
      const key = `${item.peer}\0${kind}`;
      const existing = grouped.get(key);
      if (existing) {
        if (!existing.displayIds.includes(item.display.id)) {
          existing.displayIds.push(item.display.id);
        }
        if (item.controlling) existing.controlling = true;
        if (item.privacyActive) existing.privacyActive = true;
      } else {
        grouped.set(key, {
          peerDeviceId: item.peer,
          displayIds: [item.display.id],
          controlling: item.controlling,
          ...(item.privacyActive ? { privacyActive: true as const } : {}),
          kind,
        });
      }
    }
    return [...grouped.values()];
  }
  private async lockStandalone(peer: string, authSession: string | undefined): Promise<void> {
    if (!this.deps.lockScreen) throw new Error('DESKTOP_LOCK_UNAVAILABLE');
    if (!this.deps.authorized(peer)) throw new Error('DESKTOP_DISABLED');
    if (!this.authenticationCurrent(peer, authSession)) {
      throw new Error('DESKTOP_AUTHENTICATION_REQUIRED');
    }
    if (this.stopping) await this.stopping.catch(() => {});
    if (!this.deps.authorized(peer)) throw new Error('DESKTOP_DISABLED');
    if (!this.authenticationCurrent(peer, authSession)) {
      throw new Error('DESKTOP_AUTHENTICATION_REQUIRED');
    }
    if (this.standaloneLockState) return this.standaloneLockState.promise;
    const cancellation = new AbortController();
    const timer = setTimeout(() => cancellation.abort(), STANDALONE_LOCK_TIMEOUT_MS);
    timer.unref?.();
    const pending = Promise.resolve()
      .then(() =>
        this.deps.lockScreen!(
          () =>
            !cancellation.signal.aborted
            && this.deps.authorized(peer)
            && this.authenticationCurrent(peer, authSession),
          cancellation.signal,
        ),
      )
      .finally(() => {
        clearTimeout(timer);
        if (this.standaloneLockState?.promise === pending) this.standaloneLockState = null;
      });
    this.standaloneLockState = {
      promise: pending,
      abort: cancellation,
      peer,
      authSession,
    };
    await pending;
  }
  get privacyActive(): boolean {
    return this.hasProtectedLease();
  }
  get changingDisplay(): boolean {
    return this.displayChanging && !this.switchingScreen;
  }
  displayGeometryMatches(id: string, width: number, height: number, tolerance = 0): boolean {
    if (!this.viewerGeometryManaged) return false;
    const limit = Math.max(0, tolerance);
    for (const item of this.leases.values()) {
      if (
        item.display.id === id &&
        Math.abs(item.display.width - width) <= limit &&
        Math.abs(item.display.height - height) <= limit
      )
        return true;
    }
    return false;
  }
  hasLease(lease: string): boolean {
    this.tick();
    const active = this.leases.get(lease);
    return Boolean(active && !this.accessRevoked(active) && !(this.lockingForExit && active.privacyActive));
  }
  handoffWindow(lease: string): DesktopHandoffWindow | null {
    return this.leases.get(lease)?.handoff ?? null;
  }
  liveScreen(lease: string): RemoteDesktopLeaseScreen | null {
    return this.leases.get(lease)?.screen ?? null;
  }
  endHandoff(requestId: string): void {
    const active = this.active;
    if (active?.handoff?.requestId === requestId)
      void this.stop(active.peer, false, 'handoff-ended');
  }
  get viewOnlyBackground(): boolean {
    if (this.leases.size === 0) return false;
    for (const item of this.leases.values()) {
      if (item.backgroundViewing !== true || item.controlling) return false;
    }
    return true;
  }
  isBackgroundViewing(lease: string): boolean {
    return this.leases.get(lease)?.backgroundViewing === true;
  }
  private setBackgroundViewing(active: ActiveLease, enabled: boolean) {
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
    if (this.standaloneLockState) {
      if (
        !this.deps.authorized(this.standaloneLockState.peer)
        || !this.authenticationCurrent(
          this.standaloneLockState.peer,
          this.standaloneLockState.authSession,
        )
      ) {
        this.standaloneLockState.abort.abort();
      }
    }
    if (this.pendingPrivacy && !this.pendingPrivacy.current()) this.pendingPrivacy.cancel();
    if (this.leases.size === 0) return;
    const active = this.active!;
    if (!this.deps.authorized(active.peer)) {
      this.lockAbort?.abort();
      void this.stop(undefined, false, 'authorization-lost');
      return;
    }
    if (!this.authenticationCurrent(active.peer, active.authenticationSession)) {
      this.lockAbort?.abort();
      void this.stop(undefined, false, 'authentication-changed');
      return;
    }
    if (active.handoff && this.deps.handoffCurrent?.(active.handoff.requestId) === false) {
      void this.stop(undefined, false, 'handoff-ended');
      return;
    }
    if (!this.locking && this.idleExpired()) {
      this.idleStopped.add(active.peer);
      for (const item of this.leases.values()) this.markUserStopped(item.peer, item.lease);
      void this.stop(active.peer, true, 'idle-timeout');
      return;
    }
    if (this.locking) return;
    const now = this.now();
    const expired = [...this.leases.values()].filter((item) => item.expires <= now);
    if (expired.length === 0) return;
    if (expired.length >= this.leases.size) {
      void this.stop(undefined, undefined, 'heartbeat-expired');
      return;
    }
    for (const item of expired) {
      void this.stopLease(item, false, 'heartbeat-expired');
    }
  }
  private latestInputAt(): number {
    let latest = -Infinity;
    for (const item of this.leases.values()) {
      if (item.lastInputAt > latest) latest = item.lastInputAt;
    }
    return latest;
  }
  private idleExpired(): boolean {
    if (this.leases.size === 0) return false;
    let hostIdle = false;
    let minTimeoutMinutes = Infinity;
    for (const item of this.leases.values()) {
      if (item.hostIdle) hostIdle = true;
      if (item.idleTimeoutMinutes && item.idleTimeoutMinutes < minTimeoutMinutes) {
        minTimeoutMinutes = item.idleTimeoutMinutes;
      }
    }
    const lastInputAt = this.latestInputAt();
    if (!hostIdle) {
      return Number.isFinite(minTimeoutMinutes) &&
        this.idleNow() - lastInputAt >= minTimeoutMinutes * 60_000;
    }
    const policy = this.deps.hostIdle?.() ?? { awayAfterMs: 10 * 60_000, keepWhileWorking: false };
    if (policy.keepWhileWorking) {
      const now = this.idleNow();
      for (const item of this.leases.values()) item.lastInputAt = now;
      return false;
    }
    return this.idleNow() - lastInputAt >= policy.awayAfterMs;
  }
  signalingLost(peer?: string): void {
    this.tick();
    const matching = [...this.leases.values()].filter((item) => !peer || item.peer === peer);
    if (matching.length === 0) {
      this.stop(peer, undefined, peer ? 'peer-offline' : 'signaling-lost');
      return;
    }
    const now = this.now();
    const lost = matching.filter(
      (item) =>
        !(
          (item.backgroundViewing && !item.controlling) ||
          (item.mediaHeartbeatAt !== undefined &&
            now - item.mediaHeartbeatAt < REMOTE_DESKTOP_LEASE_MS)
        ),
    );
    if (lost.length === 0) return;
    const reason = peer ? 'peer-offline' : 'signaling-lost';
    if (lost.length >= this.leases.size) {
      this.stop(peer, undefined, reason);
      return;
    }
    for (const item of lost) {
      void this.stopLease(item, false, reason);
    }
  }
  stopDisplay(displayId: string, reason: DesktopStopReason = 'display-changed'): void {
    const matching = [...this.leases.values()].filter(
      (item) => item.display.id === displayId || item.sourceDisplayId === displayId,
    );
    if (matching.length === 0) return;
    if (matching.length >= this.leases.size) {
      void this.stop(undefined, undefined, reason);
      return;
    }
    for (const item of matching) {
      void this.stopLease(item, false, reason);
    }
  }
  stopLeaseById(lease: string, reason: DesktopStopReason = 'host-stop'): void {
    const active = this.leases.get(lease);
    if (!active) return;
    if (this.leases.size <= 1) {
      void this.stop(undefined, undefined, reason);
      return;
    }
    void this.stopLease(active, false, reason);
  }
  private stopLease(
    active: ActiveLease,
    lockScreen = false,
    reason: DesktopStopReason = 'remote-stop',
  ): Promise<void> {
    if (this.locking) {
      const waiting = this.stopping;
      if (!waiting) return Promise.resolve();
      if (this.stoppingReason !== 'remote-force-stop') return waiting;
      if (this.deferredStopPromise &&
        (!this.deferredStopPeer || this.deferredStopPeer === active.peer)) {
        this.deferLeaseStop(active, lockScreen);
        if (lockScreen) this.deferredStopLockScreen = true;
        return this.deferredStopPromise;
      }
      this.deferLeaseStop(active, lockScreen);
      const deferred = waiting
        .catch(() => {})
        .then(() => {
          const deferredStop = this.deferredStopPromise;
          if (deferredStop && (!this.deferredStopPeer || this.deferredStopPeer === active.peer))
            return deferredStop;
          const deferredState = this.deferredLeaseControl.get(active.lease);
          const deferredLockScreen = deferredState?.lockScreen ?? lockScreen;
          this.deferredLeaseStops.delete(active.lease);
          if (!this.hasActiveLease(active)) {
            this.deferredLeaseControl.delete(active.lease);
            return;
          }
          return this.stopLease(active, deferredLockScreen, reason);
        });
      void deferred.catch((error) => {
        log.warn('Deferred remote desktop lease stop failed', error);
      });
      return deferred;
    }
    if (!this.hasActiveLease(active)) return Promise.resolve();
    if (this.leases.size === 1) {
      return this.stop(active.peer, lockScreen, reason);
    }
    if (!active.diagnostics.stopReason) {
      active.diagnostics.stopReason = reason;
      try {
        log.debug('lease stopping', {
          at: this.now(),
          session: active.diagnostics.id,
          reason,
          lockScreen: false,
          controlling: active.controlling,
          backgroundViewing: active.backgroundViewing === true,
          startedAt: active.diagnostics.startedAt,
          expiresAt: active.expires,
          heartbeats: active.diagnostics.heartbeats.snapshot(),
        });
      } catch {
      }
    }
    const deferredControl = this.deferredLeaseControl.get(active.lease);
    const wasControlling = active.controlling || deferredControl?.controlling === true;
    const wasDeferredStop = deferredControl !== undefined;
    this.deferredLeaseControl.delete(active.lease);
    const otherDeferredLease = this.deferredLeaseControl.size > 0;
    this.lastEnded = { peer: active.peer, lease: active.lease };
    active.controlling = false;
    active.controlGeneration++;
    active.windowSequence = undefined;
    active.windowTarget = undefined;
    this.leases.delete(active.lease);
    const recoveryCancelled =
      this.inputRecovery?.leases.delete(active) === true && this.inputRecovery.leases.size === 0;
    if (recoveryCancelled) this.settleInputRecovery('cancelled');
    if (recoveryCancelled) this.deferredSafetyNeedsRestore = true;
    let restoring: Promise<void> = Promise.resolve();
    try {
      this.deps.stopVideo(active.lease);
    } finally {
      if (this.hasControllingLease()) {
        this.deps.stopInput(active.lease, active.display.id);
        this.stopClipboardSync(active);
        if (!otherDeferredLease) this.deferredSafetyNeedsRestore = false;
      } else {
        this.clipboardTransfer.reset();
        this.deps.files?.reset();
        this.deps.stopInput();
        if (!otherDeferredLease) {
          const needsRestore = this.deferredSafetyNeedsRestore || wasControlling || recoveryCancelled;
          this.deferredSafetyNeedsRestore = false;
          if (needsRestore && (!wasDeferredStop || !this.deferredSafetyRestored)) {
            if (wasDeferredStop) this.deferredSafetyRestored = true;
            this.controlRevocation++;
            this.controlGeneration++;
            restoring = this.clearSafety(this.privacyActive).catch((error) => {
              if (!hasWindowsMuteDiagnostic(error))
                log.warn('Safety restoration failed after control loss', error);
            });
            this.trackSafetyRestoration(restoring);
          }
        }
      }
    }
    this.deps.changed();
    return restoring;
  }
  stop(
    peer?: string,
    lockScreen = this.exitLockEnabled(),
    reason: DesktopStopReason = 'host-stop',
    caller?: { peer: string; authenticationSession: string | undefined },
  ): Promise<void> {
    if (
      this.standaloneLockState
      && (reason === 'authorization-lost'
        || reason === 'authentication-changed'
        || reason === 'disabled'
        || reason === 'shutdown')
    ) {
      this.standaloneLockState.abort.abort();
    }
    if (this.pendingPrivacy && (!peer || peer === this.pendingPrivacy.peer)) {
      this.pendingPrivacy.cancel();
      this.startGeneration++;
      this.startingPeer = null;
      if (this.leases.size === 0) return Promise.resolve();
    }
    const localUserStop = reason === 'user-stop' || reason === 'privacy-exit';
    if (peer && this.active?.peer !== peer) {
      if (localUserStop || this.startingPeer === peer || this.startQueuePeer === peer) {
        this.startGeneration++;
        this.startingPeer = null;
      }
      return Promise.resolve();
    }
    const cancelsStarting =
      reason !== 'takeover' &&
      reason !== 'resume-replaced' &&
      (localUserStop || !peer || this.startingPeer === peer || this.startQueuePeer === peer);
    if (cancelsStarting) {
      this.startGeneration++;
      if (localUserStop || !peer || this.startingPeer === peer) this.startingPeer = null;
    }
    if (this.stopping) {
      if (this.stoppingReason !== 'remote-force-stop') return this.stopping;
      if (!FORCED_REVOCATION_REASONS.has(reason)) {
        for (const item of this.leases.values()) this.deferLeaseStop(item);
      }
      if ([...this.deferredLeaseControl.values()].some((item) => item.lockScreen))
        this.deferredStopLockScreen = true;
      const currentPriority = this.deferredStopPriority(this.deferredStopReason);
      const nextPriority = this.deferredStopPriority(reason);
      if (nextPriority >= currentPriority) {
        this.deferredStopReason = reason;
        this.deferredStopPeer = peer;
      }
      this.deferredStopLockScreen = this.deferredStopLockScreen || lockScreen;
      if (FORCED_REVOCATION_REASONS.has(reason) && !this.stoppingControlRevoked) {
        this.stoppingControlRevoked = true;
        this.revokeControlForForcedStop();
      }
      if (!this.deferredStopPromise) {
        const waiting = this.stopping;
        const deferredTargets = [...this.leases.values()];
        const deferred = waiting
          .catch(() => {})
          .then(() => {
            const deferredReason = this.deferredStopReason ?? reason;
            const deferredPeer = this.deferredStopPeer;
            const deferredLockScreen = this.deferredStopLockScreen;
            this.deferredStopReason = null;
            this.deferredStopPeer = undefined;
            this.deferredStopLockScreen = false;
            if (!deferredTargets.some((item) => this.hasActiveLease(item))) return;
            return this.stop(deferredPeer, deferredLockScreen, deferredReason);
          })
          .finally(() => {
            this.deferredStopPromise = null;
          });
        this.deferredStopPromise = deferred;
        void deferred.catch((error) => {
          log.warn('Deferred remote desktop stop failed', error);
        });
      }
      return this.deferredStopPromise;
    }
    const allActive = [...this.leases.values()];
    const active = allActive[0] ?? null;
    const preserveOnLockFailure = reason === 'remote-force-stop';
    if (['heartbeat-expired', 'peer-offline', 'signaling-lost', 'peer-closed', 'resume-replaced', 'remote-stop'].includes(reason))
      this.deps.files?.disconnect();
    else if (['authorization-lost', 'authentication-changed', 'user-stop', 'remote-force-stop', 'disabled', 'shutdown', 'takeover'].includes(reason)) {
      if (!(preserveOnLockFailure && lockScreen)) this.deps.files?.reset(true);
    }
    if (reason === 'takeover' || (reason === 'remote-force-stop' && !lockScreen)) {
      for (const item of allActive) this.markUserStopped(item.peer, item.lease);
    }
    for (const item of allActive) {
      if (!item.diagnostics.stopReason) {
        item.diagnostics.stopReason = reason;
        const at = this.now();
        const heartbeats = item.diagnostics.heartbeats.snapshot();
        try {
          log.debug('lease stopping', {
            at,
            session: item.diagnostics.id,
            reason,
            lockScreen,
            controlling: item.controlling,
            backgroundViewing: item.backgroundViewing === true,
            startedAt: item.diagnostics.startedAt,
            expiresAt: item.expires,
            heartbeats,
          });
        } catch {
        }
      }
    }
    const protect =
      reason === 'privacy-exit'
        ? this.lockOrCover()
        : reason === 'shutdown' || reason === 'remote-force-stop'
          ? this.deps.lockScreen
          : this.deps.protectOnExit ?? this.deps.lockScreen;
    if (active && lockScreen && protect) {
      if (!preserveOnLockFailure && allActive.some((item) => item.idleTimeoutMinutes || item.hostIdle)) {
        for (const item of allActive) this.markUserStopped(item.peer, item.lease);
      }
      let covered = false;
      this.stoppingLocked = false;
      this.forceStopCancelledCover = false;
      this.locking = true;
      let protectedSuccessfully = false;
      this.stoppingMode = preserveOnLockFailure ? 'remote-force-stop' : 'other';
      this.stoppingReason = reason;
      const cancellation = new AbortController();
      this.lockAbort = cancellation;
      const guardPeer = caller?.peer ?? active.peer;
      const guardAuthSession = caller ? caller.authenticationSession : active.authenticationSession;
      if (!preserveOnLockFailure) {
        for (const item of allActive) {
          item.controlling = false;
          item.controlGeneration++;
        }
        this.controlRevocation++;
        this.controlGeneration++;
        this.deps.files?.reset();
        this.settleInputRecovery('cancelled');
        this.deps.stopInput();
        if (allActive.some((item) => item.privacyActive)) this.deps.stopVideo();
      }
      const pending = Promise.resolve()
        .then(() =>
          protect(
            () =>
              allActive.some((item) => this.hasActiveLease(item)) &&
              !cancellation.signal.aborted &&
              this.deps.authorized(guardPeer) &&
              this.authenticationCurrent(guardPeer, guardAuthSession),
            cancellation.signal,
          ),
        )
        .then((outcome) => {
          covered = outcome === 'covered';
          this.stoppingLocked = !covered;
          protectedSuccessfully = true;
        })
        .finally(async () => {
          const allowCoveredExit = !this.forceStopCancelledCover;
          this.stopping = null;
          this.stoppingMode = null;
          this.stoppingReason = null;
          this.stoppingControlRevoked = false;
          this.lockAbort = null;
          this.locking = false;
          if ((!preserveOnLockFailure || protectedSuccessfully) && allActive.some((item) => this.hasActiveLease(item)))
            await this.stop(active.peer, false, reason);
          if (
            covered &&
            allowCoveredExit &&
            RESUMABLE_AFTER_COVER.has(reason) &&
            allActive.some((item) => this.isUserStoppedLease(item.peer, item.lease))
          ) {
            for (const item of allActive) this.markCoveredExit(item.peer, item.lease);
          }
        });
      this.stopping = pending;
      void pending.catch(() => log.warn('Screen lock failed while ending remote desktop'));
      return pending;
    }
    if (active) this.lastEnded = { peer: active.peer, lease: active.lease };
    this.clipboardTransfer.reset();
    this.deps.files?.reset();
    this.controlRevocation++;
    this.controlGeneration++;
    for (const item of allActive) {
      item.controlling = false;
      item.controlGeneration++;
    }
    this.settleInputRecovery('cancelled');
    this.deferredLeaseStops.clear();
    this.deferredLeaseControl.clear();
    this.deferredSafetyNeedsRestore = false;
    this.deferredSafetyRestored = false;
    this.leases.clear();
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
    const covered = this.coveredExits.get(peer);
    if (!stopped || stopped.size === 0 || !covered || this.deps.exitCoverUp?.() !== true)
      return false;
    for (const lease of stopped) {
      if (!covered.has(lease)) return false;
    }
    return true;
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
    if (this.leases.size === 0) return false;
    let explicit: boolean | undefined;
    for (const item of this.leases.values()) {
      if (item.lockOnExit === true) return true;
      if (item.lockOnExit === false) explicit = false;
    }
    if (explicit === false) return false;
    for (const item of this.leases.values()) {
      if (item.privacyLockOnExit === true || item.idleTimeoutMinutes || item.hostIdle)
        return true;
    }
    return false;
  }
  private holdVideo(keepVideo: boolean | undefined, lease?: string, deferStop = false): boolean {
    const paused = keepVideo
      ? this.deps.multiDisplay
        ? this.deps.pauseVideo?.(lease)
        : this.deps.pauseVideo?.()
      : false;
    if (paused) return true;
    if (!deferStop) {
      if (this.deps.multiDisplay) this.deps.stopVideo(lease);
      else this.deps.stopVideo();
    }
    return false;
  }
  private async resumeVideo(
    display: RemoteDesktopDisplay,
    lease?: string,
    deferStop = false,
  ): Promise<boolean> {
    const resumed = this.deps.multiDisplay
      ? await this.deps.resumeVideo?.(display, lease).catch(() => false)
      : await this.deps.resumeVideo?.(display).catch(() => false);
    if (resumed) return true;
    if (!deferStop) {
      if (this.deps.multiDisplay) this.deps.stopVideo(lease);
      else this.deps.stopVideo();
    }
    return false;
  }
  private async temporaryResolution(
    peer: string,
    active: ActiveLease,
    modeId: string,
    keepVideo?: boolean,
    control?: boolean,
    source: 'relay' | 'media' = 'relay',
  ): Promise<RemoteDesktopLease> {
    if (!active.controlling) throw new Error('DESKTOP_VIEW_ONLY');
    if (this.leases.size > 1) throw new Error('DESKTOP_DISPLAY_BUSY');
    if (!this.deps.resolution || !this.deps.displayModes)
      throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    if (this.anyInputStarting() || this.clipboardPending || this.locking || this.starting)
      throw new Error('DESKTOP_DISPLAY_BUSY');
    const generation = active.controlGeneration;
    const current = () => {
      this.tick();
      return (
        this.hasActiveLease(active) &&
        active.controlling &&
        active.controlGeneration === generation
      );
    };
    const requireCurrent = () => {
      if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
    };
    this.displayChanging = true;
    try {
      this.deps.stopInput();
      const videoKept = this.holdVideo(keepVideo, active.lease);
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
      const resumed = videoKept && (await this.resumeVideo(display, active.lease));
      requireCurrent();
      active.display = display;
      this.viewerGeometryManaged = true;
      active.controlling = false;
      this.controlRevocation++;
      this.controlGeneration++;
      active.controlGeneration++;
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
      if (this.hasActiveLease(active)) this.stop(peer, false, 'display-failed');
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
        try {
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
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'DESKTOP_DISPLAY_CHANGED') throw error;
        }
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
    const targets = [...this.leases.values()].filter((item) => item.controlling || item.inputStarting);
    if (targets.length === 0) return;
    const recover =
      recoverInput &&
      targets.every((item) => item.controlling && !item.inputStarting && !item.backgroundViewing) &&
      !this.inputRecoveryUsed &&
      !this.starting &&
      !this.displayChanging;
    let recovery: NonNullable<RemoteDesktopController['inputRecovery']> | null = null;
    let recoveryOutcome: 'completed' | 'cancelled' = 'cancelled';
    if (recover) {
      this.inputRecoveryUsed = true;
      let settle!: (outcome: 'completed' | 'cancelled') => void;
      const promise = new Promise<'completed' | 'cancelled'>((resolve) => {
        settle = resolve;
      });
      recovery = { leases: new Set(targets), promise, settle };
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
        generation !== this.controlGeneration ||
        !targets.some((item) => this.hasActiveLease(item))
      )
        return;
      for (const item of targets) {
        if (!this.hasActiveLease(item)) continue;
        this.require(item.peer, item.lease);
        const restarting = this.takeControl(item.peer, item, true, 'relay');
        const restartGeneration = item.controlGeneration;
        try {
          await restarting;
        } catch (error) {
          if (this.hasActiveLease(item) && restartGeneration === item.controlGeneration) {
            await this.revokeControl(false, false, item);
            recoveryOutcome = 'completed';
          }
          throw error;
        }
      }
      recoveryOutcome = 'completed';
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
    active: ActiveLease,
    recovering = false,
    source: 'relay' | 'media' = 'relay',
  ): Promise<void> {
    if (this.locking) throw new Error('DESKTOP_BUSY');
    const queuedAt = performance.now();
    const awaited = active.controlRevocation;
    let inFlight = active.inputStarting;
    while (inFlight) {
      await inFlight.catch(() => {});
      if (!this.hasActiveLease(active)) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (awaited !== active.controlRevocation)
        throw new Error(
          this.isUserStoppedLease(peer, active.lease)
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
      inFlight = active.inputStarting;
    }
    if (!recovering) this.inputRecoveryUsed = false;
    this.setBackgroundViewing(active, false);
    if (!this.hasControllingLease()) {
      this.clipboardTransfer.reset();
      this.deps.files?.reset();
    }
    const generation = ++active.controlGeneration;
    if (!active.controlling) {
      let settle!: () => void;
      const starting = new Promise<void>((resolve) => {
        settle = resolve;
      });
      active.inputStarting = starting;
      try {
        if (!active.screen)
          await (active.handoff
            ? this.deps.multiDisplay
              ? this.deps.startInput(active.display.id, active.handoff, active.lease)
              : this.deps.startInput(active.display.id, active.handoff)
            : this.deps.multiDisplay
              ? this.deps.startInput(active.display.id, undefined, active.lease)
              : this.deps.startInput(active.display.id));
        if (
          generation !== active.controlGeneration ||
          !this.hasActiveLease(active) ||
          !this.deps.authorized(peer)
        ) {
          if (this.hasControllingLease()) this.deps.stopInput(active.lease, active.display.id);
          else this.deps.stopInput();
          throw new Error(
            this.isUserStoppedLease(peer, active.lease)
              ? 'DESKTOP_STOPPED'
              : 'DESKTOP_LEASE_EXPIRED',
          );
        }
        this.require(peer, active.lease);
        active.controlling = true;
      } catch (error) {
        if (
          !recovering &&
          this.hasActiveLease(active) &&
          generation === active.controlGeneration &&
          !this.hasControllingLease()
        )
          await this.clearSafety(this.privacyActive).catch((restoreError) => {
            if (!hasWindowsMuteDiagnostic(restoreError)) {
              log.warn('Safety restoration failed after control reacquisition', restoreError);
            }
          });
        throw error;
      } finally {
        if (active.inputStarting === starting) active.inputStarting = null;
        settle();
      }
    }
    this.deps.changed();
  }
  private async withControl(
    peer: string,
    active: ActiveLease,
    reply: RemoteDesktopLease,
    source: 'relay' | 'media' = 'relay',
  ): Promise<RemoteDesktopLease> {
    try {
      await this.takeControl(peer, active, false, source);
    } catch (error) {
      if (!this.hasActiveLease(active)) throw error;
    }
    return { ...reply, controlling: active.controlling };
  }
  stopByUser(): void {
    const all = [...this.leases.values()];
    if (all.length > 0) {
      for (const item of all) this.markUserStopped(item.peer, item.lease);
    } else if (this.lastEnded) {
      this.markUserStopped(this.lastEnded.peer, this.lastEnded.lease);
    }
    this.stop(undefined, undefined, 'user-stop');
  }
  async stopPrivacyByUser(): Promise<void> {
    const active = this.active;
    if (!active || !this.exitLockEnabled()) {
      this.stopByUser();
      return;
    }
    const all = [...this.leases.values()];
    const ending = this.stop(active.peer, true, 'privacy-exit');
    for (const item of all) this.markUserStopped(item.peer, item.lease);
    try {
      await ending;
    } finally {
      if (all.some((item) => this.hasActiveLease(item)))
        this.stop(active.peer, undefined, 'user-stop');
    }
  }
  privacyFailed(terminateOnly = false): Promise<void> {
    this.pendingPrivacy?.cancel();
    if (this.privacyActive) terminateOnly = true;
    const active = this.active;
    if (!active) return Promise.resolve();
    if (terminateOnly) {
      for (const item of this.leases.values()) this.markUserStopped(item.peer, item.lease);
    }
    return this.stop(active.peer, terminateOnly ? false : undefined, 'privacy-failed');
  }
  private require(peer: string, lease: string, allowDeferredStop = false): ActiveLease {
    this.tick();
    if (!allowDeferredStop && this.isUserStoppedLease(peer, lease))
      throw new Error(this.idleStopped.has(peer) ? 'DESKTOP_IDLE_TIMEOUT' : 'DESKTOP_STOPPED');
    const active = this.leases.get(lease);
    if (!active || active.peer !== peer || (!allowDeferredStop && this.accessRevoked(active)) ||
      (this.lockingForExit && active.privacyActive))
      throw new Error('DESKTOP_LEASE_EXPIRED');
    if (allowDeferredStop && !this.authenticationCurrent(active.peer, active.authenticationSession))
      throw new Error('DESKTOP_AUTHENTICATION_REQUIRED');
    return active;
  }
  viewHeartbeat(lease: string): void {
    this.tick();
    const active = this.leases.get(lease);
    if (!active) return;
    active.mediaHeartbeatAt = this.now();
    if (active.backgroundViewing && !active.controlling) {
      active.expires = this.now() + REMOTE_DESKTOP_LEASE_MS;
      active.diagnostics.heartbeats.add({ receivedAt: this.now(), result: 'media-accepted' });
    }
  }
  windowFocused(id: string, serial: number): void {
    this.tick();
    if (this.leases.size !== 1) return;
    const active = this.active;
    if (!this.deps.windowDisplay || !active?.controlling || active.handoff || active.screen ||
        active.backgroundViewing || this.displayChanging || active.windowSequence !== serial ||
        active.display.id === id) return;
    const hint = { id, serial };
    active.windowTarget = { hint, expires: this.now() + 5000 };
    this.deps.windowDisplay.notify(active.lease, hint);
  }
  private windowHint(active: ActiveLease): RemoteWindowDisplay | undefined {
    return this.leases.size === 1 && active.controlling && !active.backgroundViewing && active.windowTarget &&
      active.windowTarget.expires > this.now() ? active.windowTarget.hint : undefined;
  }
  private async switchDisplay(
    peer: string,
    active: ActiveLease,
    request: Extract<RemoteDesktopRequest, { op: 'switchDisplay' }>,
    source: 'relay' | 'media' = 'relay',
  ): Promise<RemoteDesktopLease | null> {
    if (!active.controlling || active.backgroundViewing) throw new Error('DESKTOP_VIEW_ONLY');
    if (source === 'media' && (!this.deps.pauseVideo || !this.deps.resumeVideo))
      throw new Error('DESKTOP_CHANNEL_UNSUPPORTED');
    const adapter = this.deps.windowDisplay;
    const directSwitch = this.deps.switchInput;
    if (request.serial !== undefined ? !adapter : !adapter && !directSwitch)
      throw new Error('DESKTOP_INPUT_UNSUPPORTED');
    const checkAvailable = () => {
      if (this.displayChanging || this.anyInputStarting() || this.clipboardPending ||
          this.privacyInFlight || this.locking || this.starting) throw new Error('DESKTOP_DISPLAY_BUSY');
      for (const item of this.leases.values()) {
        if (item !== active && (item.display.id === request.displayId || item.sourceDisplayId === request.displayId))
          throw new Error('DESKTOP_DISPLAY_BUSY');
      }
    };
    checkAvailable();
    if (this.viewerDisplay || this.originalResolution) return null;
    const generation = active.controlGeneration;
    const current = () => this.require(peer, request.lease) === active &&
      generation === active.controlGeneration && active.controlling && !active.backgroundViewing;
    const matches = () => {
      const hint = this.windowHint(active);
      return request.serial === undefined || (hint?.serial === request.serial && hint.id === request.displayId);
    };
    if (!matches()) return null;
    let display: RemoteDesktopDisplay | undefined;
    if (this.deps.listDisplays) {
      const displays = await this.deps.listDisplays();
      if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      display = displays.find((item) => item.id === request.displayId);
    } else {
      const caps = await this.deps.capabilities();
      if (!current() || !caps.enabled || !caps.canControl) throw new Error('DESKTOP_LEASE_EXPIRED');
      display = caps.displays.find((item) => item.id === request.displayId);
    }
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
      inputSwitched =
        request.serial !== undefined
          ? this.deps.multiDisplay
            ? await adapter!.switchInput(display.id, active.lease)
            : await adapter!.switchInput(display.id)
          : directSwitch
            ? await directSwitch(display.id, active.lease)
            : this.deps.multiDisplay
              ? await adapter!.switchInput(display.id, active.lease)
              : await adapter!.switchInput(display.id);
      if (!inputSwitched) throw new Error('DESKTOP_DISPLAY_BUSY');
      if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      active.display = display;
      active.sourceDisplayId = display.id;
      this.viewerGeometryManaged = false;
      const deferStop = source === 'media';
      const videoKept =
        this.holdVideo(true, active.lease, deferStop) &&
        (await this.resumeVideo(display, active.lease, deferStop));
      if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      this.deps.changed();
      return { lease: active.lease, display, controlling: true, videoKept };
    } catch (error) {
      if (inputSwitched !== false && this.hasActiveLease(active))
        void this.stopLease(active, false, 'display-failed');
      throw error;
    } finally {
      this.switchingScreen = this.displayChanging = false;
    }
  }
  input(lease: string, sequence: number, events: unknown, unordered = false): void {
    const active = this.leases.get(lease);
    if (!active)
      throw new Error(
        this.isAnyUserStoppedLease(lease)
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
    const generation = active.controlGeneration;
    const follow = this.leases.size === 1 && this.deps.windowDisplay && !active.handoff && !active.screen;
    if (follow && request.events.some((event) => event.kind !== 'move' && event.kind !== 'release')) {
      active.windowSequence = sequence;
      active.windowTarget = undefined;
    }
    active.lastClick = undefined;
    const delivered = this.deps.multiDisplay
      ? this.deps.input(
          request.events,
          follow ? sequence : undefined,
          active.display.id,
          active.lease,
        )
      : follow
        ? this.deps.input(request.events, sequence)
        : this.deps.input(request.events);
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
    if (generation === active.controlGeneration) this.inputRecoveryUsed = false;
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
        ...(this.deps.switchInputSource && caps.canControl ? { switchInputSource: true } : {}),
        ...(this.deps.windowDisplay && caps.canControl && publicDisplays.length > 1 ? { windowDisplay: true } : {}),
        ...(this.deps.multiDisplay && caps.enabled && publicDisplays.length > 1 ? { multiDisplay: true } : {}),
        resolutionRestore: Boolean(
          caps.displayModes && this.deps.resolution && this.deps.displayModes,
        ),
        ...(this.deps.handoffWindow ? { handoffWindow: true } : {}),
        ...(this.deps.liveScreens ? { liveScreens: true } : {}),
        ...(caps.enabled && this.deps.authorized(peer) ? { sessionControl: true } : {}),
        ...(caps.enabled && this.deps.authorized(peer) && this.deps.lockScreen
          ? { standaloneLock: true }
          : {}),
      };
    }
    if (!this.deps.authorized(peer)) throw new Error('DESKTOP_DISABLED');
    if (request.op === 'sessions') {
      this.authenticationSession(peer);
      return { sessions: this.activeSessions() } satisfies RemoteDesktopSessionsReply;
    }
    if (request.op === 'forceStop') {
      const session = this.authenticationSession(peer);
      if (request.lockScreen === true && !this.deps.lockScreen) {
        throw new Error('DESKTOP_LOCK_UNAVAILABLE');
      }
      const targetPeer = request.peerDeviceId;
      const matched = [...this.leases.values()].filter(
        (item) => !targetPeer || item.peer === targetPeer,
      );
      if (matched.length > 0) {
        if (request.lockScreen !== true) {
          for (const item of matched) this.markUserStopped(item.peer, item.lease);
        }
        if (this.stopping) {
          const previousStoppingMode = this.stoppingMode;
          this.forceStopCancelledCover = true;
          let stoppingError: unknown;
          try {
            await this.stopping;
          } catch (error) {
            stoppingError = error;
          }
          if (stoppingError && request.lockScreen === true && previousStoppingMode === 'remote-force-stop') {
            throw stoppingError;
          }
          if (request.lockScreen === true && previousStoppingMode !== 'remote-force-stop' && this.stoppingLocked) {
            for (const item of matched) this.markUserStopped(item.peer, item.lease);
          }
          for (const item of matched) {
            const covers = this.coveredExits.get(item.peer);
            if (covers) {
              covers.delete(item.lease);
              if (covers.size === 0) this.coveredExits.delete(item.peer);
            }
          }
          const matchedStillActive = matched.some((item) => this.hasActiveLease(item));
          if (matchedStillActive) {
            await this.stop(targetPeer, false, 'remote-force-stop');
          }
          if (request.lockScreen === true && !this.stoppingLocked) {
            await this.lockStandalone(peer, session);
            if (previousStoppingMode !== 'remote-force-stop') {
              for (const item of matched) this.markUserStopped(item.peer, item.lease);
            }
          }
        } else {
          await this.stop(
            targetPeer,
            request.lockScreen === true,
            'remote-force-stop',
            { peer, authenticationSession: session },
          );
        }
        return {
          stopped: matched.length,
          ...(request.lockScreen === true ? { locked: true } : {}),
        } satisfies RemoteDesktopForceStopReply;
      }
      if (
        (this.pendingPrivacy && (!targetPeer || this.pendingPrivacy.peer === targetPeer))
        || (this.starting && (!targetPeer || this.startingPeer === targetPeer))
        || (this.startQueuePending > 0 && (!targetPeer || this.startQueuePeer === targetPeer))
      ) {
        if (request.lockScreen === true) {
          await this.lockStandalone(peer, session);
          await this.stop(targetPeer, false, 'remote-force-stop');
        } else {
          await this.stop(targetPeer, false, 'remote-force-stop');
        }
      } else if (request.lockScreen === true) {
        await this.lockStandalone(peer, session);
      }
      if (request.lockScreen === true) {
        return { stopped: 0, locked: true } satisfies RemoteDesktopForceStopReply;
      }
      return { stopped: 0 } satisfies RemoteDesktopForceStopReply;
    }
    if (request.op === 'lockScreen') {
      const session = this.authenticationSession(peer);
      await this.lockStandalone(peer, session);
      return { locked: true } satisfies RemoteDesktopStandaloneLockReply;
    }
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
      if (source === 'media' && (request.privacyScreenOnStart || this.privacyActive))
        throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      const queuedGeneration = this.startGeneration;
      const runStart = async (queued: boolean) => {
        try {
          if (queuedGeneration !== this.startGeneration) throw new Error('DESKTOP_DISABLED');
          const lease = request.screen
            ? await this.startScreen(peer, request, queued)
            : await this.start(peer, request, queued);
          if (request.privacyScreenOnStart) {
            const active = this.require(peer, lease.lease);
            if (!active.controlling || !active.privacyActive) {
              await this.stop(peer, false, 'privacy-failed');
              throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
            }
            return lease;
          }
          const started = this.leases.get(lease.lease);
          return request.control && started
            ? this.withControl(peer, started, lease, source)
            : lease;
        } finally {
          if (queued) {
            this.startQueuePending--;
            if (this.startQueuePending === 0) this.startQueuePeer = null;
          }
        }
      };
      const allowQueue =
        request.multiDisplay === true &&
        this.deps.multiDisplay === true &&
        request.handoff === undefined &&
        request.screen === undefined;
      if (this.startQueuePending > 0) {
        if (!allowQueue || this.startQueuePeer !== peer) {
          return runStart(false);
        }
        this.startQueuePending++;
        const queued = this.startQueue.then(
          () => runStart(true),
          () => runStart(true),
        );
        this.startQueue = queued.then(
          () => {},
          () => {},
        );
        return queued;
      }
      this.startQueuePeer = peer;
      this.startQueuePending = 1;
      const pending = runStart(true);
      this.startQueue = pending.then(
        () => {},
        () => {},
      );
      return pending;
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
    candidate: ActiveLease,
    lease: RemoteDesktopLease,
    assertCurrent: () => void,
    coexist = false,
  ): Promise<RemoteDesktopLease> {
    const { peer, authenticationSession } = candidate;
    if (coexist && this.hasProtectedLease(peer)) {
      const deadline = performance.now() + PRIVACY_START_TIMEOUT_MS;
      const check = () => {
        if (performance.now() >= deadline) throw new Error('DESKTOP_PRIVACY_TIMEOUT');
        assertCurrent();
        if (!this.hasProtectedLease(peer)) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      };
      check();
      let input: Promise<void> | undefined;
      try {
        input = Promise.resolve().then(() => {
          check();
          return this.deps.multiDisplay
            ? this.deps.startInput(candidate.display.id, undefined, candidate.lease)
            : this.deps.startInput(candidate.display.id);
        }).finally(() => {
          if (candidate.inputStarting === input) candidate.inputStarting = null;
        });
        candidate.inputStarting = input;
        await input;
        check();
        candidate.controlling = true;
        candidate.privacyActive = true;
        candidate.expires = this.now() + REMOTE_DESKTOP_LEASE_MS;
        this.inputRecoveryUsed = false;
        this.leases.set(candidate.lease, candidate);
        this.deps.changed();
        return { ...lease, controlling: true, privacyActive: true };
      } catch (error) {
        if (input) this.deps.stopInput(candidate.lease, candidate.display.id);
        if (error instanceof Error && error.message === 'DESKTOP_PRIVACY_TIMEOUT')
          throw new Error('DESKTOP_PRIVACY_TIMEOUT');
        throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      }
    }
    const generation = ++this.privacyGeneration;
    this.privacyInFlight = null;
    this.privacyApplied = null;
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
      (this.hasProtectedLease(peer) || (this.pendingPrivacy?.current === current &&
        this.startingPeer === peer && this.leases.size === 0)) &&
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
      if (this.anyInputStarting()) throw new Error('DESKTOP_BUSY');
      input = Promise.resolve().then(() => {
        check();
        return this.deps.multiDisplay
          ? this.deps.startInput(candidate.display.id, undefined, candidate.lease)
          : this.deps.startInput(candidate.display.id);
      }).finally(() => {
        if (candidate.inputStarting === input) candidate.inputStarting = null;
      });
      candidate.inputStarting = input;
      await Promise.race([input, cancellation]);
      check();
      candidate.controlling = true;
      candidate.privacyActive = true;
      candidate.expires = this.now() + REMOTE_DESKTOP_LEASE_MS;
      this.inputRecoveryUsed = false;
      this.pendingPrivacy = null;
      this.lastReplacedDisplay = null;
      this.leases.set(candidate.lease, candidate);
      this.deps.changed();
      return { ...lease, controlling: true, privacyActive: true };
    } catch (error) {
      cancelled = true;
      if (this.hasActiveLease(candidate)) {
        void this.stop(peer, false, 'privacy-failed');
      } else if (this.pendingPrivacy?.current === current) {
        this.pendingPrivacy = null;
        try {
          if (input) {
            if (candidate.inputStarting === input) candidate.inputStarting = null;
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
  private findLeaseForDisplay(peer: string, displayId: string): ActiveLease | null {
    for (const item of this.leases.values()) {
      if (
        item.peer === peer &&
        !item.handoff &&
        !item.screen &&
        item.sourceDisplayId === displayId
      )
        return item;
    }
    return null;
  }
  private async start(
    peer: string,
    request: Extract<ReturnType<typeof parseRemoteDesktopRequest>, { op: 'start' }>,
    queued = false,
  ): Promise<RemoteDesktopLease> {
    const authenticationSession = this.authenticationSession(peer);
    if (request.resume && this.hasUserStopped(peer) && !this.resumeOverCover(peer))
      throw new Error(this.idleStopped.has(peer) ? 'DESKTOP_IDLE_TIMEOUT' : 'DESKTOP_STOPPED');
    if (request.handoff !== undefined && !this.deps.handoffWindow)
      throw new Error('DESKTOP_HANDOFF_UNAVAILABLE');
    if (request.resume && request.handoff === undefined && !request.privacyScreenOnStart &&
        this.protectedPeers.has(peer)) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    const allowCoexist =
      request.multiDisplay === true &&
      this.deps.multiDisplay === true &&
      request.handoff === undefined &&
      request.screen === undefined;
    const samePeer = this.active?.peer === peer;
    const hasSpecialLease = [...this.leases.values()].some((item) => item.handoff || item.screen);
    const matchingDisplayLease =
      request.handoff === undefined ? this.findLeaseForDisplay(peer, request.displayId) : null;
    const resumesActive =
      request.resume === true &&
      samePeer &&
      (request.handoff !== undefined
        ? this.leases.size === 1 && this.active?.handoff?.requestId === request.handoff
        : matchingDisplayLease !== null && (allowCoexist || this.leases.size === 1));
    const hasOtherSamePeerLease = samePeer && this.leases.size > (matchingDisplayLease ? 1 : 0);
    const coexisting =
      allowCoexist &&
      hasOtherSamePeerLease &&
      !hasSpecialLease &&
      (!matchingDisplayLease || request.resume === true || request.takeover === true);
    if (coexisting) {
      if (
        this.viewerDisplay ||
        this.viewerDisplayCreating ||
        this.originalResolution ||
        this.displayRestoring
      )
        throw new Error('DESKTOP_DISPLAY_BUSY');
      if (Boolean(request.privacyScreenOnStart) !== this.privacyActive)
        throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      if (!matchingDisplayLease && this.leases.size >= MAX_MULTI_DISPLAY_LEASES)
        throw new Error('DESKTOP_BUSY');
    }
    if (
      this.locking ||
      Boolean(this.standaloneLockState) ||
      this.starting ||
      (!queued && this.startQueuePending > 0) ||
      this.displayChanging ||
      (this.leases.size > 0 && !request.takeover && !resumesActive && !coexisting)
    )
      throw new Error('DESKTOP_BUSY');
    const lastInputAt =
      resumesActive && matchingDisplayLease
        ? matchingDisplayLease.lastInputAt
        : coexisting
          ? this.latestInputAt()
          : this.idleNow();
    this.starting = true;
    this.startingPeer = peer;
    const generation = this.startGeneration;
    try {
      let replacedDisplay: { fromId: string; toId: string } | null = null;
      if (
        this.leases.size === 0 &&
        (this.viewerDisplay ||
          this.viewerDisplayCreating ||
          this.originalResolution ||
          this.displayRestoring)
      ) {
        replacedDisplay = (await this.restoreStoppedDisplay()) ?? replacedDisplay;
      }
      if (this.leases.size === 0 && this.deps.prepare) {
        const current = () =>
          this.startingPeer === peer &&
          generation === this.startGeneration &&
          this.deps.authorized(peer) &&
          this.authenticationCurrent(peer, authenticationSession);
        if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
        await this.deps.prepare(current);
        if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      }
      const assertStartCurrent = (requireNoConflict: boolean): void => {
        if (
          this.startingPeer !== peer ||
          generation !== this.startGeneration ||
          !this.deps.authorized(peer)
        )
          throw new Error('DESKTOP_DISABLED');
        if (!this.authenticationCurrent(peer, authenticationSession))
          throw new Error('DESKTOP_AUTHENTICATION_REQUIRED');
        if (this.locking) throw new Error('DESKTOP_BUSY');
        if (requireNoConflict) {
          if (coexisting) {
            if (
              this.leases.size > 0 &&
              (this.active?.peer !== peer ||
                this.findLeaseForDisplay(peer, request.displayId) !== null)
            )
              throw new Error('DESKTOP_BUSY');
          } else if (this.leases.size > 0) {
            throw new Error('DESKTOP_BUSY');
          }
        }
        if (request.resume && this.hasUserStopped(peer) && !this.resumeOverCover(peer))
          throw new Error(this.idleStopped.has(peer) ? 'DESKTOP_IDLE_TIMEOUT' : 'DESKTOP_STOPPED');
      };
      const hadCleanup = Boolean(
        (!coexisting && this.leases.size > 0) ||
          matchingDisplayLease ||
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
      if (coexisting) {
        const replaced = this.findLeaseForDisplay(peer, displayId);
        if (replaced) {
          if (request.takeover) this.markUserStopped(replaced.peer, replaced.lease);
          stoppedActive = true;
          await this.stopLease(replaced, false, request.takeover ? 'takeover' : 'resume-replaced');
        }
      } else if (request.takeover && this.leases.size > 0) {
        for (const item of this.leases.values()) this.markUserStopped(item.peer, item.lease);
        stoppedActive = true;
        await this.stop(this.active!.peer, false, 'takeover');
      } else if (resumesActive && this.leases.size > 0) {
        stoppedActive = true;
        if (matchingDisplayLease && this.leases.size > 1) {
          await this.stopLease(matchingDisplayLease, false, 'resume-replaced');
        } else {
          await this.stop(peer, false, 'resume-replaced');
        }
      }
      const hadSafetyWait = await this.waitForSafetyRestoration();
      assertStartCurrent(true);
      const restoredDisplay = Boolean(
        !coexisting &&
          (this.viewerDisplay ||
            this.viewerDisplayCreating ||
            this.originalResolution ||
            this.displayRestoring),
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
      const candidate: ActiveLease = {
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
        controlGeneration: 0,
        controlRevocation: 0,
        inputStarting: null,
        framePending: false,
        lastFrame: -Infinity,
        authenticationSession,
        lockOnExit: handoff ? undefined : request.lockOnExit,
        ...(handoff ? { handoff } : {}),
      };
      if (request.privacyScreenOnStart) {
        this.protectedPeers.add(peer);
        return await this.startProtected(
          candidate,
          lease,
          () => assertStartCurrent(true),
          coexisting && this.hasProtectedLease(peer),
        );
      }
      if (!handoff) this.protectedPeers.delete(peer);
      this.lastReplacedDisplay = null;
      this.leases.set(candidate.lease, candidate);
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
    queued = false,
  ): Promise<RemoteDesktopLease> {
    const target = request.screen!;
    const authenticationSession = this.authenticationSession(peer);
    if (!this.deps.liveScreens) throw new Error('DESKTOP_SCREEN_UNAVAILABLE');
    if (request.resume && this.hasUserStopped(peer) && !this.resumeOverCover(peer)) throw new Error('DESKTOP_STOPPED');
    const resumesActive =
      request.resume &&
      this.leases.size === 1 &&
      this.active?.peer === peer &&
      this.active.screen?.plugin === target.plugin &&
      this.active.screen.id === target.id;
    if (
      this.locking ||
      Boolean(this.standaloneLockState) ||
      this.starting ||
      (!queued && this.startQueuePending > 0) ||
      this.displayChanging ||
      (this.leases.size > 0 && !request.takeover && !resumesActive)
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
        this.leases.size === 0 &&
        (this.viewerDisplay ||
          this.viewerDisplayCreating ||
          this.originalResolution ||
          this.displayRestoring)
      )
        await this.restoreStoppedDisplay();
      if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (this.locking || Boolean(this.standaloneLockState)) throw new Error('DESKTOP_BUSY');
      if (request.takeover && this.leases.size > 0) {
        for (const item of this.leases.values()) this.markUserStopped(item.peer, item.lease);
        await this.stop(this.active!.peer, false, 'takeover');
      } else if (resumesActive && this.leases.size > 0) {
        await this.stop(peer, false, 'resume-replaced');
      }
      await this.waitForSafetyRestoration();
      if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (this.locking || this.leases.size > 0) throw new Error('DESKTOP_BUSY');
      if (request.resume && this.hasUserStopped(peer) && !this.resumeOverCover(peer))
        throw new Error('DESKTOP_STOPPED');
      if (
        this.viewerDisplay ||
        this.viewerDisplayCreating ||
        this.originalResolution ||
        this.displayRestoring
      ) {
        await this.restoreStoppedDisplay();
        if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
        if (this.locking || this.leases.size > 0) throw new Error('DESKTOP_BUSY');
      }
      const leaseId = randomUUID();
      const opened = await this.deps.liveScreens.open(target.plugin, target.id, () => {
        if (this.leases.has(leaseId)) void this.stop(undefined, false, 'screen-ended');
      }, target.pluginIdentity);
      if (!current() || this.leases.size > 0) {
        this.deps.liveScreens.close();
        throw new Error('DESKTOP_LEASE_EXPIRED');
      }
      if (request.resume && this.hasUserStopped(peer) && !this.resumeOverCover(peer)) {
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
      this.leases.set(leaseId, {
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
        controlGeneration: 0,
        controlRevocation: 0,
        inputStarting: null,
        framePending: false,
        lastFrame: -Infinity,
        authenticationSession,
        lastInputAt: this.idleNow(),
      });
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
      { op: 'capabilities' | 'permissions' | 'screens' | 'sessions' | 'forceStop' | 'lockScreen' | 'start' }
    >,
    source: 'relay' | 'media',
  ): Promise<unknown> {
    const active = this.require(
      peer,
      request.lease,
      request.op === 'stop' && this.locking && this.stoppingReason === 'remote-force-stop',
    );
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
        return this.switchDisplay(peer, active, request, source);
      case 'moveWindowHere': {
        if (!active.controlling || active.backgroundViewing) throw new Error('DESKTOP_VIEW_ONLY');
        if (!this.deps.windowDisplay) throw new Error('DESKTOP_INPUT_UNSUPPORTED');
        if (this.locking || this.starting || this.privacyInFlight || this.anyInputStarting())
          throw new Error('DESKTOP_DISPLAY_BUSY');
        active.windowTarget = undefined;
        active.windowSequence = undefined;
        active.lastInputAt = this.idleNow();
        const moved = await this.deps.windowDisplay.moveHere(active.display.id);
        this.require(peer, active.lease);
        return { moved };
      }
      case 'switchInputSource': {
        if (!active.controlling || active.backgroundViewing) throw new Error('DESKTOP_VIEW_ONLY');
        if (!this.deps.switchInputSource) throw new Error('DESKTOP_INPUT_UNSUPPORTED');
        if (this.locking || this.starting || this.privacyInFlight || this.anyInputStarting())
          throw new Error('DESKTOP_DISPLAY_BUSY');
        active.lastInputAt = this.idleNow();
        const switched = await this.deps.switchInputSource();
        this.require(peer, active.lease);
        return { switched };
      }
      case 'windowAction': {
        if (!active.controlling) throw new Error('DESKTOP_VIEW_ONLY');
        if (!this.deps.windowAction) throw new Error('DESKTOP_INPUT_UNSUPPORTED');
        const generation = active.controlGeneration;
        const current = () => {
          this.tick();
          return (
            this.hasActiveLease(active) &&
            active.controlling &&
            active.controlGeneration === generation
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
        if (this.privacyInFlight?.enabled === request.enabled)
          return this.privacyInFlight.promise;
        if (!this.privacyInFlight && this.privacyApplied === request.enabled) {
          if (request.enabled && this.deps.recheckPrivacyScreen) {
            const generation = this.privacyGeneration;
            await this.deps.recheckPrivacyScreen();
            this.tick();
            if (generation !== this.privacyGeneration || !this.hasActiveLease(active) || !active.controlling)
              throw new Error('DESKTOP_LEASE_EXPIRED');
          }
          return { enabled: request.enabled };
        }
        const generation = ++this.privacyGeneration;
        this.privacyApplied = null;
        const current = () => {
          this.tick();
          return (
            this.active?.peer === peer &&
            (this.hasControllingLease() || this.viewOnlyBackground) &&
            generation === this.privacyGeneration
          );
        };
        const promise = this.deps
          .privacyScreen(request.enabled, current)
          .then(() => {
            if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
            this.privacyApplied = request.enabled;
            return { enabled: request.enabled };
          })
          .finally(() => {
            if (generation === this.privacyGeneration) this.privacyInFlight = null;
          });
        this.privacyInFlight = { enabled: request.enabled, promise };
        return promise;
      }
      case 'clipboardSync': {
        if (request.enabled && (!active.controlling || !this.deps.clipboardVersion))
          throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
        if (active.clipboardSync !== request.enabled) {
          active.clipboardSync = request.enabled;
          if (request.enabled) {
            this.syncGeneration++;
            this.clipboardTransfer.resetSync();
          } else {
            this.stopClipboardSync(active);
          }
        }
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
        if (this.leases.size > 1) throw new Error('DESKTOP_DISPLAY_BUSY');
        if (this.anyInputStarting() || this.clipboardPending || this.locking || this.starting)
          throw new Error('DESKTOP_DISPLAY_BUSY');
        if (!this.deps.createViewerDisplay) throw new Error('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE');
        const generation = active.controlGeneration;
        const current = () => {
          this.tick();
          return (
            this.hasActiveLease(active) && generation === active.controlGeneration && active.controlling
          );
        };
        this.displayChanging = true;
        try {
          this.deps.stopInput();
          const videoKept = this.holdVideo(request.keepVideo, active.lease);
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
                if (this.hasActiveLease(active)) this.stop(peer, undefined, 'display-failed');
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
          const resumed = videoKept && (await this.resumeVideo(display, active.lease));
          if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
          this.viewerGeometryManaged = true;
          active.display = display;
          active.controlling = false;
          this.controlRevocation++;
          this.controlGeneration++;
          active.controlGeneration++;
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
          if (this.hasActiveLease(active)) this.stop(peer, false, 'display-failed');
          throw error;
        } finally {
          this.resolutionWrite = null;
          this.displayChanging = false;
        }
      }
      case 'stop': {
        if (request.lockScreen && !this.deps.lockScreen)
          throw new Error('DESKTOP_LOCK_UNAVAILABLE');
        await this.stopLease(
          active,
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
        if (this.inputRecovery?.leases.has(active)) {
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
          await this.revokeControl(true, true, active);
          this.stopClipboardSync(active);
        } else {
          this.deps.changed();
        }
        return { controlling: active.controlling };
      }
      case 'control': {
        if (!request.enabled) {
          if (this.locking) throw new Error('DESKTOP_BUSY');
          await this.revokeControl(false, true, active);
          return { controlling: active.controlling };
        }
        if (this.inputRecovery?.leases.has(active)) {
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
        const generation = active.controlGeneration;
        const current = () => {
          this.tick();
          return this.hasActiveLease(active) && active.controlling && generation === active.controlGeneration &&
            !active.backgroundViewing && !this.locking && this.deps.authorized(peer);
        };
        const files = this.deps.files;
        const handle = () => files.handle(request, current, events => this.deps.input(events, undefined, active.display.id, active.lease),
          JSON.stringify([peer, active.authenticationSession]), active.display.id, () => this.deps.directFiles?.(peer) === true);
        if (request.action === 'read' || request.action === 'write') return handle();
        if (request.action === 'begin' || request.action === 'offer' || request.action === 'resume')
          active.lastInputAt = this.idleNow();
        if (this.clipboardPending) throw new Error('DESKTOP_CLIPBOARD_BUSY');
        this.clipboardPending = true;
        try {
          return await handle();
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
        const generation = active.controlGeneration;
        const syncGeneration = this.syncGeneration;
        const isCurrent = () => {
          this.tick();
          return (
            this.hasActiveLease(active) &&
            active.controlling &&
            generation === active.controlGeneration &&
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
          click.generation !== active.controlGeneration ||
          request.sequence !== active.sequence ||
          !this.deps.editableAt
        ) return { editable: false };
        active.lastClick = undefined;
        const display = active.display;
        const isCurrent = () =>
          this.hasActiveLease(active) &&
          active.controlling &&
          active.sequence === request.sequence &&
          click.generation === active.controlGeneration &&
          active.display === display &&
          !this.displayChanging;
        if (!(await click.delivered) || !isCurrent()) return { editable: false };
        this.require(peer, request.lease);
        const editable = await (active.handoff
          ? this.deps.editableAt(display.id, click.x, click.y, active.handoff)
          : this.deps.editableAt(display.id, click.x, click.y));
        this.require(peer, request.lease);
        return { editable: editable && isCurrent() };
      }
      case 'input':
        this.input(request.lease, request.sequence, request.events);
        return { ok: true };
      case 'frame': {
        if (this.displayChanging) return { jpeg: null };
        const display = active.display;
        if (active.framePending || this.now() - active.lastFrame < 250) return { jpeg: null };
        active.framePending = true;
        active.lastFrame = this.now();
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
          active.framePending = false;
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
        if (this.anyInputStarting() || this.clipboardPending || this.locking || this.starting)
          throw new Error('DESKTOP_DISPLAY_BUSY');
        const restoringViewer = this.viewerDisplay !== null;
        const generation = active.controlGeneration;
        const current = () => {
          this.tick();
          return (
            this.hasActiveLease(active) && active.controlling && generation === active.controlGeneration
          );
        };
        const beforeChange = () => {
          if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
          if (this.originalResolution?.displayId === active.sourceDisplayId) {
            this.originalResolution = null;
          }
          this.stopLease(active, false, 'display-changed');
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
          if (restoringViewer && current()) this.stopLease(active, false, 'display-failed');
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
