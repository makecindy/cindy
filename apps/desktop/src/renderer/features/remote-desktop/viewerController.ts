import {
  DESKTOP_KEY_CODES,
  REMOTE_DESKTOP_NETWORK,
  REMOTE_DESKTOP_ICE_SERVERS,
  REMOTE_DESKTOP_MAX_FRAME_BYTES,
  RemoteDesktopViewerSession,
  REMOTE_DESKTOP_CONNECTION_TIMEOUT_MS,
  REMOTE_DESKTOP_LEASE_MS,
  findRememberedMode,
  RemoteDesktopViewerMedia,
  RemoteDesktopAutoVideoRoute,
  remoteDesktopAttemptEndReason,
  remoteDesktopFailureKey,
  isRemoteDesktopPrivacyStartUnsupported,
  supportsRemoteDesktopPrivacyStart,
  isDesktopInput,
  isRemoteDesktopChannelRequest,
  parseRemoteDesktopChannelReply,
  remoteDesktopChannelTimeoutMs,
  type ClipboardSyncIntent,
  type RemoteDesktopCapabilities,
  type RemoteDesktopConnectionRoute,
  type RemoteDesktopLease,
  type RemoteDesktopDisplayMode,
  type RemoteDesktopVideoSettings,
  type RemoteDesktopRequest,
  type RemoteDesktopLeaseScreen,
  type DesktopInput,
} from '@cindy/device-link';
import { mountRemoteDesktopViewer } from '@cindy/maker-shared/remote-desktop-viewer';
import { readVideoReceiveQuality, type VideoReceiveQuality } from '@cindy/maker-shared/remote-desktop-quality';
import { extractIpcError } from '@/utils/ipcError';
import { createLogger } from '@/lib/logger';
import {
  DesktopHeartbeatHistory,
  DiagnosticRepeatLimiter,
  desktopDiagnosticCode,
  desktopDiagnosticId,
} from '../../../shared/remoteDesktopDiagnostics';
import type {
  RemoteDesktopViewerApi,
  RemoteViewerState,
} from '../../../shared/remoteDesktopViewer';
import {
  DEFAULT_VIEWER_PREFERENCES,
  isCrossPlatformKeyMapping,
  parseRememberedViewerResolution,
  type RememberedViewerResolution,
  type RemoteViewerChannelOutcome as ChannelOutcome,
  type RemoteViewerChannelRequest,
  type RemoteViewerPreferences,
  type RemoteViewerSafety,
  type RemoteViewerShortcutCaptureStatus,
  type RemoteViewerSystemKeyEvent,
  type RemoteViewerCredentialState,
} from '../../../shared/remoteDesktopViewer';
import { supportsWindowDisplay, windowDisplaySize, type Size } from './displayChoices';

const log = createLogger('remote-desktop:viewer');
const LATE_REPLY_WAIT_MS = 30_000;
type TimedOutRequestEnd = 'late-reply' | 'no-reply' | 'connection-ended';
type FailureSource =
  'connection-timeout' | 'connect' | 'heartbeat' | 'frame' | 'media' | 'input-overflow' | 'input' | 'request';

export interface ViewerSnapshot {
  target: RemoteViewerState['target'];
  status: string;
  error: string | null;
  privacyStartUnsupported?: boolean;
  controlling: boolean;
  controlPending: boolean;
  caps: RemoteDesktopCapabilities | null;
  displayId: string;
  siblingDisplays?: string[];
  ownedDisplays?: string[];
  hasSiblingWindows?: boolean;
  windowRole?: 'primary' | 'child';
  dropTarget?: boolean;
  audioOwner?: boolean;
  followWindow?: boolean;
  windowTarget?: string | null;
  transport: '' | 'video' | 'direct' | 'relay' | 'screenshots';
  latency: number | null;
  settings: RemoteDesktopVideoSettings;
  ready: boolean;
  scaleMode?: 'fit' | 'actual' | 'custom';
  preferences: RemoteViewerPreferences;
  safety: RemoteViewerSafety;
  receiveRate: number | null;
  videoQuality: VideoReceiveQuality | null;
  turnAvailable: boolean | null;
  closing: boolean;
  credential: RemoteViewerCredentialState | null;
  credentialBusy: boolean;
  credentialNotice: string | null;
  fittedDisplay: (Size & { fixed?: boolean }) | null;
  displayChangeFailed?: boolean;
  window?: { app: string; title?: string } | null;
  pasteFailure?: { code: string; attempt: number } | null;
  fileNotice?: { key: 'fileCopied' | 'filePasted' | 'fileDownloaded' | 'fileFailed' | 'fileTooLarge' | 'fileTargetFailed' | 'fileDropSaved' | 'fileSpace' | 'clipboardCopyFailed' } | null;
  shortcutCaptureStatus?: RemoteViewerShortcutCaptureStatus;
  screen?: RemoteDesktopLeaseScreen | null;
  screenSize?: Size | null;
  composition?: { active: boolean; text: string } | null;
}

function liveScreenShape(value: unknown): Size | null {
  const shape = value as { width?: unknown; height?: unknown } | null;
  return shape &&
    typeof shape === 'object' &&
    [shape.width, shape.height].every(
      (size) => Number.isInteger(size) && (size as number) >= 320 && (size as number) <= 16384,
    )
    ? { width: shape.width as number, height: shape.height as number }
    : null;
}

const sameAspect = (display: Size, width: number, height: number) =>
  width > 0 && height > 0 && Math.abs(display.width / display.height - width / height) < 0.003;

const HIDDEN_VIDEO_PAUSE_MS = 1500;
const CLIPBOARD_PASTE_WAIT_MS = 1000;
const CLIPBOARD_COPY_DELAY_MS = 200;

const ROUTE_CANDIDATE_TYPES = new Set(['host', 'srflx', 'prflx', 'relay']);
const ROUTE_NETWORK_TYPES = new Set(['ethernet', 'wifi', 'cellular', 'vpn', 'bluetooth', 'unknown']);
const ROUTE_PROTOCOLS = new Set(['udp', 'tcp', 'tls']);

function pickAllowed(value: unknown, allowed: Set<string>): string | null {
  return typeof value === 'string' && allowed.has(value) ? value : null;
}

function parseRouteDiagnostic(value: unknown): {
  localType: string | null;
  remoteType: string | null;
  localNetwork: string | null;
  protocol: string | null;
  relayProtocol: string | null;
} | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const route = {
    localType: pickAllowed(raw.localType, ROUTE_CANDIDATE_TYPES),
    remoteType: pickAllowed(raw.remoteType, ROUTE_CANDIDATE_TYPES),
    localNetwork: pickAllowed(raw.localNetwork, ROUTE_NETWORK_TYPES),
    protocol: pickAllowed(raw.protocol, ROUTE_PROTOCOLS),
    relayProtocol: pickAllowed(raw.relayProtocol, ROUTE_PROTOCOLS),
  };
  return Object.values(route).some((entry) => entry !== null) ? route : null;
}

function connectionBudget(caps: RemoteDesktopCapabilities | null): number {
  return (
    REMOTE_DESKTOP_CONNECTION_TIMEOUT_MS +
    (caps?.displays.some((display) => display.id === 'wayland-portal') ? 120_000 : 0) +
    (caps?.liveScreens && caps.displays.length === 0 ? 60_000 : 0)
  );
}

function viewerFailureCode(error: unknown): string {
  if (error instanceof Error && /^(DESKTOP_STOPPED|DESKTOP_PRIVACY_(TIMEOUT|UNAVAILABLE))$/.test(error.message))
    return error.message;
  return extractIpcError(error)?.message ?? 'DESKTOP_UNAVAILABLE';
}

const CLIPBOARD_FAILURE_KEYS: Record<string, string> = {
  DESKTOP_VIEW_ONLY: 'remoteDesktop.viewer.controlRequired',
  CLIPBOARD_UNSUPPORTED: 'remoteDesktop.viewer.clipboardUnsupported',
  CLIPBOARD_EMPTY: 'remoteDesktop.viewer.clipboardEmpty',
  CLIPBOARD_TOO_LONG: 'remoteDesktop.viewer.clipboardTooLong',
};

export function clipboardFailureKey(error: unknown, action: 'copy' | 'paste'): string {
  return (
    CLIPBOARD_FAILURE_KEYS[error instanceof Error ? error.message : ''] ??
    (action === 'copy'
      ? 'remoteDesktop.viewer.clipboardCopyFailed'
      : 'remoteDesktop.viewer.clipboardPasteFailed')
  );
}

export class DesktopViewerController {
  private state: ViewerSnapshot = {
    target: null,
    status: 'connecting',
    error: null,
    privacyStartUnsupported: false,
    controlling: false,
    controlPending: false,
    caps: null,
    displayId: '',
    siblingDisplays: [],
    ownedDisplays: undefined,
    hasSiblingWindows: false,
    audioOwner: true,
    transport: '',
    latency: null,
    settings: { fps: 30, quality: 'auto', audio: true },
    ready: false,
    preferences: { ...DEFAULT_VIEWER_PREFERENCES },
    safety: { privacyActive: false, notice: null, clipboardProgress: null },
    receiveRate: null,
    videoQuality: null,
    turnAvailable: null,
    closing: false,
    credential: null,
    credentialBusy: false,
    credentialNotice: null,
    fittedDisplay: null,
    shortcutCaptureStatus: 'idle',
  };
  private scope: RemoteViewerState = { target: null, active: false, generation: -1 };
  private disposed = false;
  private opening = false;
  private windowsDesktop = false;
  private privacyRequired = false;
  private privacyConfirmed = false;
  private protectedDesktop = false;
  private epoch = 0;
  private resuming = false;
  private hasPresentedFrame = false;
  private recoveryRelease: { presented: string | null } | null = null;
  private pendingDisplayId: string | null = null;
  private lastActivateSeq = 0;
  private pendingActivateDisplay: { displayId: string; seq: number } | null = null;
  private retryAt = 0;
  private retryDelay = 1000;
  private connectionTimer: ReturnType<typeof setTimeout> | null = null;
  private frameBusy: string | null = null;
  private heartbeatBusy: RemoteDesktopLease | null = null;
  private heartbeatTimeoutSince: number | null = null;
  private heartbeatRecoveryPending = false;
  private windowHintTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeats = new DesktopHeartbeatHistory();
  private lastRequestFailure: {
    at: number;
    operation: RemoteDesktopRequest['op'];
    code: string;
  } | null = null;
  private streaming = false;
  private videoRoute = new RemoteDesktopAutoVideoRoute();
  private lastLoggedRoute: string | null = null;
  private clipboardQueue: Promise<void> = Promise.resolve();
  private clipboardQueued = 0;
  private clipboardRevision = 0;
  private pasteSync: Promise<void> | null = null;
  private pasteGateActive = false;
  private copyAfterPaste = false;
  private pasteWait = 0;
  private pasteAttempt = 0;
  private copyTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSettings = false;
  private preferenceRevision = 0;
  private offers = new Map<RemoteDesktopLease, number>();
  private mediaChanging = false;
  private settingsTimer: ReturnType<typeof setTimeout> | null = null;
  private statsAt = 0;
  private frameAt = 0;
  private floating = false;
  private hidden = false;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private hiddenBusy = false;
  private videoStream = 0;
  private videoHidden = false;
  private unlockAttempted = false;
  private credentialSettings: Promise<void> | null = null;
  private unlockAttempt: Promise<void> | null = null;
  private channelRequests = new Map<
    string,
    { op: RemoteDesktopRequest['op']; settle(outcome: ChannelOutcome): void }
  >();
  private timedOutRequests = new Map<string, (reason: TimedOutRequestEnd) => void>();
  private readonly timeoutRecords = new DiagnosticRepeatLimiter();
  private hostMode: { lease: string; modeId?: string } | null = null;
  private lastWindowRequest: Size | null = null;
  private windowResizeTimer: ReturnType<typeof setTimeout> | null = null;
  private rememberedLease: string | null = null;
  private displaySwitching = false;
  private queuedDisplaySwitch: string | null = null;
  private credentialRetry: {
    action: 'settings' | 'enable' | 'disable' | 'unlock' | 'biometric';
    enabled?: boolean;
  } | null = null;
  private session: RemoteDesktopViewerSession;
  private media: RemoteDesktopViewerMedia;
  private runtime: ReturnType<typeof mountRemoteDesktopViewer>;
  private timers: ReturnType<typeof setInterval>[];
  private unsubscribers: (() => void)[];
  constructor(
    private readonly api: RemoteDesktopViewerApi,
    private readonly root: HTMLElement,
    private readonly changed: (state: ViewerSnapshot) => void,
  ) {
    this.session = new RemoteDesktopViewerSession(this.request);
    this.media = new RemoteDesktopViewerMedia({
      request: this.request,
      send: (message) => this.runtime.receive(message),
      loadIce: (attempt) => api.ice(this.scope.generation, attempt),
      beginDirect: (attempt) => api.ice(this.scope.generation, attempt, true),
      current: () =>
        this.session.lease && this.state.caps
          ? {
              lease: this.session.lease,
              caps: this.state.caps,
              settings: {
                ...this.state.settings,
                audio: this.effectiveAudio(),
              },
              route: this.state.preferences.connectionRoute === 'auto'
                ? this.videoRoute.current ?? 'auto'
                : this.state.preferences.connectionRoute,
            }
          : null,
      onOfferRefused: (refusal) => log.info('remote-desktop offer refused', refusal),
      onIceAvailability: (turnAvailable) => this.publish({ turnAvailable }),
      onAttempt: () => {
        this.videoRoute.rebuild();
        this.clearVideoQuality();
      },
      prepareRoute: (isCurrent) => this.prepareVideoRoute(isCurrent),
      onOfferStart: (lease) => {
        this.offers.set(lease, (this.offers.get(lease) ?? 0) + 1);
        this.videoStream++;
        this.videoHidden = false;
      },
      onOfferSettled: (lease) => {
        const remaining = (this.offers.get(lease) ?? 1) - 1;
        if (remaining > 0) this.offers.set(lease, remaining);
        else this.offers.delete(lease);
        if (this.session.lease === lease) this.applySettings();
      },
    });
    const platform = globalThis.window?.electronAPI?.platform;
    this.runtime = mountRemoteDesktopViewer(root, (message) => this.message(message), {
      desktop: true,
      lowLatencyVideo: platform === 'darwin' ? 'after-idle' : platform === 'win32',
      net: REMOTE_DESKTOP_NETWORK,
      iceServers: REMOTE_DESKTOP_ICE_SERVERS,
      keyCodes: DESKTOP_KEY_CODES,
    });
    this.unsubscribers = [
      api.onActive((scope) => this.updateScope(scope)),
      ...(api.onChannelRequest
        ? [api.onChannelRequest((message) => void this.forwardChannelRequest(message))]
        : []),
      ...(api.onSystemKey
        ? [api.onSystemKey((event) => this.handleSystemKey(event))]
        : []),
    ];
    void api
      .state()
      .then((scope) => this.updateScope(scope))
      .catch(() => {});
    this.timers = [
      setInterval(() => void this.heartbeat(), 3000),
      setInterval(() => void this.frame(), 350),
      setInterval(() => {
        void this.refreshSafety();
        if (this.statsAt && Date.now() - this.statsAt > 5000)
          this.publish({ receiveRate: null, latency: null, videoQuality: null });
      }, 1000),
    ];
  }
  private publish(patch: Partial<ViewerSnapshot>): void {
    if (patch.safety && (patch.safety.fileProgress !== undefined) !== (this.state.safety.fileProgress !== undefined))
      this.runtime.receive({ type: 'fileProgress', active: patch.safety.fileProgress !== undefined });
    const previousBudget = connectionBudget(this.state.caps);
    this.state = {
      ...this.state,
      ...patch,
      ...('error' in patch && !('privacyStartUnsupported' in patch)
        ? { privacyStartUnsupported: false }
        : {}),
    };
    const budget = connectionBudget(this.state.caps);
    if (budget !== previousBudget && this.connectionTimer !== null) {
      clearTimeout(this.connectionTimer);
      this.connectionTimer = null;
    }
    const waiting =
      this.scope.active &&
      !this.disposed &&
      !this.state.error &&
      !this.state.closing &&
      (!this.state.ready || this.state.status === 'reconnecting');
    if (!waiting) {
      if (this.connectionTimer !== null) clearTimeout(this.connectionTimer);
      this.connectionTimer = null;
    } else if (this.connectionTimer === null) {
      this.connectionTimer = setTimeout(() => {
        const code = this.state.status === 'privacyStarting'
          ? 'DESKTOP_PRIVACY_TIMEOUT'
          : 'DESKTOP_CONNECTION_TIMEOUT';
        this.fail(new Error(code), 'connection-timeout');
      }, budget);
    }
    if (!this.disposed) this.changed(this.state);
  }
  private async forwardChannelRequest(message: RemoteViewerChannelRequest): Promise<void> {
    const { generation, id, request } = message ?? {};
    if (!this.api.channelReply || typeof id !== 'string' || id.length > 64) return;
    const lease = this.session.lease;
    const startedAt = performance.now();
    const outcome: ChannelOutcome =
      generation === this.scope.generation &&
      !this.disposed &&
      lease &&
      this.streaming &&
      this.state.caps?.channelRequests === true &&
      (request.op !== 'heartbeat' || this.state.caps.signalingContinuity === true) &&
      (request.op !== 'switchDisplay' || this.state.caps.multiDisplay === true) &&
      isRemoteDesktopChannelRequest(request) &&
      'lease' in request &&
      request.lease === lease.lease
        ? await this.sendOverChannel(id, request)
        : { kind: 'relay' };
    const elapsedMs = performance.now() - startedAt;
    const recorded = this.timedOutRequests.has(id);
    const awaited = await this.api.channelReply(generation, id, outcome).catch(() => {
    });
    if (
      awaited === false &&
      !recorded &&
      outcome.kind !== 'relay' &&
      elapsedMs * 2 >= remoteDesktopChannelTimeoutMs(request)
    )
      this.recordTimedOutRequest(
        request.op,
        outcome.kind === 'error' && outcome.code === 'INVOKE_TIMEOUT'
          ? 'connection-ended'
          : 'late-reply',
        elapsedMs,
      );
  }
  private sendOverChannel(id: string, request: RemoteDesktopRequest): Promise<ChannelOutcome> {
    if (this.channelRequests.has(id)) return Promise.resolve({ kind: 'relay' });
    const startedAt = performance.now();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.trackTimedOutRequest(id, request.op, startedAt);
        settle({ kind: 'error', code: 'INVOKE_TIMEOUT' });
      }, remoteDesktopChannelTimeoutMs(request));
      const settle = (outcome: ChannelOutcome) => {
        if (this.channelRequests.get(id)?.settle !== settle) return;
        this.channelRequests.delete(id);
        clearTimeout(timer);
        resolve(outcome);
      };
      this.channelRequests.set(id, { op: request.op, settle });
      this.runtime.receive({ type: 'channelRequest', id, request });
    });
  }
  private trackTimedOutRequest(
    id: string,
    op: RemoteDesktopRequest['op'],
    startedAt: number,
  ): void {
    const end = (reason: TimedOutRequestEnd) => {
      if (!this.timedOutRequests.delete(id)) return;
      clearTimeout(timer);
      this.recordTimedOutRequest(op, reason, performance.now() - startedAt, observed);
    };
    const observed = this.observedLink();
    const timer = setTimeout(() => end('no-reply'), LATE_REPLY_WAIT_MS);
    this.timedOutRequests.set(id, end);
  }
  private observedLink() {
    const { latency, receiveRate } = this.state;
    return {
      latencyMs: latency === null ? null : Math.round(latency),
      receivingVideo: receiveRate === null ? null : receiveRate > 0,
    };
  }
  private recordTimedOutRequest(
    op: RemoteDesktopRequest['op'],
    reason: TimedOutRequestEnd,
    elapsedMs: number,
    observed = this.observedLink(),
  ): void {
    const record = this.timeoutRecords.admit(`${op}:${reason}`, performance.now());
    if (!record) return;
    log.info('remote-desktop request timed out', {
      operation: op,
      path: 'channel',
      reason,
      ...record,
      elapsedMs: Math.round(elapsedMs),
      ...observed,
    });
  }
  private abandonChannelRequests(): void {
    for (const end of [...this.timedOutRequests.values()]) end('connection-ended');
    for (const pending of [...this.channelRequests.values()])
      pending.settle({ kind: 'error', code: 'INVOKE_TIMEOUT' });
  }
  private handleStop(code: string, epoch: number): void {
    if (
      (code === 'DESKTOP_STOPPED' || code === 'DESKTOP_PRIVACY_UNAVAILABLE' || code === 'DESKTOP_PRIVACY_TIMEOUT') &&
      epoch === this.epoch && this.session.lease
    )
      this.fail(new Error(code), 'request');
  }
  private request = async <T>(
    request: RemoteDesktopRequest,
    beforeSend?: () => void,
  ): Promise<T> => {
    beforeSend?.();
    const scope = this.scope;
    const epoch = this.epoch;
    if (!scope.active || this.disposed) throw new Error('DESKTOP_STOPPED');
    try {
      return (await this.api.request(
        scope.generation,
        request,
        request.op === 'offer' || request.op === 'ice' ? this.media.attemptId : undefined,
      )) as T;
    } catch (error) {
      const message = viewerFailureCode(error);
      if (epoch === this.epoch) {
        this.lastRequestFailure = {
          at: Date.now(),
          operation: request.op,
          code: desktopDiagnosticCode(message),
        };
        if (request.op !== 'stop' && 'lease' in request && this.session.lease?.lease === request.lease)
          this.handleStop(message, epoch);
      }
      throw new Error(message);
    }
  };
  private effectiveAudio(): boolean {
    return (
      this.state.settings.audio &&
      this.state.caps?.systemAudio === true &&
      this.state.audioOwner !== false
    );
  }
  private updateScope(scope: RemoteViewerState): void {
    if (this.disposed || scope.generation < this.scope.generation) return;
    if (scope.generation === this.scope.generation && scope.active === this.scope.active) {
      const patch: Partial<ViewerSnapshot> = {};
      const target = this.state.target;
      if (target && scope.target && target.name !== scope.target.name) {
        patch.target = { ...target, name: scope.target.name };
      }
      const nextSiblings = scope.siblingDisplays ?? [];
      const currentSiblings = this.state.siblingDisplays ?? [];
      if (
        nextSiblings.length !== currentSiblings.length ||
        nextSiblings.some((id, index) => id !== currentSiblings[index])
      ) {
        patch.siblingDisplays = nextSiblings;
      }
      const nextOwned = scope.ownedDisplays;
      const currentOwned = this.state.ownedDisplays;
      if (
        (nextOwned?.length ?? -1) !== (currentOwned?.length ?? -1) ||
        (nextOwned && currentOwned && nextOwned.some((id, index) => id !== currentOwned[index]))
      ) {
        patch.ownedDisplays = nextOwned;
      }
      const nextHasSiblings = Boolean(scope.hasSiblingWindows || nextSiblings.length > 0);
      if (nextHasSiblings !== Boolean(this.state.hasSiblingWindows)) {
        patch.hasSiblingWindows = nextHasSiblings;
      }
      const nextRole = scope.windowRole ?? 'primary';
      if (nextRole !== (this.state.windowRole ?? 'primary')) {
        patch.windowRole = nextRole;
      }
      const nextDropTarget = Boolean(scope.dropTarget);
      if (nextDropTarget !== Boolean(this.state.dropTarget)) {
        patch.dropTarget = nextDropTarget;
      }
      const nextAudioOwner = scope.audioOwner ?? true;
      const audioOwnerChanged = nextAudioOwner !== this.state.audioOwner;
      if (audioOwnerChanged) patch.audioOwner = nextAudioOwner;
      const prevPrefs = this.state.preferences;
      const nextPrefs = scope.preferences;
      const prefsChanged = Boolean(
        nextPrefs &&
          (nextPrefs.audio !== prevPrefs.audio ||
            nextPrefs.privacyScreen !== prevPrefs.privacyScreen ||
            nextPrefs.hostMute !== prevPrefs.hostMute ||
            nextPrefs.clipboardSync !== prevPrefs.clipboardSync ||
            nextPrefs.lockOnExit !== prevPrefs.lockOnExit ||
            nextPrefs.idleTimeoutMinutes !== prevPrefs.idleTimeoutMinutes ||
            nextPrefs.connectionRoute !== prevPrefs.connectionRoute ||
            nextPrefs.localIme !== prevPrefs.localIme ||
            nextPrefs.smartKeyMapping !== prevPrefs.smartKeyMapping ||
            nextPrefs.captureSystemShortcuts !== prevPrefs.captureSystemShortcuts),
      );
      const prefAudioChanged = Boolean(nextPrefs && nextPrefs.audio !== this.state.settings.audio);
      const prefRouteChanged = Boolean(
        nextPrefs && nextPrefs.connectionRoute !== prevPrefs.connectionRoute,
      );
      const prefClipboardChanged = Boolean(
        nextPrefs && nextPrefs.clipboardSync !== prevPrefs.clipboardSync,
      );
      const prefLocalImeChanged = Boolean(
        nextPrefs && nextPrefs.localIme !== prevPrefs.localIme,
      );
      const prefKeyMappingChanged = Boolean(
        nextPrefs && nextPrefs.smartKeyMapping !== prevPrefs.smartKeyMapping,
      );
      const prefShortcutCaptureChanged = Boolean(
        nextPrefs && nextPrefs.captureSystemShortcuts !== prevPrefs.captureSystemShortcuts,
      );
      const prefSafetyChanged = Boolean(
        nextPrefs &&
          (nextPrefs.privacyScreen !== prevPrefs.privacyScreen ||
            nextPrefs.hostMute !== prevPrefs.hostMute),
      );
      if (prefsChanged && nextPrefs) {
        this.preferenceRevision++;
        patch.preferences = { ...nextPrefs };
        if (prefLocalImeChanged && !nextPrefs.localIme) {
          patch.composition = null;
        }
        if (prefAudioChanged) {
          patch.settings = { ...this.state.settings, audio: nextPrefs.audio };
        }
        if (prefRouteChanged && nextPrefs.connectionRoute === 'direct') {
          patch.turnAvailable = null;
        }
        if (
          prefShortcutCaptureChanged &&
          nextPrefs.captureSystemShortcuts === false &&
          this.state.shortcutCaptureStatus !== 'idle'
        ) {
          patch.shortcutCaptureStatus = 'idle';
        }
      }
      if (Object.keys(patch).length > 0) this.publish(patch);
      if (nextHasSiblings && this.state.windowTarget) this.showWindowHint(null);
      if (prefClipboardChanged && nextPrefs) {
        this.runtime.receive({ type: 'fileClipboard', enabled: nextPrefs.clipboardSync });
      }
      if (prefKeyMappingChanged && nextPrefs) {
        this.runtime.receive({
          type: 'keyMapping',
          swapCmdCtrl: this.effectiveSwapCmdCtrl(this.state.caps, nextPrefs),
        });
      }
      if (prefLocalImeChanged && nextPrefs) {
        this.runtime.receive({ type: 'inputMode', localIme: nextPrefs.localIme === true });
      }
      if (prefRouteChanged) {
        this.media.resetPlan();
        this.videoRoute.rebuild();
      }
      if (
        (audioOwnerChanged && this.state.settings.audio && this.state.caps?.systemAudio === true) ||
        (prefAudioChanged && this.state.caps?.systemAudio === true) ||
        prefRouteChanged
      ) {
        this.pendingSettings = true;
        this.applySettings();
      }
      if (prefSafetyChanged) {
        void this.refreshSafety();
      }
      if (
        scope.activateDisplaySeq &&
        scope.activateDisplaySeq > Math.max(this.lastActivateSeq, this.pendingActivateDisplay?.seq ?? 0) &&
        scope.activateDisplayId
      ) {
        this.pendingActivateDisplay = {
          displayId: scope.activateDisplayId,
          seq: scope.activateDisplaySeq,
        };
        this.flushPendingDisplayIntent();
      }
      return;
    }
    this.cancel();
    if (this.connectionTimer !== null) clearTimeout(this.connectionTimer);
    this.connectionTimer = null;
    if (this.scope.target?.deviceId !== scope.target?.deviceId) {
      this.windowsDesktop = false;
      this.privacyRequired = false;
      this.privacyConfirmed = false;
    } else if (
      this.scope.target?.handoff !== scope.target?.handoff ||
      this.scope.target?.screen?.id !== scope.target?.screen?.id ||
      (scope.active && scope.resume !== true)
    ) {
      this.privacyConfirmed = false;
    }
    this.floating = false;
    this.scope = scope;
    this.heartbeatRecoveryPending = false;
    this.videoRoute.restart();
    this.resuming = scope.resume === true;
    this.hasPresentedFrame = false;
    this.pendingDisplayId = null;
    this.pendingActivateDisplay = null;
    this.lastActivateSeq = scope.activateDisplaySeq ?? 0;
    this.retryDelay = 1000;
    this.publish({
      target: scope.target,
      followWindow: true,
      displayId: scope.target?.displayId ?? '',
      siblingDisplays: scope.siblingDisplays ?? [],
      ownedDisplays: scope.ownedDisplays,
      hasSiblingWindows: Boolean(scope.hasSiblingWindows || scope.siblingDisplays?.length),
      windowRole: scope.windowRole ?? 'primary',
      dropTarget: Boolean(scope.dropTarget),
      audioOwner: scope.audioOwner ?? true,
      error: null,
      status: 'connecting',
      caps: null,
      ready: false,
      closing: false,
      credential: null,
      credentialBusy: false,
      credentialNotice: null,
      preferences: scope.preferences
        ? { ...scope.preferences }
        : { ...DEFAULT_VIEWER_PREFERENCES },
      ...(scope.preferences
        ? { settings: { ...this.state.settings, audio: scope.preferences.audio } }
        : {}),
      turnAvailable: null,
      window: null,
      screen: null,
      screenSize: null,
      shortcutCaptureStatus: 'idle',
    });
    this.unlockAttempted = false;
    this.credentialRetry = null;
    this.credentialSettings = null;
    if (scope.active) void this.connect();
  }
  private cancel(preserveFrame = false, preserveLease = false): Promise<void> {
    this.epoch++;
    if (this.protectedDesktop) preserveFrame = false;
    this.protectedDesktop = false;
    this.recoveryRelease = null;
    this.showWindowHint(null);
    this.cancelWindowResize();
    this.lastWindowRequest = null;
    this.rememberedLease = null;
    this.displaySwitching = false;
    this.queuedDisplaySwitch = null;
    this.unlockAttempt = null;
    this.heartbeats = new DesktopHeartbeatHistory();
    this.heartbeatTimeoutSince = null;
    this.lastRequestFailure = null;
    if (this.settingsTimer) clearTimeout(this.settingsTimer);
    this.settingsTimer = null;
    this.pasteSync = null;
    this.pasteGateActive = false;
    this.copyAfterPaste = false;
    if (this.copyTimer) clearTimeout(this.copyTimer);
    this.copyTimer = null;
    this.pendingSettings = false;
    this.mediaChanging = false;
    this.offers.clear();
    this.statsAt = 0;
    this.frameAt = 0;
    this.videoStream++;
    this.videoHidden = false;
    this.clipboardQueue = Promise.resolve();
    this.clipboardQueued = 0;
    this.opening = false;
    this.streaming = false;
    this.lastLoggedRoute = null;
    this.abandonChannelRequests();
    this.media.reset();
    this.videoRoute.rebuild();
    this.runtime?.receive({ type: 'releaseInput' });
    const released = this.session.stop(false, preserveLease).then(
      () => undefined,
      () => undefined,
    );
    this.runtime?.receive({ type: 'stop', preserveFrame });
    this.publish({
      controlling: false,
      controlPending: false,
      ready: false,
      transport: '',
      latency: null,
      receiveRate: null,
      videoQuality: null,
      safety: { privacyActive: false, notice: null, clipboardProgress: null },
      ...(!preserveFrame ? { window: null, screen: null, screenSize: null, pasteFailure: null } : {}),
      fittedDisplay: null,
      displayChangeFailed: false,
      composition: null,
    });
    return released;
  }
  private async connect({ takeover = false, skipResolution = false } = {}): Promise<void> {
    if (this.opening || !this.scope.active || this.state.closing || this.disposed) return;
    this.opening = true;
    if (!this.resuming) this.heartbeatRecoveryPending = false;
    const epoch = this.epoch;
    const status = this.resuming || this.pendingDisplayId || this.state.status === 'reconnecting'
      ? 'reconnecting'
      : 'connecting';
    this.publish({
      error: null,
      status,
      ready: false,
    });
    try {
      const preferences = await this.api.preferences?.(this.scope.generation).catch(() => undefined);
      if (this.epoch !== epoch || this.disposed) return;
      if (preferences)
        this.publish({ preferences, settings: { ...this.state.settings, audio: preferences.audio } });
      const resume = this.resuming;
      const requestedDisplayId = this.state.displayId || this.scope.target?.displayId || undefined;
      const requireDisplay = Boolean(this.pendingDisplayId || this.scope.target?.displayId);
      const { caps, lease } = await this.session.connect({
        displayId: requestedDisplayId,
        requireDisplay,
        multiDisplay: !this.scope.target?.handoff && !this.scope.target?.screen,
        resume,
        takeover,
        ...(this.scope.target?.handoff ? { handoff: this.scope.target.handoff } : {}),
        ...(this.scope.target?.screen
          ? {
              screen: {
                plugin: this.scope.target.screen.plugin,
                ...(this.scope.target.screen.pluginIdentity === undefined ? {} : {pluginIdentity:this.scope.target.screen.pluginIdentity}),
                id: this.scope.target.screen.id,
              },
            }
          : {}),
        control: true,
        isCurrent: () => this.epoch === epoch && !this.disposed && this.scope.active,
        requirePrivacy: (caps) => {
          if (!this.windowsDesktop || this.scope.target?.screen || this.scope.target?.handoff)
            return false;
          if (typeof preferences?.privacyScreen !== 'boolean')
            throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
          if (preferences.privacyScreen) this.privacyRequired = true;
          if (this.privacyRequired && (!preferences.privacyScreen || caps.platform !== 'win32'))
            throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
          return this.privacyRequired;
        },
        onPrivacyStart: () => {
          this.protectedDesktop = true;
          this.publish({ status: 'privacyStarting' });
        },
        onCapabilities: (caps) => {
          if (caps.platform === 'win32') this.windowsDesktop = true;
          this.publish({ caps });
          if (this.pendingDisplayId && !caps.displays.some((d) => d.id === this.pendingDisplayId))
            throw new Error('DESKTOP_DISPLAY_MISSING');
          if (caps.platform === 'darwin' && !this.scope.target?.screen && !this.scope.target?.handoff && !this.credentialSettings)
            this.credentialSettings = this.credential('settings');
        },
        onStart: () => {
          this.resuming = true;
        },
      });
      if (epoch !== this.epoch) return;
      if (this.pendingDisplayId && lease.display.id !== this.pendingDisplayId)
        throw new Error('DESKTOP_DISPLAY_MISSING');
      if (this.protectedDesktop && lease.privacyActive === true) this.privacyConfirmed = true;
      else if (!this.protectedDesktop) this.privacyConfirmed = false;
      if (skipResolution) this.rememberedLease = lease.lease;
      this.publish({
        caps,
        displayId: lease.display.id,
        status,
        ...(this.protectedDesktop && { safety: { ...this.state.safety, privacyActive: true } }),
        window: lease.window ?? null,
        screen: lease.screen ?? null,
        screenSize: lease.screen
          ? { width: lease.display.width, height: lease.display.height }
          : null,
      });
      this.runtime.receive({
        type: 'init',
        epoch: lease.lease,
        ...(this.protectedDesktop && lease.privacyActive === true && { privacyActive: true }),
        width: lease.display.width,
        height: lease.display.height,
        fillHeight: false,
        trickleIce: caps.trickleIce === true,
        audio: this.effectiveAudio(),
        macKeyboard: typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin',
        swapCmdCtrl: this.effectiveSwapCmdCtrl(caps, this.state.preferences),
        extendedKeys: caps.extendedKeys === true,
        localIme: this.state.preferences.localIme === true,
        clipboardModifier: caps.platform === 'darwin' ? 'meta' : 'control',
        pasteOnHost: !!this.scope.target?.handoff,
        ctrlPasteOnHost: this.ctrlPasteOnHost,
        ctrlPasteAsInput: this.ctrlPasteAsInput,
        fallbackDisplayCount: caps.multiDisplay ? caps.displays.length : 1,
        fileClipboard: this.state.preferences.clipboardSync,
        desktopFiles: caps.desktopFiles === true && !!this.api.files && !lease.screen &&
          !lease.window && !this.scope.target?.handoff && typeof window !== 'undefined' &&
          window.electronAPI?.platform !== 'linux',
      });
      this.runtime.receive({ type: 'mode', mode: 'pointer' });
      this.runtime.receive(
        lease.screen
          ? {
              type: 'deviceTouch',
              enabled: true,
              maxTouches: lease.screen.maxTouches,
              keyboard: lease.screen.keyboard,
            }
          : { type: 'deviceTouch', enabled: false },
      );
      if (lease.screen) void this.followScreenShape(lease);
      if (!caps.canControl) throw new Error('DESKTOP_INPUT_UNSUPPORTED');
      if (lease.controlling) {
        this.publish({ error: null });
        this.syncControl();
        this.applySettings();
      } else await this.acquireControl();
    } catch (error) {
      if (epoch === this.epoch) this.fail(error, 'connect');
    } finally {
      if (epoch === this.epoch) this.opening = false;
    }
  }
  private fail(error: unknown, source: FailureSource): void {
    const code = error instanceof Error ? error.message : '';
    const lease = this.session.lease?.lease;
    const diagnostic = {
      at: Date.now(),
      source,
      code: desktopDiagnosticCode(code),
      generation: this.scope.generation,
      active: this.scope.active,
      ready: this.state.ready,
      streaming: this.streaming,
      hidden: this.hidden,
      transport: this.state.transport,
      latencyMs: this.state.latency,
      controlling: this.session.lease?.controlling ?? false,
      heartbeatPending: !!lease && this.heartbeatBusy === this.session.lease,
      heartbeats: this.heartbeats.snapshot(),
      lastRequestFailure: this.lastRequestFailure,
    };
    void (lease ? desktopDiagnosticId(lease) : Promise.resolve(null))
      .catch(() => null)
      .then((session) => log.debug('viewer failure', { ...diagnostic, session }))
      .catch(() => {});
    const blocked =
      remoteDesktopFailureKey(code) ??
      (this.state.status === 'privacyStarting'
        ? /TIMEOUT/.test(code) ? 'privacyStartTimeout' : 'privacyStartFailed'
        : null) ??
      ((this.pendingDisplayId || this.scope.target?.displayId) && code === 'DESKTOP_DISPLAY_MISSING'
        ? 'disconnected'
        : null) ??
      (/DESKTOP_(VIEW_ONLY|INPUT_(BUSY|UNAVAILABLE|TIMEOUT))/.test(code)
        ? 'controlUnavailable'
        : null);
    const privacyStartUnsupported =
      blocked === 'privacyStartFailed' &&
      isRemoteDesktopPrivacyStartUnsupported(error) &&
      !this.privacyConfirmed;
    const stopped = code === 'DESKTOP_STOPPED' || this.hasPresentedFrame;
    const reconnecting = blocked === null;
    this.cancel(
      reconnecting,
      reconnecting &&
        !this.protectedDesktop &&
        this.state.caps?.idleLock === true &&
        this.state.caps.automaticReconnect === true &&
        this.state.preferences.idleTimeoutMinutes > 0,
    );
    if (!reconnecting) {
      this.publish({
        status: stopped ? 'stopped' : 'disconnected',
        error: blocked,
        privacyStartUnsupported,
      });
      return;
    }
    this.publish({ status: 'reconnecting', error: null });
    this.retryAt = Date.now() + this.retryDelay;
    this.retryDelay = Math.min(15000, this.retryDelay * 2);
  }
  private async probeLink(): Promise<boolean> {
    if (!this.api.linkDirect) return false;
    try {
      return (await this.api.linkDirect(this.scope.generation)) === true;
    } catch {
      return false;
    }
  }
  private prepareVideoRoute(isCurrent: () => boolean): Promise<void> | undefined {
    if (
      !this.api.linkDirect ||
      !this.videoRoute.needsLink(this.state.preferences.connectionRoute, this.state.caps)
    )
      return;
    return this.probeLink().then((linkDirect) => {
      if (!isCurrent()) return;
      this.videoRoute.route(this.state.preferences.connectionRoute, () => linkDirect, this.state.caps);
    });
  }
  retry(): void {
    if (!this.scope.active || this.state.closing || this.disposed) return;
    const takeover = this.state.error === 'connectionBusy';
    this.videoRoute.restart();
    this.cancel();
    this.pendingDisplayId = null;
    this.retryAt = 0;
    this.retryDelay = 1000;
    this.unlockAttempted = false;
    this.resuming = false;
    void this.connect({ takeover });
  }
  private async acquireControl(): Promise<void> {
    if (this.state.closing || this.state.controlPending || !this.session.lease) return;
    this.runtime.receive({ type: 'releaseInput' });
    const lease = this.session.lease;
    this.publish({ controlPending: true });
    this.syncControl();
    try {
      const result = await this.session.control(true);
      if (lease !== this.session.lease) return;
      if (!result.controlling) throw new Error('DESKTOP_VIEW_ONLY');
      this.publish({ error: null });
    } finally {
      if (lease === this.session.lease) {
        this.publish({ controlPending: false });
        this.syncControl();
        this.applySettings();
        this.flushPendingDisplayIntent();
      }
    }
  }
  private syncControl(releaseOnDisable = false): void {
    const controlling =
      this.state.ready && !this.state.controlPending && this.session.lease?.controlling === true;
    if (controlling === this.state.controlling) return;
    this.clipboardRevision++;
    if (!controlling) {
      this.cancelWindowResize();
      this.pasteSync = null;
      this.pasteGateActive = false;
      this.copyAfterPaste = false;
      if (this.copyTimer) clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
    this.publish({ controlling, ...(controlling ? {} : { composition: null }) });
    this.runtime.receive({
      type: 'control',
      enabled: controlling && !this.floating,
      ...(!controlling && releaseOnDisable ? { release: true } : {}),
    });
    if (controlling) {
      if (this.state.fittedDisplay) this.scheduleWindowResize();
      else void this.applyRememberedResolution();
    }
  }
  deviceInput(events: DesktopInput[]): boolean {
    if (!this.state.controlling || !this.session.lease?.screen) return false;
    this.runtime.receive({ type: 'events', events });
    return true;
  }
  videoTrack(): MediaStreamTrack | null {
    const stream = this.root.querySelector('video')?.srcObject;
    return stream instanceof MediaStream ? (stream.getVideoTracks()[0] ?? null) : null;
  }
  private async followScreenShape(lease: import('@cindy/device-link').RemoteDesktopLease) {
    let known: Size | null = null;
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    while (this.session.lease === lease && !this.disposed) {
      if (!this.state.ready || this.hiddenSettled()) {
        await wait(1000);
        continue;
      }
      try {
        const result = await this.request<{ shape?: unknown }>({
          op: 'screenShape',
          lease: lease.lease,
          ...(known ? { known } : {}),
        });
        const shape = liveScreenShape(result?.shape);
        if (this.session.lease !== lease || this.disposed) return;
        if (shape && (shape.width !== known?.width || shape.height !== known?.height)) {
          known = shape;
          this.applyScreenShape(lease, shape);
        } else await wait(1000);
      } catch (error) {
        const code = error instanceof Error ? error.message : '';
        if (/INVALID_REQUEST|DESKTOP_SCREEN_ONLY|DESKTOP_STOPPED|DESKTOP_LEASE_EXPIRED/.test(code))
          return;
        await wait(2000);
      }
    }
  }
  private applyScreenShape(
    lease: import('@cindy/device-link').RemoteDesktopLease,
    shape: Size,
  ): void {
    if (shape.width === lease.display.width && shape.height === lease.display.height) return;
    lease.display = { ...lease.display, ...shape };
    this.runtime.receive({ type: 'displayGeometry', ...shape, restore: true });
    this.publish({ screenSize: shape, videoQuality: null });
  }
  get generation(): number {
    return this.scope.generation;
  }
  private canSwitchDisplayInPlace(): boolean {
    return Boolean(
      this.state.controlling &&
      !this.protectedDesktop &&
      !this.session.lease?.privacyActive &&
      (this.state.caps?.windowDisplay || this.state.caps?.multiDisplay),
    );
  }
  selectDisplay(displayId: string, forceLocal = false): void {
    if (!forceLocal && this.pendingActivateDisplay) {
      this.lastActivateSeq = Math.max(this.lastActivateSeq, this.pendingActivateDisplay.seq);
      this.pendingActivateDisplay = null;
    }
    if (
      this.state.controlPending ||
      this.media.waitingForDisplay ||
      !this.state.caps?.displays.some((d) => d.id === displayId) ||
      displayId === this.state.displayId
    )
      return;
    if (!forceLocal && this.state.siblingDisplays?.includes(displayId)) {
      void this.openDisplay(displayId).catch(() => {});
      return;
    }
    if (this.state.caps.windowDisplay) this.setFollowWindow(false);
    if (this.canSwitchDisplayInPlace()) {
      if (this.displaySwitching) {
        this.queuedDisplaySwitch = displayId;
        this.publish({ displayId, displayChangeFailed: false });
        return;
      }
      void this.switchDisplay(displayId);
      return;
    }
    this.reconnectDisplay(displayId);
  }
  async openDisplay(
    displayId: string,
    position?: { screenX: number; screenY: number },
  ): Promise<void> {
    if (
      !this.api.openDisplay ||
      !this.scope.active ||
      this.state.closing ||
      !this.state.caps?.multiDisplay ||
      !this.state.caps.displays.some((d) => d.id === displayId)
    )
      return;
    this.releaseInput();
    await this.api.openDisplay(this.scope.generation, displayId, position);
  }
  async detachDisplay(
    displayId: string,
    fallbackDisplayId?: string,
    position?: { screenX: number; screenY: number },
  ): Promise<void> {
    if (
      !this.api.openDisplay ||
      !this.scope.active ||
      this.state.closing ||
      !this.state.caps?.multiDisplay ||
      !this.state.caps.displays.some((d) => d.id === displayId)
    )
      return;
    const generation = this.scope.generation;
    if (displayId === this.state.displayId && fallbackDisplayId && fallbackDisplayId !== displayId) {
      if (this.canSwitchDisplayInPlace()) {
        const lease = this.session.lease;
        const switched = await this.switchDisplay(fallbackDisplayId);
        if (
          this.disposed ||
          !this.scope.active ||
          this.state.closing ||
          this.scope.generation !== generation
        )
          return;
        if (switched.status === 'reconnected') {
          await switched.released;
          if (
            this.disposed ||
            !this.scope.active ||
            this.state.closing ||
            this.scope.generation !== generation ||
            this.epoch !== switched.epoch ||
            this.state.displayId !== fallbackDisplayId
          )
            return;
        } else if (
          switched.status !== 'switched' ||
          !lease ||
          this.session.lease !== lease ||
          lease.display.id !== fallbackDisplayId
        ) {
          return;
        }
      } else {
        const fallback = this.reconnectDisplay(fallbackDisplayId);
        await fallback.released;
        if (
          this.disposed ||
          !this.scope.active ||
          this.state.closing ||
          this.scope.generation !== generation ||
          this.epoch !== fallback.epoch ||
          this.state.displayId !== fallbackDisplayId
        )
          return;
      }
    }
    await this.openDisplay(displayId, position);
  }
  async mergeDisplay(displayId: string, activate = true): Promise<void> {
    if (
      !this.api.mergeDisplay ||
      !this.scope.active ||
      this.state.closing ||
      !this.state.caps?.multiDisplay ||
      !this.state.caps.displays.some((d) => d.id === displayId)
    )
      return;
    this.releaseInput();
    await this.api.mergeDisplay(this.scope.generation, displayId);
    if (
      activate &&
      !this.disposed &&
      this.scope.active &&
      this.state.ready &&
      !this.state.closing &&
      this.state.displayId !== displayId
    ) {
      this.selectDisplay(displayId, true);
    }
  }
  async mergeAllDisplays(): Promise<void> {
    if (!this.api.mergeAllDisplays || !this.scope.active || this.state.closing) return;
    this.releaseInput();
    await this.api.mergeAllDisplays(this.scope.generation);
  }
  async dragDisplayHover(
    position: { screenX: number; screenY: number } | null,
  ): Promise<boolean> {
    if (!this.api.dragDisplayHover || !this.scope.active || this.state.closing) return false;
    try {
      return (await this.api.dragDisplayHover(this.scope.generation, position)) === true;
    } catch {
      return false;
    }
  }
  setFollowWindow(enabled: boolean): void {
    this.showWindowHint(null);
    this.publish({ followWindow: enabled });
  }
  async moveWindowHere(): Promise<boolean> {
    if (!this.state.controlling || this.state.controlPending) return false;
    const moved = await this.session.moveWindowHere().catch(() => false);
    if (moved) this.showWindowHint(null);
    return moved;
  }
  private showWindowHint(windowTarget: string | null): void {
    if (this.windowHintTimer) clearTimeout(this.windowHintTimer);
    this.windowHintTimer = windowTarget ? setTimeout(() => this.showWindowHint(null), 5000) : null;
    if ((this.state.windowTarget ?? null) !== windowTarget) this.publish({ windowTarget });
  }
  private windowDisplay(raw: unknown): void {
    if (this.state.siblingDisplays?.length) return;
    const hint = this.session.takeWindowDisplay(raw);
    if (!hint || !this.state.controlling || this.floating || this.hidden || this.state.closing) return;
    if (this.state.followWindow === false || this.state.fittedDisplay || this.mediaChanging)
      this.showWindowHint(hint.id);
    else void this.switchDisplay(hint.id, hint.serial);
  }
  private async switchDisplay(
    displayId: string,
    serial?: number,
  ): Promise<
    | { status: 'switched' }
    | { status: 'reconnected'; epoch: number; released: Promise<void> }
    | { status: 'failed' }
  > {
    const lease = this.session.lease;
    if (!lease || this.state.controlPending || this.state.closing || this.displaySwitching)
      return { status: 'failed' };
    if (this.protectedDesktop || lease.privacyActive) {
      if (serial === undefined) {
        const fallback = this.reconnectDisplay(displayId);
        return { status: 'reconnected', ...fallback };
      }
      this.showWindowHint(displayId);
      return { status: 'failed' };
    }
    const previousDisplayId = lease.display.id;
    this.displaySwitching = true;
    this.showWindowHint(null);
    this.runtime.receive({ type: 'releaseInput' });
    if (serial === undefined) this.publish({ displayId, displayChangeFailed: false });
    try {
      const next = await this.session.switchDisplay(displayId, serial);
      if (this.session.lease !== lease) return { status: 'failed' };
      if (!next) {
        if (serial === undefined) {
          const fallback = this.reconnectDisplay(displayId);
          return { status: 'reconnected', ...fallback };
        }
        this.showWindowHint(displayId);
        return { status: 'failed' };
      }
      this.hostMode = null;
      this.cancelWindowResize();
      this.lastWindowRequest = null;
      this.media.displayChanged(next.videoKept);
      const keepActiveId = next.videoKept ? (this.queuedDisplaySwitch ?? displayId) : displayId;
      this.publish({
        displayId: keepActiveId,
        fittedDisplay: null,
        displayChangeFailed: false,
        ...(!next.videoKept ? { ready: false, status: 'reconnecting', transport: '' as const } : {}),
      });
      if (!next.videoKept) this.syncControl();
      this.applyDisplay(next.display, true, false, next.videoKept);
      return { status: 'switched' };
    } catch (error) {
      if (this.session.lease !== lease) return { status: 'failed' };
      if (error instanceof Error && error.message === 'DESKTOP_DISPLAY_BUSY') {
        if (
          serial === undefined &&
          previousDisplayId &&
          !this.queuedDisplaySwitch &&
          this.state.displayId === displayId
        ) {
          this.publish({ displayId: previousDisplayId });
        }
        this.showWindowHint(displayId);
        return { status: 'failed' };
      } else if (
        serial === undefined &&
        error instanceof Error &&
        error.message === 'DESKTOP_INPUT_UNSUPPORTED'
      ) {
        const fallback = this.reconnectDisplay(displayId);
        return { status: 'reconnected', ...fallback };
      } else {
        this.fail(error, 'input');
        return { status: 'failed' };
      }
    } finally {
      this.displaySwitching = false;
      if (this.session.lease !== lease || this.state.closing) {
        this.queuedDisplaySwitch = null;
      } else if (this.queuedDisplaySwitch === this.session.lease.display.id) {
        this.queuedDisplaySwitch = null;
        if (this.state.displayId !== this.session.lease.display.id) {
          this.publish({ displayId: this.session.lease.display.id });
        }
      }
      this.flushPendingDisplayIntent();
      if (!this.displaySwitching && this.session.lease === lease) {
        this.applySettings();
      }
    }
  }
  private flushPendingDisplayIntent(): void {
    if (
      this.disposed ||
      !this.scope.active ||
      !this.state.ready ||
      this.state.closing ||
      this.state.controlPending ||
      this.media.waitingForDisplay ||
      this.displaySwitching
    )
      return;
    const pendingActivate = this.pendingActivateDisplay;
    if (pendingActivate) {
      this.pendingActivateDisplay = null;
      this.lastActivateSeq = Math.max(this.lastActivateSeq, pendingActivate.seq);
      if (
        pendingActivate.displayId !== this.state.displayId &&
        this.state.caps?.displays.some((d) => d.id === pendingActivate.displayId)
      ) {
        this.queuedDisplaySwitch = null;
        this.selectDisplay(pendingActivate.displayId, true);
        return;
      }
    }
    const queued = this.queuedDisplaySwitch;
    if (queued) {
      this.queuedDisplaySwitch = null;
      if (
        this.session.lease &&
        this.state.controlling &&
        queued !== this.session.lease.display.id &&
        this.state.caps?.displays.some((d) => d.id === queued)
      ) {
        if (this.canSwitchDisplayInPlace()) void this.switchDisplay(queued);
        else this.reconnectDisplay(queued);
      } else if (this.session.lease && this.state.displayId !== this.session.lease.display.id) {
        this.publish({ displayId: this.session.lease.display.id });
      }
    }
  }
  private reconnectDisplay(displayId: string): { epoch: number; released: Promise<void> } {
    const released = this.cancel(true);
    const epoch = this.epoch;
    this.videoRoute.restart();
    this.resuming = false;
    this.pendingDisplayId = displayId;
    this.publish({ displayId });
    void this.connect();
    return { epoch, released };
  }
  settings(patch: Partial<RemoteDesktopVideoSettings>): void {
    this.publish({ settings: { ...this.state.settings, ...patch } });
    if (patch.audio !== undefined) void this.preference({ audio: patch.audio });
    this.pendingSettings = true;
    if (this.settingsTimer) clearTimeout(this.settingsTimer);
    this.settingsTimer = setTimeout(() => {
      this.settingsTimer = null;
      this.applySettings();
    }, 0);
  }
  private applySettings(): void {
    if (
      !this.pendingSettings ||
      !this.session.lease ||
      !this.state.ready ||
      this.state.closing ||
      this.offers.size ||
      this.state.controlPending ||
      this.displaySwitching ||
      this.media.waitingForDisplay ||
      this.mediaChanging ||
      !['live', 'compatibility'].includes(this.state.status)
    )
      return;
    this.pendingSettings = false;
    this.mediaChanging = true;
    this.clearVideoQuality();
    this.runtime.receive({
      type: 'videoSettings',
      audio: this.effectiveAudio(),
    });
  }
  connectionRoute(route: RemoteDesktopConnectionRoute): void {
    if (route === this.state.preferences.connectionRoute) return;
    this.publish({
      preferences: { ...this.state.preferences, connectionRoute: route },
      ...(route === 'direct' ? { turnAvailable: null } : {}),
    });
    this.media.resetPlan();
    this.videoRoute.rebuild();
    void this.preference({ connectionRoute: route });
    this.pendingSettings = true;
    if (this.settingsTimer) clearTimeout(this.settingsTimer);
    this.settingsTimer = setTimeout(() => {
      this.settingsTimer = null;
      this.applySettings();
    }, 0);
  }
  async preference(patch: Partial<RemoteViewerPreferences>): Promise<void> {
    if (patch.privacyScreen !== undefined && this.windowsDesktop &&
        !this.scope.target?.handoff && !this.scope.target?.screen) {
      if (this.state.closing || this.opening || this.disposed) return;
      if (patch.privacyScreen && !supportsRemoteDesktopPrivacyStart(this.state.caps)) return;
      if (patch.privacyScreen) this.privacyRequired = true;
      this.cancel();
      this.opening = true;
      const epoch = this.epoch;
      this.preferenceRevision++;
      this.publish({ status: 'connecting', error: null, controlPending: true });
      try {
        const value = await this.api.preferences?.(this.scope.generation, patch);
        if (epoch !== this.epoch || this.disposed) return;
        if (value?.privacyScreen !== patch.privacyScreen) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
        this.privacyRequired = value.privacyScreen;
        if (!value.privacyScreen) this.privacyConfirmed = false;
        this.publish({ preferences: value, controlPending: false });
        this.opening = false;
        this.retry();
      } catch {
        if (epoch === this.epoch) this.fail(new Error('DESKTOP_PRIVACY_UNAVAILABLE'), 'connect');
      }
      return;
    }
    const scope = this.scope;
    const revision = ++this.preferenceRevision;
    try {
      const preferences = await this.api.preferences?.(scope.generation, patch);
      if (this.scope !== scope || this.disposed || !preferences) return;
      if (revision === this.preferenceRevision) {
        this.publish({
          preferences,
          ...(patch.captureSystemShortcuts === false && this.state.shortcutCaptureStatus !== 'idle'
            ? { shortcutCaptureStatus: 'idle' }
            : {}),
          ...(preferences.localIme ? {} : { composition: null }),
        });
        this.runtime.receive({ type: 'fileClipboard', enabled: preferences.clipboardSync });
        this.runtime.receive({
          type: 'keyMapping',
          swapCmdCtrl: this.effectiveSwapCmdCtrl(this.state.caps, preferences),
        });
        this.runtime.receive({ type: 'inputMode', localIme: preferences.localIme === true });
      }
      void this.refreshSafety();
    } catch {
      if (this.scope === scope)
        this.publish({ safety: { ...this.state.safety, notice: 'viewer.settingsFailed' } });
    }
  }
  async refreshSafety(retry = false): Promise<void> {
    if (!this.state.ready || this.state.closing || !this.api.safety) return;
    const epoch = this.epoch;
    try {
      const safety = await this.api.safety(this.scope.generation, retry);
      if (epoch === this.epoch && !this.disposed) this.publish({ safety });
    } catch (error) {
      this.handleStop(viewerFailureCode(error), epoch);
    }
  }
  async close(): Promise<void> {
    if (this.state.closing) return;
    this.publish({ closing: true });
    this.cancel(false, true);
    const epoch = this.epoch;
    try {
      await this.api.close(this.scope.generation);
    } catch (error) {
      if (epoch === this.epoch && !this.disposed) {
        this.publish({ closing: false, status: 'disconnected', error: 'disconnected' });
      }
      throw error;
    }
  }
  async credential(
    action: 'settings' | 'enable' | 'disable' | 'unlock' | 'biometric',
    enabled?: boolean,
  ): Promise<void> {
    if (
      !this.api.credential ||
      this.state.credentialBusy ||
      (!this.state.ready && action !== 'settings') ||
      this.state.closing
    )
      return;
    const scope = this.scope;
    this.publish({ credentialBusy: true, credentialNotice: null });
    this.credentialRetry = { action, enabled };
    try {
      const credential = await this.api.credential(scope.generation, action, enabled);
      if (this.scope === scope && !this.disposed) {
        this.credentialRetry = null;
        this.publish({ credential });
      }
    } catch (error) {
      if (this.scope !== scope || this.disposed) return;
      const code = extractIpcError(error)?.message ?? String(error);
      if (action === 'unlock' && code.includes('PASSWORD_REJECTED'))
        this.credentialRetry = { action: 'enable' };
      if (!code.includes('CREDENTIAL_CANCELLED'))
        this.publish({
          credentialNotice: code.includes('SIGNING_REQUIRED')
            ? 'credentialSigningRequired'
            : code.includes('PASSWORD_REJECTED')
              ? 'credentialPasswordRejected'
              : code.includes('INVALID_IDENTITY')
                ? 'credentialIdentityChanged'
                : code.includes('ACCESSIBILITY_REQUIRED')
                  ? 'credentialAccessibilityRequired'
                  : code.includes('UNLOCK_UNAVAILABLE')
                    ? 'credentialUnlockUnavailable'
                    : 'credentialRequired',
        });
    } finally {
      if (this.scope === scope && !this.disposed) this.publish({ credentialBusy: false });
    }
  }
  retryCredential(): void {
    if (this.credentialRetry)
      void this.credential(this.credentialRetry.action, this.credentialRetry.enabled);
  }
  setFloating(enabled: boolean): void {
    if (this.floating === enabled) return;
    this.floating = enabled;
    this.cancelWindowResize();
    this.runtime.receive(enabled
      ? { type: 'control', enabled: false, release: true }
      : { type: 'control', enabled: this.state.controlling });
    if (enabled) {
      this.fit();
    } else if (this.state.fittedDisplay) {
      this.scheduleWindowResize();
    } else {
      void this.applyRememberedResolution();
    }
  }
  releaseInput(): void {
    this.runtime.receive({ type: 'releaseInput' });
  }
  private clearVideoQuality(): void {
    if (this.state.videoQuality) this.publish({ videoQuality: null });
  }
  setHidden(hidden: boolean): void {
    if (hidden !== this.hidden) {
      this.runtime.receive({ type: 'statsVisibility', hidden });
      this.clearVideoQuality();
    }
    if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
    this.hiddenTimer = null;
    this.hidden = hidden;
    if (hidden)
      this.hiddenTimer = setTimeout(() => {
        this.hiddenTimer = null;
        void this.syncHidden();
      }, HIDDEN_VIDEO_PAUSE_MS);
    else {
      void this.syncHidden();
      if (this.state.fittedDisplay) this.scheduleWindowResize();
      else void this.applyRememberedResolution();
    }
  }
  private hiddenSettled(): boolean {
    return this.hidden && this.hiddenTimer === null;
  }
  private async syncHidden(): Promise<void> {
    const lease = this.session.lease;
    const hidden = this.hiddenSettled();
    if (
      this.hiddenBusy ||
      this.disposed ||
      !lease ||
      !this.streaming ||
      !this.state.caps?.viewerHidden ||
      hidden === this.videoHidden
    )
      return;
    const stream = this.videoStream;
    this.hiddenBusy = true;
    let failed = false;
    try {
      await this.request({ op: 'viewerHidden', lease: lease.lease, hidden });
    } catch {
      failed = true;
    } finally {
      this.hiddenBusy = false;
    }
    if (stream === this.videoStream) {
      this.videoHidden = hidden;
      if (failed && !hidden && this.session.lease === lease) {
        this.pendingSettings = true;
        this.applySettings();
      }
    }
    void this.syncHidden();
  }
  actualSize(): void {
    const lease = this.session.lease;
    if (!lease || !this.state.ready) return;
    this.runtime.receive({ type: 'actualSize' });
    if (this.state.fittedDisplay) return;
    const toolbar = this.root.parentElement?.querySelector<HTMLElement>('.remote-viewer-toolbar');
    const inset = Number.parseFloat(
      toolbar?.style.getPropertyValue('--remote-viewer-system-inset') ?? '',
    );
    const toolbarHeight = toolbar
      ? toolbar.getBoundingClientRect().height - (Number.isFinite(inset) ? inset : 0)
      : 60;
    void this.api
      .resize(
        this.scope.generation,
        Math.ceil(lease.display.width),
        Math.ceil(lease.display.height + toolbarHeight),
      )
      .catch(() => {
      });
  }
  fit(): void {
    this.runtime.receive({ type: 'fit' });
  }
  zoom(direction: 'in' | 'out'): void {
    this.runtime.receive({ type: 'zoom', factor: direction === 'in' ? 1.25 : 0.8 });
  }
  private effectiveSwapCmdCtrl(
    caps: RemoteDesktopCapabilities | null = this.state.caps,
    prefs: RemoteViewerPreferences = this.state.preferences,
  ): boolean {
    if (this.scope.target?.screen) return false;
    const viewerPlatform = typeof window !== 'undefined' ? window.electronAPI?.platform : undefined;
    return (
      prefs.smartKeyMapping !== false &&
      isCrossPlatformKeyMapping(viewerPlatform, caps?.platform)
    );
  }
  private handleSystemKey(event: RemoteViewerSystemKeyEvent): void {
    if (this.disposed) return;
    if (event.kind === 'status') {
      if (this.state.shortcutCaptureStatus !== event.status) {
        this.publish({ shortcutCaptureStatus: event.status });
      }
      return;
    }
    if (this.floating) return;
    if (event.kind === 'escape') {
      this.runtime.receive({ type: 'systemKey', kind: 'escape' });
      return;
    }
    if (!this.state.controlling || this.state.closing) return;
    this.runtime.receive({ type: 'systemKey', ...event });
  }
  async openShortcutPermission(): Promise<boolean> {
    if (!this.api.openShortcutPermission || this.disposed) return false;
    const granted = await this.api.openShortcutPermission().catch(() => false);
    if (!this.disposed && granted && this.state.shortcutCaptureStatus === 'permission') {
      this.publish({ shortcutCaptureStatus: 'idle' });
    }
    return granted;
  }
  keys(codes: string[]): void {
    if (!this.state.controlling) return;
    const events: DesktopInput[] = [
      ...codes.map((code) => ({ kind: 'key' as const, code, down: true })),
      ...codes
        .slice()
        .reverse()
        .map((code) => ({ kind: 'key' as const, code, down: false })),
    ];
    this.runtime.receive({ type: 'events', events });
  }
  async switchInputSource(): Promise<boolean> {
    if (
      !this.state.controlling ||
      this.state.controlPending ||
      this.scope.target?.screen ||
      this.state.preferences.localIme
    )
      return false;
    const epoch = this.epoch;
    let switched = false;
    if (this.state.caps?.switchInputSource) {
      switched = await this.session.switchInputSource().catch(() => false);
      if (epoch !== this.epoch || this.disposed || !this.state.controlling) return false;
    }
    if (!switched) {
      this.keys(
        this.state.caps?.platform === 'win32'
          ? ['MetaLeft', 'Space']
          : ['ControlLeft', 'Space'],
      );
      switched = true;
    }
    this.runtime.receive({ type: 'focusInput' });
    return switched;
  }
  async workspaceAction(action: 'workspaceLeft' | 'workspaceRight' | 'omarchyMenu'): Promise<void> {
    const lease = this.session.lease;
    if (!lease || !this.state.controlling) return;
    await this.request({ op: 'windowAction', action, lease: lease.lease });
  }
  resumeFileTransfer(): void {
    if (this.state.safety.filePaused !== undefined) void this.transferFiles('resume');
  }
  cancelFileTransfer(): void {
    void this.api.files?.(this.scope.generation, 'cancel').then(() => this.refreshSafety()).catch(() => {});
  }
  async clipboard(action: 'copy' | 'paste'): Promise<void> {
    if (!this.state.controlling) throw new Error('DESKTOP_VIEW_ONLY');
    if (this.scope.target?.handoff) {
      if (action !== 'paste') throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
      this.runtime.receive({ type: 'hostPaste' });
      return;
    }
    return this.transferClipboard(action, true);
  }
  private async transferClipboard(action: 'copy' | 'paste', releaseInput: boolean): Promise<void> {
    if (!this.state.controlling) throw new Error('DESKTOP_VIEW_ONLY');
    if (this.clipboardQueued >= 8) throw new Error('CLIPBOARD_BUSY');
    const epoch = this.epoch;
    const generation = this.scope.generation;
    const revision = this.clipboardRevision;
    if (this.clipboardQueued === 0) this.clipboardQueue = Promise.resolve();
    this.clipboardQueued++;
    if (releaseInput) this.releaseInput();
    const transfer = this.clipboardQueue.then(async () => {
      if (
        epoch !== this.epoch ||
        revision !== this.clipboardRevision ||
        this.disposed ||
        !this.state.controlling
      )
        throw new Error('DESKTOP_STOPPED');
      try {
        await this.api.clipboard(generation, action);
      } catch (error) {
        const code = viewerFailureCode(error);
        this.handleStop(code, epoch);
        throw new Error(code);
      }
    });
    this.clipboardQueue = transfer;
    try {
      await transfer;
    } finally {
      if (epoch === this.epoch) this.clipboardQueued--;
    }
  }
  async permissionGuide(): Promise<void> {
    await this.request({ op: 'permissions', action: 'guide' });
  }
  async resolutionModes(): Promise<RemoteDesktopDisplayMode[]> {
    const lease = this.session.lease;
    if (!lease) return [];
    const modes = await this.request<RemoteDesktopDisplayMode[]>({
      op: 'displayModes',
      lease: lease.lease,
    });
    if (this.session.lease !== lease) throw new Error('DESKTOP_STOPPED');
    if (this.hostMode?.lease !== lease.lease)
      this.hostMode = { lease: lease.lease, modeId: modes.find((mode) => mode.current)?.id };
    const reference = modes.find((mode) => mode.current) ?? lease.display;
    return modes.filter((mode) => sameAspect(mode, reference.width, reference.height));
  }
  async resolution(mode: RemoteDesktopDisplayMode): Promise<void> {
    if (!this.state.caps?.resolutionRestore || supportsWindowDisplay(this.state.caps))
      throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    await this.changeDisplay({
      kind: 'mode',
      modeId: mode.id,
      width: mode.width,
      height: mode.height,
    });
  }
  private cancelWindowResize(): void {
    if (this.windowResizeTimer !== null) clearTimeout(this.windowResizeTimer);
    this.windowResizeTimer = null;
  }
  private windowSize(): Size | null {
    return windowDisplaySize(this.root.clientWidth, this.root.clientHeight);
  }
  private canResizeWindow(): boolean {
    return (
      !this.floating &&
      !!this.state.fittedDisplay &&
      !this.state.fittedDisplay.fixed &&
      this.state.controlling &&
      !this.state.controlPending &&
      !this.displaySwitching &&
      !this.media.waitingForDisplay &&
      !this.state.closing &&
      !this.hidden
    );
  }
  private scheduleWindowResize(): void {
    this.cancelWindowResize();
    const lease = this.session.lease;
    if (!lease?.controlling || !this.canResizeWindow()) return;
    this.windowResizeTimer = setTimeout(() => {
      this.windowResizeTimer = null;
      if (this.session.lease !== lease || !lease.controlling || !this.canResizeWindow()) return;
      const size = this.windowSize();
      if (
        !size ||
        (this.lastWindowRequest?.width === size.width &&
          this.lastWindowRequest.height === size.height)
      )
        return;
      void this.changeDisplay({ kind: 'fit', ...size }).catch(() => {
        if (this.session.lease === lease) this.publish({ displayChangeFailed: true });
      });
    }, 250);
  }
  async followWindow(): Promise<void> {
    const size = this.windowSize();
    if (!size) throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
    await this.changeDisplay({ kind: 'fit', ...size });
  }
  async fixedResolution({ width, height }: Size): Promise<void> {
    const choice = parseRememberedViewerResolution({ kind: 'fixed', width, height });
    if (!choice) throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
    await this.changeDisplay(choice);
  }
  async restoreDisplay(): Promise<void> {
    if (this.state.fittedDisplay) await this.changeDisplay(null);
  }
  private async changeDisplay(choice: RememberedViewerResolution | null): Promise<void> {
    const modeId = choice?.kind === 'mode' ? choice.modeId : undefined;
    const restore = choice === null;
    const size = choice ?? this.state.fittedDisplay;
    if (!size) return;
    const lease = this.session.lease;
    const caps = this.state.caps;
    if (
      !lease?.controlling ||
      !caps ||
      !this.state.controlling ||
      this.state.closing ||
      this.state.controlPending ||
      this.displaySwitching ||
      this.media.waitingForDisplay ||
      this.scope.target?.handoff ||
      this.scope.target?.screen ||
      !(modeId ? caps.resolutionRestore : supportsWindowDisplay(caps))
    )
      return;
    this.cancelWindowResize();
    const resizing =
      choice?.kind === 'fit' && this.state.fittedDisplay && !this.state.fittedDisplay.fixed;
    if (resizing) this.lastWindowRequest = size;
    this.publish({ controlPending: true, displayChangeFailed: false });
    this.syncControl();
    const keepVideo = caps.liveDisplaySwitch === true;
    if (!keepVideo) this.media.retireAttempt();
    const sourceDisplayId = this.state.displayId;
    try {
      const { videoKept, ...next } = await this.session.fitDisplay(
        size.width,
        size.height,
        restore,
        modeId,
        keepVideo,
        caps.autoControl === true,
      );
      if (this.session.lease !== lease) return;
      this.lastWindowRequest = choice?.kind === 'fit' ? size : null;
      const ownMode =
        modeId && this.hostMode?.lease === lease.lease && this.hostMode.modeId === modeId;
      if (!resizing) void this.rememberResolution(sourceDisplayId, ownMode ? null : choice);
      this.publish({
        displayId: sourceDisplayId,
        caps,
        fittedDisplay:
          modeId || restore
            ? null
            : {
                width: next.display.width,
                height: next.display.height,
                ...(choice?.kind === 'fixed' ? { fixed: true } : {}),
              },
      });
      this.applyDisplay(next.display, restore || Boolean(modeId), keepVideo, videoKept);
      if (!next.controlling) await this.session.control(true);
    } catch (error) {
      if (this.session.lease !== lease) return;
      if (error instanceof Error && error.message === 'INVOKE_TIMEOUT') {
        this.cancel(true);
        void this.connect({ skipResolution: true });
      } else if (choice?.kind === 'fixed') {
        this.publish({ displayChangeFailed: true });
      }
      throw error;
    } finally {
      if (this.session.lease === lease) {
        this.publish({ controlPending: false });
        this.syncControl();
      }
    }
  }
  private applyDisplay(display: Size, restore: boolean, keepVideo: boolean, videoKept?: boolean): void {
    const geometry = { width: display.width, height: display.height, restore };
    this.clearVideoQuality();
    if (videoKept) this.runtime.receive({ type: 'displayGeometry', ...geometry });
    else {
      if (keepVideo) this.media.retireAttempt();
      this.streaming = false;
      this.lastLoggedRoute = null;
      this.abandonChannelRequests();
      this.runtime.receive({
        type: 'videoSettings',
        ...geometry,
        audio: this.effectiveAudio(),
      });
    }
  }
  private async rememberResolution(
    displayId: string,
    value: RememberedViewerResolution | null,
  ): Promise<void> {
    try {
      await this.api.resolution?.(this.scope.generation, displayId, value);
    } catch {
    }
  }
  private async applyRememberedResolution(): Promise<void> {
    const lease = this.session.lease;
    const caps = this.state.caps;
    if (
      !lease ||
      !this.state.ready ||
      !this.state.controlling ||
      this.hidden ||
      this.floating ||
      !this.api.resolution ||
      !(caps?.resolutionRestore || supportsWindowDisplay(caps)) ||
      this.scope.target?.handoff ||
      this.scope.target?.screen ||
      this.state.fittedDisplay ||
      this.rememberedLease === lease.lease
    )
      return;
    this.rememberedLease = lease.lease;
    const displayId = this.state.displayId;
    const original = lease.display;
    const unchanged = () =>
      !this.floating && this.session.lease === lease && lease.display === original && !this.state.controlPending;
    try {
      const remembered = await this.api.resolution(this.scope.generation, displayId);
      if (!remembered) return;
      await this.unlockAttempt;
      if (!unchanged()) return;
      if (supportsWindowDisplay(caps)) {
        if (remembered.kind === 'fit') await this.followWindow();
        if (remembered.kind === 'fixed') await this.fixedResolution(remembered);
        return;
      }
      if (!caps?.resolutionRestore || remembered.kind !== 'mode') return;
      const mode = findRememberedMode(await this.resolutionModes(), remembered);
      if (!mode || mode.current || !unchanged()) return;
      await this.resolution(mode);
    } catch {
      if (this.session.lease === lease) this.publish({ displayChangeFailed: true });
    }
  }
  private get readyVideoStream(): number | null {
    return this.streaming && this.state.ready ? this.videoStream : null;
  }
  private async heartbeat(): Promise<void> {
    if (!this.scope.active || this.disposed || this.state.closing) return;
    if (!this.session.lease) {
      if (!this.state.error && Date.now() >= this.retryAt) void this.connect();
      return;
    }
    const lease = this.session.lease;
    if (this.heartbeatBusy === lease) return;
    this.heartbeatBusy = lease;
    const stream = this.readyVideoStream;
    const sample = this.heartbeats.add({ requestedAt: Date.now() });
    const epoch = this.epoch;
    try {
      const result = await this.session.heartbeat();
      sample.settledAt = Date.now();
      sample.result = result.controlling ? 'controlling' : 'view-only';
      if (epoch === this.epoch && this.session.lease === lease) {
        this.heartbeatTimeoutSince = null;
        if (stream !== null && stream === this.readyVideoStream) this.heartbeatRecoveryPending = false;
        const shape = lease.screen ? liveScreenShape(result.shape) : null;
        if (shape) this.applyScreenShape(lease, shape);
        if (!result.controlling && !this.opening && !this.state.controlPending)
          this.fail(new Error('DESKTOP_VIEW_ONLY'), 'heartbeat');
        else this.syncControl();
        if (result.windowDisplay) this.windowDisplay(result.windowDisplay);
      }
    } catch (error) {
      sample.settledAt = Date.now();
      sample.result = desktopDiagnosticCode(error);
      if (epoch !== this.epoch || this.session.lease !== lease) return;
      if (!(error instanceof Error && error.message === 'INVOKE_TIMEOUT')) {
        this.fail(error, 'heartbeat');
        return;
      }
      if (stream === null || stream !== this.readyVideoStream || lease.screen || this.scope.target?.handoff) {
        this.heartbeatTimeoutSince = null;
        return;
      }
      const now = performance.now();
      this.heartbeatTimeoutSince ??= now;
      if (now - this.heartbeatTimeoutSince < REMOTE_DESKTOP_LEASE_MS) return;
      const failure = this.heartbeatRecoveryPending ? new Error('DESKTOP_CONNECTION_TIMEOUT') : error;
      this.heartbeatRecoveryPending = true;
      this.fail(failure, 'heartbeat');
    } finally {
      if (this.heartbeatBusy === lease) this.heartbeatBusy = null;
    }
  }
  private async frame(): Promise<void> {
    const lease = this.session.lease;
    if (
      !lease ||
      this.state.closing ||
      this.streaming ||
      this.frameBusy === lease.lease ||
      !this.scope.active ||
      lease.screen ||
      (this.hiddenSettled() && this.state.ready)
    )
      return;
    this.frameBusy = lease.lease;
    const displayRevision = this.media.displayRevision;
    try {
      const result = await this.request<{ jpeg: string | null; cursor?: unknown }>({
        op: 'frame',
        lease: lease.lease,
        cursorOverlay: this.state.caps?.cursorOverlay === true,
      });
      if (
        this.session.lease === lease &&
        displayRevision === this.media.displayRevision &&
        !this.streaming &&
        typeof result.jpeg === 'string' &&
        result.jpeg.length <= Math.ceil(REMOTE_DESKTOP_MAX_FRAME_BYTES / 3) * 4
      ) {
        const now = Date.now();
        this.publish({
          receiveRate:
            this.frameAt && now > this.frameAt
              ? (result.jpeg.length * 0.75 * 1000) / (now - this.frameAt)
              : null,
        });
        this.frameAt = now;
        this.statsAt = now;
        this.runtime.receive({
          type: 'frame',
          epoch: lease.lease,
          jpeg: result.jpeg,
          ...(displayRevision ? { displayRevision } : {}),
          ...('cursor' in result ? { cursor: result.cursor } : {}),
        });
      }
    } catch (error) {
      if (displayRevision !== this.media.displayRevision) return;
      if (this.streaming && error instanceof Error && error.message === 'INVOKE_TIMEOUT') return;
      if (this.session.lease === lease) this.fail(error, 'frame');
    } finally {
      if (this.frameBusy === lease.lease) this.frameBusy = null;
    }
  }
  private waitForMedia(): void {
    if (this.recoveryRelease) this.recoveryRelease.presented = null;
    this.publish({ ready: false, status: 'reconnecting', videoQuality: null });
    this.syncControl(true);
  }
  private message(message: Record<string, unknown>): void {
    const lease = this.session.lease;
    if (!lease || message.epoch !== lease.lease || this.disposed) return;
    if (['iceConfig', 'offer', 'ice'].includes(String(message.type))) {
      void this.media.handle(message).catch((error) => {
        if (this.session.lease === lease) this.fail(error, 'media');
      });
      return;
    }
    switch (message.type) {
      case 'viewportChanged':
        this.scheduleWindowResize();
        break;
      case 'scaleMode':
        if (message.mode === 'fit' || message.mode === 'actual' || message.mode === 'custom')
          this.publish({ scaleMode: message.mode });
        break;
      case 'streaming':
        if (!this.media.streaming(message.attemptId)) break;
        this.streaming = true;
        this.lastLoggedRoute = null;
        this.publish({ transport: 'video', latency: null, videoQuality: null });
        this.present('live');
        void this.syncHidden();
        break;
      case 'framePresented':
        if (this.streaming || !this.media.screenshotPresented(message.displayRevision)) break;
        this.publish({ transport: 'screenshots', latency: null, videoQuality: null });
        this.present('compatibility');
        break;
      case 'fallback':
        if (!this.media.fallback(message)) break;
        if ((this.videoRoute.current ?? this.state.preferences.connectionRoute) === 'direct')
          log.info('remote-desktop direct video attempt ended', {
            reason: remoteDesktopAttemptEndReason(message.reason),
          });
        this.videoRoute.attemptEnded(message.reason);
        this.mediaChanging = false;
        if (this.streaming) this.waitForMedia();
        this.streaming = false;
        this.lastLoggedRoute = null;
        this.abandonChannelRequests();
        this.publish({ transport: 'screenshots', latency: null, videoQuality: null });
        this.applySettings();
        break;
      case 'channelClosed': {
        if (!this.media.matches(message.attemptId)) break;
        if (this.protectedDesktop && !this.displaySwitching && !this.media.waitingForDisplay) {
          this.handleStop('DESKTOP_STOPPED', this.epoch);
          break;
        }
        if (!this.streaming) break;
        const heartbeats = [...this.channelRequests.values()].filter(
          (pending) => pending.op === 'heartbeat',
        );
        if (heartbeats.length === 0) void this.heartbeat();
        for (const pending of heartbeats) pending.settle({ kind: 'relay' });
        break;
      }
      case 'channelRequestState':
        if (typeof message.id === 'string' && message.sent !== true)
          this.channelRequests.get(message.id)?.settle({ kind: 'relay' });
        break;
      case 'channelReply': {
        const reply = parseRemoteDesktopChannelReply({ ...message, type: 'reply' });
        if (reply) this.timedOutRequests.get(reply.id)?.('late-reply');
        const pending = reply && this.channelRequests.get(reply.id);
        if (!reply || !pending) break;
        if (reply.ok) pending.settle({ kind: 'result', value: reply.result });
        else {
          pending.settle(
            reply.error === 'DESKTOP_CHANNEL_UNSUPPORTED' ||
              reply.error === 'DESKTOP_CHANNEL_BUSY' ||
              (reply.error === 'DESKTOP_REPLY_TOO_LARGE' &&
                (pending.op === 'displayModes' || pending.op === 'clipboardVersion'))
              ? { kind: 'relay' }
              : { kind: 'error', code: reply.error },
          );
          this.handleStop(reply.error, this.epoch);
        }
        break;
      }
      case 'reconnecting':
        if (message.attemptId !== undefined && !this.media.matches(message.attemptId)) break;
        this.waitForMedia();
        break;
      case 'network': {
        const transport = message.transport;
        if (
          !this.streaming || this.hidden || this.state.status === 'reconnecting' ||
          (message.attemptId !== undefined && !this.media.matches(message.attemptId)) ||
          (transport !== 'video' && transport !== 'direct' && transport !== 'relay')
        )
          break;
        const latency =
          typeof message.latencyMs === 'number' &&
          Number.isFinite(message.latencyMs) &&
          message.latencyMs >= 0
            ? message.latencyMs
            : null;
        const route = parseRouteDiagnostic(message.route);
        if (transport === 'direct' || transport === 'relay' || route) {
          const signature = [
            transport,
            route?.localType ?? '',
            route?.remoteType ?? '',
            route?.localNetwork ?? '',
            route?.protocol ?? '',
            route?.relayProtocol ?? '',
          ].join(':');
          if (signature !== this.lastLoggedRoute) {
            this.lastLoggedRoute = signature;
            log.info('remote-desktop route', {
              transport,
              ...(route ?? {}),
              latencyMs: latency === null ? null : Math.round(latency),
            });
          }
        }
        this.publish({
          transport,
          videoQuality: this.mediaChanging ? null : readVideoReceiveQuality(message),
          receiveRate:
            typeof message.bytesPerSecond === 'number' &&
            Number.isFinite(message.bytesPerSecond) &&
            message.bytesPerSecond >= 0
              ? message.bytesPerSecond
              : null,
          latency,
        });
        this.statsAt = Date.now();
        break;
      }
      case 'windowDisplay':
        this.windowDisplay(message);
        break;
      case 'pasteTooLong':
        if (this.state.controlling && this.ctrlPasteAsInput)
          this.publish({ pasteFailure: { code: 'CLIPBOARD_TOO_LONG', attempt: ++this.pasteAttempt } });
        break;
      case 'composition': {
        const text = typeof message.text === 'string' ? message.text : '';
        const active = message.active === true && text.length > 0;
        this.publish({ composition: active ? { active: true, text } : null });
        break;
      }
      case 'inputOverflow':
        this.fail(new Error('DESKTOP_INPUT_OVERFLOW'), 'input-overflow');
        break;
      case 'fileDrop': {
        if (this.floating) return;
        const point = message.point as { x?: unknown; y?: unknown } | undefined;
        if (Array.isArray(message.files) && message.files.length && typeof point?.x === 'number' &&
            typeof point.y === 'number')
          void this.transferFiles({ files: message.files, point: { x: point.x, y: point.y } });
        break;
      }
      case 'fileIntent':
        if (this.floating) return;
        if ((message.action === 'copy' || message.action === 'paste' || message.action === 'download') &&
            typeof message.pasteId === 'number')
          void this.transferFiles(message.action, message.pasteId);
        break;
      case 'clipboardIntent':
        if (this.floating) return;
        if (message.action === 'paste' || message.action === 'copy')
          this.clipboardIntent(message.action, message.pasteId);
        break;
      case 'input':
        if (
          !Number.isSafeInteger(message.sequence) ||
          !Array.isArray(message.events) ||
          message.events.length > 64 ||
          !message.events.every(isDesktopInput)
        )
          return;
        if (
          (this.floating || !this.state.controlling || this.media.waitingForDisplay || this.state.controlPending) &&
          !message.events.every((event) => event.kind === 'release')
        ) {
          this.runtime.receive({ type: 'ack', epoch: lease.lease, sequence: message.sequence });
          return;
        }
        void this.sendInput(lease, message.sequence as number, message.events, message.recoveryRelease === true);
        break;
    }
  }
  private async sendInput(
    lease: RemoteDesktopLease,
    sequence: number,
    events: DesktopInput[],
    recoveryRelease: boolean,
  ): Promise<void> {
    const recovery = recoveryRelease ? { presented: null } : null;
    if (recovery) this.recoveryRelease = recovery;
    try {
      await this.request({ op: 'input', lease: lease.lease, sequence, events });
    } catch (error) {
      if (this.session.lease !== lease || (recovery && this.recoveryRelease !== recovery)) return;
      if (error instanceof Error && error.message === 'INVOKE_TIMEOUT') {
        if (recovery) this.fail(new Error('DESKTOP_INPUT_TIMEOUT'), 'input');
        else if (this.scope.target?.handoff) this.fail(error, 'input');
      } else this.fail(error, 'input');
      return;
    } finally {
      if (this.session.lease === lease)
        this.runtime.receive({ type: 'ack', epoch: lease.lease, sequence });
    }
    if (recovery && this.recoveryRelease === recovery && this.session.lease === lease) {
      const { presented } = this.recoveryRelease;
      this.recoveryRelease = null;
      if (presented !== null) this.present(presented);
    }
  }
  private get windowsToMacDesktop(): boolean {
    const { caps, screen, window: hostWindow } = this.state;
    return typeof window !== 'undefined' && window.electronAPI?.platform === 'win32' &&
      caps?.platform === 'darwin' && !screen && !hostWindow && !this.scope.target?.handoff;
  }
  private get ctrlPasteOnHost(): boolean {
    const caps = this.state.caps;
    return this.windowsToMacDesktop && !!(caps?.clipboardContent || caps?.clipboardText);
  }
  private get ctrlPasteAsInput(): boolean {
    return this.windowsToMacDesktop && !this.ctrlPasteOnHost && !this.state.caps?.clipboardSync;
  }
  private async transferFiles(
    action: Parameters<NonNullable<RemoteDesktopViewerApi['files']>>[1],
    pasteId?: number,
  ): Promise<void> {
    const epoch = this.epoch;
    const revision = this.clipboardRevision;
    const current = () => !this.disposed && epoch === this.epoch && revision === this.clipboardRevision &&
      this.state.controlling && this.state.ready;
    let pasteText = false;
    try {
      if (!current() || !this.api.files || !this.state.caps?.desktopFiles ||
          this.scope.target?.screen || this.scope.target?.handoff || this.state.closing) return;
      const transferred = await this.api.files(this.scope.generation, action);
      if (!current() || transferred === 'cancelled' || transferred === 'paused') return;
      if (!transferred && (action === 'copy' || action === 'paste')) {
        if (action === 'copy' && this.ctrlPasteOnHost && !this.state.caps.clipboardSync) {
          await this.transferClipboard('copy', false);
          return;
        }
        if (action === 'paste' && this.ctrlPasteOnHost) {
          await this.pasteOnHost();
          return;
        }
        if (this.state.caps.clipboardSync) await this.syncClipboard(action);
        pasteText = action === 'paste' && !this.ctrlPasteAsInput && current();
        return;
      }
      const key = !transferred ? 'fileFailed' :
        action === 'download' || transferred === 'downloaded' ? 'fileDownloaded' :
        action === 'copy' ? 'fileCopied' :
        action === 'paste' || !this.state.caps.desktopFileStream ? 'filePasted' : 'fileDropSaved';
      this.publish({ fileNotice: { key } });
    } catch (error) {
      const code = viewerFailureCode(error);
      if (current()) this.publish({ fileNotice: {
        key: action === 'copy' && code === 'DESKTOP_CLIPBOARD_COPY_FAILED' ? 'clipboardCopyFailed' :
          code === 'CLIPBOARD_TOO_LONG' ? 'fileTooLarge' : code === 'DESKTOP_DROP_TARGET' ?
          'fileTargetFailed' : code === 'DESKTOP_FILE_NO_SPACE' ? 'fileSpace' : 'fileFailed',
      } });
    } finally {
      if (current() && (this.state.safety.fileProgress !== undefined || action === 'resume' ||
          action === 'download' || typeof action === 'object')) void this.refreshSafety();
      if (pasteId !== undefined && epoch === this.epoch && !this.disposed)
        this.runtime.receive({ type: 'hostPasteDone', pasteId, pasteText });
    }
  }
  private async pasteOnHost(): Promise<void> {
    const epoch = this.epoch;
    const revision = this.clipboardRevision;
    const attempt = ++this.pasteAttempt;
    if (this.state.pasteFailure) this.publish({ pasteFailure: null });
    try {
      await this.transferClipboard('paste', false);
    } catch (error) {
      if (epoch !== this.epoch || revision !== this.clipboardRevision || this.disposed) return;
      const code = error instanceof Error ? error.message : '';
      if (code === 'INVOKE_TIMEOUT') {
        this.fail(error, 'input');
        return;
      }
      if (code !== 'DESKTOP_STOPPED' && attempt === this.pasteAttempt)
        this.publish({ pasteFailure: { code, attempt } });
    }
  }
  private clipboardIntent(action: 'copy' | 'paste', pasteId?: unknown): void {
    if (this.scope.target?.handoff || (this.ctrlPasteOnHost && Number.isSafeInteger(pasteId))) {
      if (action !== 'paste' || !Number.isSafeInteger(pasteId)) return;
      const epoch = this.epoch;
      void this.pasteOnHost().finally(() => {
        if (epoch === this.epoch && !this.disposed)
          this.runtime.receive({ type: 'hostPasteDone', pasteId });
      });
      return;
    }
    const wanted =
      this.state.caps?.clipboardSync === true &&
      this.state.controlling &&
      !!this.api.clipboardSync;
    if (action === 'copy') {
      if (!wanted) return;
      if (this.pasteGateActive) {
        if (this.copyTimer) {
          clearTimeout(this.copyTimer);
          this.copyTimer = null;
        }
        this.copyAfterPaste = true;
        return;
      }
      this.scheduleCopySync(this.epoch);
      return;
    }
    const epoch = this.epoch,
      wait = ++this.pasteWait;
    const release = () => {
      if (!this.disposed && epoch === this.epoch && wait === this.pasteWait) {
        this.pasteGateActive = false;
        this.runtime.receive({ type: 'inputGate' });
        if (this.copyAfterPaste) {
          this.copyAfterPaste = false;
          this.scheduleCopySync(epoch);
        }
      }
    };
    if (!wanted) {
      release();
      return;
    }
    this.pasteGateActive = true;
    if (!this.pasteSync) {
      const pending: Promise<void> = this.syncClipboard('paste').finally(() => {
        if (this.pasteSync === pending) this.pasteSync = null;
      });
      this.pasteSync = pending;
    }
    void Promise.race([
      this.pasteSync,
      new Promise<void>((resolve) => setTimeout(resolve, CLIPBOARD_PASTE_WAIT_MS)),
    ]).then(release, release);
  }
  private scheduleCopySync(epoch: number): void {
    if (this.disposed || epoch !== this.epoch || !this.state.controlling) return;
    if (this.copyTimer) clearTimeout(this.copyTimer);
    this.copyTimer = setTimeout(() => {
      this.copyTimer = null;
      if (!this.disposed && epoch === this.epoch && this.state.controlling)
        void this.syncClipboard('copy');
    }, CLIPBOARD_COPY_DELAY_MS);
  }
  private async syncClipboard(intent?: ClipboardSyncIntent): Promise<void> {
    if (!this.state.ready || this.state.closing || !this.api.clipboardSync) return;
    const epoch = this.epoch;
    try {
      const safety = await this.api.clipboardSync(this.scope.generation, intent);
      if (epoch === this.epoch && !this.disposed) this.publish({ safety });
    } catch (error) {
      this.handleStop(viewerFailureCode(error), epoch);
    }
  }
  private present(status: string): void {
    if (this.recoveryRelease) {
      this.recoveryRelease.presented = status;
      return;
    }
    this.hasPresentedFrame = true;
    if (status === 'live') this.mediaChanging = false;
    this.retryDelay = 1000;
    this.pendingDisplayId = null;
    this.publish({ ready: true, status });
    if (
      !this.unlockAttempted &&
      !this.unlockAttempt &&
      this.state.caps?.platform === 'darwin' &&
      !this.scope.target?.handoff &&
      !this.session.lease?.screen
    ) {
      const scope = this.scope;
      const epoch = this.epoch;
      this.unlockAttempt = (this.credentialSettings ?? this.credential('settings')).then(async () => {
        if (
          this.scope !== scope ||
          this.epoch !== epoch ||
          this.disposed ||
          !this.state.ready ||
          this.state.closing ||
          this.state.credentialBusy ||
          !this.state.credential?.autoUnlock
        )
          return;
        this.unlockAttempted = true;
        await this.credential('unlock');
      });
    }
    this.syncControl();
    this.applySettings();
    void this.refreshSafety();
    this.flushPendingDisplayIntent();
  }
  dispose(): void {
    this.pendingActivateDisplay = null;
    this.cancel();
    this.disposed = true;
    if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
    this.hiddenTimer = null;
    if (this.copyTimer) clearTimeout(this.copyTimer);
    this.copyTimer = null;
    if (this.connectionTimer !== null) clearTimeout(this.connectionTimer);
    this.connectionTimer = null;
    for (const t of this.timers) clearInterval(t);
    for (const off of this.unsubscribers) off();
    this.runtime.dispose();
  }
}
