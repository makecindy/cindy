import {
  DesktopDegradationMonitor,
  DesktopIceFailureBackoff,
  DESKTOP_KEY_CODES,
  REMOTE_DESKTOP_NETWORK,
  REMOTE_DESKTOP_ICE_SERVERS,
  REMOTE_DESKTOP_MAX_FRAME_BYTES,
  RemoteDesktopViewerSession,
  REMOTE_DESKTOP_CONNECTION_TIMEOUT_MS,
  viewerDisplaySize,
  fittedDisplayModes,
  findRememberedMode,
  RemoteDesktopViewerMedia,
  remoteDesktopFailureKey,
  isDesktopInput,
  isRemoteDesktopChannelRequest,
  parseRemoteDesktopChannelReply,
  parseRemoteDesktopIceProbeReport,
  rankDesktopIceNodes,
  remoteDesktopChannelTimeoutMs,
  shouldSwitchRelayNode,
  extractDesktopIceProbeRttMs,
  type DesktopDegradationDecision,
  type DesktopDegradationSnapshot,
  type DesktopIceNodeTransport,
  type DesktopIceTelemetryEvent,
  type DesktopIceTelemetryKind,
  type DynamicDesktopIcePlan,
  type RemoteDesktopCapabilities,
  type RemoteDesktopConnectionRoute,
  type RemoteDesktopIceProbeReport,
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
  desktopDiagnosticCode,
  desktopDiagnosticId,
} from '../../../shared/remoteDesktopDiagnostics';
import type {
  RemoteDesktopViewerApi,
  RemoteViewerState,
} from '../../../shared/remoteDesktopViewer';
import {
  DEFAULT_VIEWER_PREFERENCES,
  type RememberedViewerResolution,
  type RemoteViewerChannelOutcome as ChannelOutcome,
  type RemoteViewerChannelRequest,
  type RemoteViewerPreferences,
  type RemoteViewerSafety,
  type RemoteViewerCredentialState,
} from '../../../shared/remoteDesktopViewer';

type Size = { width: number; height: number };
const log = createLogger('remote-desktop:viewer');
type FailureSource =
  'connection-timeout' | 'connect' | 'heartbeat' | 'frame' | 'media' | 'input-overflow' | 'input';

export interface ViewerSnapshot {
  target: RemoteViewerState['target'];
  status: string;
  error: string | null;
  controlling: boolean;
  controlPending: boolean;
  caps: RemoteDesktopCapabilities | null;
  displayId: string;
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
  fittedDisplay: Size | null;
  window?: { app: string; title?: string } | null;
  pasteFailure?: { code: string; attempt: number } | null;
  screen?: RemoteDesktopLeaseScreen | null;
  screenSize?: Size | null;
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
    controlling: false,
    controlPending: false,
    caps: null,
    displayId: '',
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
  };
  private scope: RemoteViewerState = { target: null, active: false, generation: -1 };
  private disposed = false;
  private opening = false;
  private epoch = 0;
  private resuming = false;
  private retryAt = 0;
  private retryDelay = 1000;
  private connectionTimer: ReturnType<typeof setTimeout> | null = null;
  private frameBusy: string | null = null;
  private heartbeatBusy: string | null = null;
  private heartbeats = new DesktopHeartbeatHistory();
  private lastRequestFailure: {
    at: number;
    operation: RemoteDesktopRequest['op'];
    code: string;
  } | null = null;
  private streaming = false;
  private lastLoggedRoute: string | null = null;
  private clipboardQueue: Promise<void> = Promise.resolve();
  private clipboardQueued = 0;
  private clipboardRevision = 0;
  private pasteSync: Promise<void> | null = null;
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
  private hostMode: { lease: string; modeId?: string } | null = null;
  private fittedRequest: { lease: string; size: Size } | null = null;
  private rememberedLease: string | null = null;
  private rememberedGaveUp = false;
  private credentialRetry: {
    action: 'settings' | 'enable' | 'disable' | 'unlock' | 'biometric';
    enabled?: boolean;
  } | null = null;
  private session: RemoteDesktopViewerSession;
  private media: RemoteDesktopViewerMedia;
  private runtime: ReturnType<typeof mountRemoteDesktopViewer>;
  private timers: ReturnType<typeof setInterval>[];
  private unsubscribers: (() => void)[];
  private readonly iceBackoff = new DesktopIceFailureBackoff();
  private readonly degradation = new DesktopDegradationMonitor();
  private hostIceProbes: RemoteDesktopIceProbeReport | null = null;
  private probeNetworkGeneration = 0;
  private proxiedHint = false;
  private attemptStartedAt = 0;
  private streamingStartedAt = 0;
  private lastEstRttMs: number | null = null;
  private rttSamples: number[] = [];
  private lossSamples: number[] = [];
  private selectedKind: DesktopIceTelemetryKind = 'none';
  private selectedTransport: DesktopIceNodeTransport | null = null;
  private pendingVerification: {
    candidateNodeId: string;
    previous: DesktopDegradationSnapshot;
  } | null = null;
  private rerouting = false;
  constructor(
    private readonly api: RemoteDesktopViewerApi,
    private readonly root: HTMLElement,
    private readonly changed: (state: ViewerSnapshot) => void,
  ) {
    this.session = new RemoteDesktopViewerSession(this.request);
    this.media = new RemoteDesktopViewerMedia({
      request: this.request,
      send: (message) => this.runtime.receive(message),
      loadIce: (attempt, nodeIds) =>
        nodeIds
          ? api.ice(this.scope.generation, attempt, undefined, nodeIds)
          : api.ice(this.scope.generation, attempt),
      selectDynamicPlan: (_attempt, route) => this.selectDynamicIcePlan(route),
      beginDirect: (attempt) => api.ice(this.scope.generation, attempt, true),
      current: () =>
        this.session.lease && this.state.caps
          ? {
              lease: this.session.lease,
              caps: this.state.caps,
              settings: {
                ...this.state.settings,
                audio: this.state.settings.audio && this.state.caps.systemAudio === true,
              },
              route: this.state.preferences.connectionRoute,
            }
          : null,
      onIceAvailability: (turnAvailable) => this.publish({ turnAvailable }),
      onAttempt: () => {
        this.attemptStartedAt = Date.now();
        this.clearVideoQuality();
      },
      onNodeAttemptFailed: ({ nodeId, reason }) => {
        if (nodeId) this.iceBackoff.recordFailure(nodeId);
        this.emitIceTelemetry({
          event: 'attempt-failed',
          nodeId: nodeId ?? null,
          failReason:
            reason === 'connect-timeout' || reason === 'transport' ? reason : null,
        });
      },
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
    this.runtime = mountRemoteDesktopViewer(root, (message) => this.message(message), {
      desktop: true,
      net: REMOTE_DESKTOP_NETWORK,
      iceServers: REMOTE_DESKTOP_ICE_SERVERS,
      keyCodes: DESKTOP_KEY_CODES,
    });
    this.unsubscribers = [
      api.onActive((scope) => this.updateScope(scope)),
      ...(api.onChannelRequest
        ? [api.onChannelRequest((message) => void this.forwardChannelRequest(message))]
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
      }, 1500),
    ];
  }
  private publish(patch: Partial<ViewerSnapshot>): void {
    const previousBudget = connectionBudget(this.state.caps);
    this.state = { ...this.state, ...patch };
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
        this.fail(new Error('DESKTOP_CONNECTION_TIMEOUT'), 'connection-timeout');
      }, budget);
    }
    if (!this.disposed) this.changed(this.state);
  }
  private async forwardChannelRequest(message: RemoteViewerChannelRequest): Promise<void> {
    const { generation, id, request } = message ?? {};
    if (!this.api.channelReply || typeof id !== 'string' || id.length > 64) return;
    const lease = this.session.lease;
    const outcome: ChannelOutcome =
      generation === this.scope.generation &&
      !this.disposed &&
      lease &&
      this.streaming &&
      this.state.caps?.channelRequests === true &&
      (request.op !== 'heartbeat' || this.state.caps.signalingContinuity === true) &&
      isRemoteDesktopChannelRequest(request) &&
      'lease' in request &&
      request.lease === lease.lease
        ? await this.sendOverChannel(id, request)
        : { kind: 'relay' };
    await this.api.channelReply(generation, id, outcome).catch(() => {
    });
  }
  private sendOverChannel(id: string, request: RemoteDesktopRequest): Promise<ChannelOutcome> {
    if (this.channelRequests.has(id)) return Promise.resolve({ kind: 'relay' });
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => settle({ kind: 'error', code: 'INVOKE_TIMEOUT' }),
        remoteDesktopChannelTimeoutMs(request),
      );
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
  private abandonChannelRequests(): void {
    for (const pending of [...this.channelRequests.values()])
      pending.settle({ kind: 'error', code: 'INVOKE_TIMEOUT' });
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
      const message = extractIpcError(error)?.message ?? 'DESKTOP_UNAVAILABLE';
      if (epoch === this.epoch)
        this.lastRequestFailure = {
          at: Date.now(),
          operation: request.op,
          code: desktopDiagnosticCode(message),
        };
      throw new Error(message);
    }
  };
  private updateScope(scope: RemoteViewerState): void {
    if (this.disposed || scope.generation < this.scope.generation) return;
    if (scope.generation === this.scope.generation && scope.active === this.scope.active) {
      const target = this.state.target;
      if (target && scope.target && target.name !== scope.target.name) {
        this.publish({ target: { ...target, name: scope.target.name } });
      }
      return;
    }
    this.cancel();
    if (this.connectionTimer !== null) clearTimeout(this.connectionTimer);
    this.connectionTimer = null;
    this.scope = scope;
    this.resuming = scope.resume === true;
    this.retryDelay = 1000;
    this.publish({
      target: scope.target,
      error: null,
      status: 'connecting',
      caps: null,
      ready: false,
      closing: false,
      credential: null,
      credentialBusy: false,
      credentialNotice: null,
      preferences: { ...DEFAULT_VIEWER_PREFERENCES },
      turnAvailable: null,
      window: null,
      screen: null,
      screenSize: null,
    });
    this.unlockAttempted = false;
    this.credentialRetry = null;
    this.credentialSettings = null;
    this.rememberedGaveUp = false;
    if (scope.active)
      void (async () => {
        try {
          const preferences = await this.api.preferences?.(scope.generation);
          if (this.scope !== scope || this.disposed) return;
          if (preferences)
            this.publish({
              preferences,
              settings: { ...this.state.settings, audio: preferences.audio },
            });
        } catch {
        }
        if (this.scope === scope && !this.disposed) void this.connect();
      })();
  }
  private cancel(preserveFrame = false, preserveLease = false): void {
    this.epoch++;
    this.unlockAttempt = null;
    this.heartbeats = new DesktopHeartbeatHistory();
    this.lastRequestFailure = null;
    if (this.settingsTimer) clearTimeout(this.settingsTimer);
    this.settingsTimer = null;
    this.pasteSync = null;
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
    if (this.streaming && this.streamingStartedAt > 0) {
      this.emitSessionEndedTelemetry();
    }
    this.streaming = false;
    this.streamingStartedAt = 0;
    this.hostIceProbes = null;
    this.pendingVerification = null;
    this.rerouting = false;
    this.degradation.resetForLease();
    this.lastLoggedRoute = null;
    this.abandonChannelRequests();
    this.media.reset();
    this.runtime?.receive({ type: 'releaseInput' });
    void this.session.stop(false, preserveLease).catch(() => {});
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
      fittedDisplay: null,
    });
  }
  private async connect(takeover = false): Promise<void> {
    if (this.opening || !this.scope.active || this.disposed) return;
    this.opening = true;
    const epoch = this.epoch;
    this.publish({
      error: null,
      status: this.resuming ? 'reconnecting' : 'connecting',
      ready: false,
    });
    try {
      const resume = this.resuming;
      const { caps, lease } = await this.session.connect({
        displayId: this.state.displayId || undefined,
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
        onCapabilities: (caps) => {
          this.publish({ caps });
          if (caps.platform === 'darwin' && !this.scope.target?.screen && !this.scope.target?.handoff && !this.credentialSettings)
            this.credentialSettings = this.credential('settings');
        },
        onStart: () => {
          this.resuming = true;
        },
      });
      if (epoch !== this.epoch) return;
      this.hostIceProbes = parseRemoteDesktopIceProbeReport(lease.iceProbes);
      this.degradation.resetForLease();
      this.pendingVerification = null;
      this.rerouting = false;
      this.publish({
        caps,
        displayId: lease.display.id,
        status: 'connecting',
        window: lease.window ?? null,
        screen: lease.screen ?? null,
        screenSize: lease.screen
          ? { width: lease.display.width, height: lease.display.height }
          : null,
      });
      this.runtime.receive({
        type: 'init',
        epoch: lease.lease,
        width: lease.display.width,
        height: lease.display.height,
        fillHeight: false,
        trickleIce: caps.trickleIce === true,
        audio: caps.systemAudio && this.state.settings.audio,
        macKeyboard: typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin',
        clipboardModifier: caps.platform === 'darwin' ? 'meta' : 'control',
        pasteOnHost: !!this.scope.target?.handoff,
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
      heartbeatPending: !!lease && this.heartbeatBusy === lease,
      heartbeats: this.heartbeats.snapshot(),
      lastRequestFailure: this.lastRequestFailure,
    };
    void (lease ? desktopDiagnosticId(lease) : Promise.resolve(null))
      .catch(() => null)
      .then((session) => log.debug('viewer failure', { ...diagnostic, session }))
      .catch(() => {});
    const blocked =
      remoteDesktopFailureKey(code) ??
      (/DESKTOP_(VIEW_ONLY|INPUT_(BUSY|UNAVAILABLE|TIMEOUT))/.test(code)
        ? 'controlUnavailable'
        : null);
    this.cancel(
      true,
      !blocked &&
        this.state.caps?.idleLock === true &&
        this.state.caps.automaticReconnect === true &&
        this.state.preferences.idleTimeoutMinutes > 0,
    );
    this.publish({ status: 'reconnecting', error: blocked });
    this.retryAt = Date.now() + this.retryDelay;
    this.retryDelay = Math.min(15000, this.retryDelay * 2);
  }
  retry(): void {
    this.cancel(true);
    this.unlockAttempted = false;
    this.resuming = false;
    void this.connect(this.state.error === 'connectionBusy');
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
      }
    }
  }
  private syncControl(): void {
    const controlling =
      this.state.ready && !this.state.controlPending && this.session.lease?.controlling === true;
    if (controlling === this.state.controlling) return;
    this.clipboardRevision++;
    if (!controlling) {
      this.pasteSync = null;
      if (this.copyTimer) clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
    this.publish({ controlling });
    this.runtime.receive({ type: 'control', enabled: controlling });
    if (controlling) void this.applyRememberedResolution();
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
  selectDisplay(displayId: string): void {
    if (
      !this.state.caps?.displays.some((d) => d.id === displayId) ||
      displayId === this.state.displayId
    )
      return;
    this.cancel(true);
    this.resuming = false;
    this.publish({ displayId });
    void this.connect();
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
      this.mediaChanging ||
      !['live', 'compatibility'].includes(this.state.status)
    )
      return;
    this.pendingSettings = false;
    this.mediaChanging = true;
    this.clearVideoQuality();
    this.runtime.receive({
      type: 'videoSettings',
      audio: this.state.settings.audio && this.state.caps?.systemAudio === true,
    });
  }
  connectionRoute(route: RemoteDesktopConnectionRoute): void {
    if (route === this.state.preferences.connectionRoute) return;
    this.publish({
      preferences: { ...this.state.preferences, connectionRoute: route },
      ...(route === 'direct' ? { turnAvailable: null } : {}),
    });
    this.media.resetPlan();
    void this.preference({ connectionRoute: route });
    this.pendingSettings = true;
    if (this.settingsTimer) clearTimeout(this.settingsTimer);
    this.settingsTimer = setTimeout(() => {
      this.settingsTimer = null;
      this.applySettings();
    }, 0);
  }
  async preference(patch: Partial<RemoteViewerPreferences>): Promise<void> {
    const scope = this.scope;
    const revision = ++this.preferenceRevision;
    try {
      const preferences = await this.api.preferences?.(scope.generation, patch);
      if (this.scope !== scope || this.disposed || !preferences) return;
      if (revision === this.preferenceRevision) this.publish({ preferences });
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
    } catch {
    }
  }
  async close(): Promise<void> {
    if (this.state.closing) return;
    this.releaseInput();
    this.publish({ closing: true });
    const epoch = this.epoch;
    try {
      await this.api.close(this.scope.generation);
    } catch (error) {
      if (epoch === this.epoch && !this.disposed) this.publish({ closing: false });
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
    else void this.syncHidden();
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
  async workspaceAction(action: 'workspaceLeft' | 'workspaceRight' | 'omarchyMenu'): Promise<void> {
    const lease = this.session.lease;
    if (!lease || !this.state.controlling) return;
    await this.request({ op: 'windowAction', action, lease: lease.lease });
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
        throw new Error(extractIpcError(error)?.message ?? 'DESKTOP_UNAVAILABLE');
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
  async displayModes(): Promise<RemoteDesktopDisplayMode[]> {
    const lease = this.session.lease;
    if (!lease) return [];
    const modes = await this.request<RemoteDesktopDisplayMode[]>({
      op: 'displayModes',
      lease: lease.lease,
    });
    if (this.session.lease !== lease) throw new Error('DESKTOP_STOPPED');
    if (this.hostMode?.lease !== lease.lease)
      this.hostMode = { lease: lease.lease, modeId: modes.find((mode) => mode.current)?.id };
    return modes;
  }
  async resolutionModes(): Promise<RemoteDesktopDisplayMode[]> {
    const lease = this.session.lease;
    if (!lease) return [];
    if (this.state.fittedDisplay)
      return fittedDisplayModes(
        this.state.fittedDisplay,
        this.fittedRequest?.lease === lease.lease ? this.fittedRequest.size : lease.display,
      );
    const modes = await this.displayModes();
    const reference = modes.find((mode) => mode.current) ?? lease.display;
    return modes.filter((mode) => sameAspect(mode, reference.width, reference.height));
  }
  async resolution(mode: RemoteDesktopDisplayMode): Promise<void> {
    if (!this.session.lease) return;
    const caps = this.state.caps;
    if (
      (caps?.resolutionRestore || (caps?.viewerDisplay && caps.viewerDisplayRestore)) &&
      (caps?.resolutionRestore ||
        [mode.width, mode.height].every((size) => size >= 320 && size <= 2560))
    ) {
      await this.fitDisplay(
        mode.width,
        mode.height,
        true,
        !this.state.fittedDisplay && caps?.resolutionRestore ? mode.id : undefined,
      );
      return;
    }
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
  async restoreDisplay(): Promise<void> {
    const fitted = this.state.fittedDisplay;
    if (!fitted || !this.state.caps?.viewerDisplayRestore) return;
    await this.fitDisplay(fitted.width, fitted.height, false, undefined, { restore: true });
  }
  async fitDisplay(
    width: number,
    height: number,
    exactResolution = false,
    modeId?: string,
    options: { ratio?: Size; remembered?: boolean; restore?: boolean } = {},
  ): Promise<void> {
    if (
      exactResolution &&
      !modeId &&
      ![width, height].every((value) => Number.isInteger(value) && value >= 320 && value <= 2560)
    )
      throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
    const size = exactResolution ? { width, height } : viewerDisplaySize(width, height);
    const lease = this.session.lease;
    const caps = this.state.caps;
    if (
      !size ||
      !lease?.controlling ||
      !(modeId ? caps?.resolutionRestore : caps?.viewerDisplay) ||
      this.state.controlPending
    )
      return;
    const fitted = this.state.fittedDisplay;
    const restore = Boolean(options.restore && fitted && caps?.viewerDisplayRestore);
    this.publish({ controlPending: true });
    this.syncControl();
    const keepVideo = caps?.liveDisplaySwitch === true;
    if (!keepVideo) this.media.retireAttempt();
    const sourceDisplayId = this.state.displayId;
    try {
      const { videoKept, ...next } = await this.session.fitDisplay(
        size.width,
        size.height,
        restore,
        modeId,
        keepVideo,
        caps?.autoControl === true,
      );
      if (this.session.lease !== lease) return;
      const ownMode = this.hostMode?.lease === lease.lease && this.hostMode.modeId === modeId;
      void this.rememberResolution(
        sourceDisplayId,
        restore || (modeId && ownMode)
          ? null
          : modeId
            ? { kind: 'mode', modeId, width, height }
            : { kind: 'fit', width: size.width, height: size.height },
      );
      this.fittedRequest = modeId || restore ? null : { lease: lease.lease, size: { ...size } };
      this.publish({
        displayId: sourceDisplayId,
        caps,
        fittedDisplay:
          modeId || restore
            ? null
            : (options.ratio ??
              (exactResolution && fitted
                ? fitted
                : { width: next.display.width, height: next.display.height })),
      });
      const geometry = {
        width: next.display.width,
        height: next.display.height,
        restore: restore || Boolean(modeId),
      };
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
          audio: this.state.settings.audio && this.state.caps?.systemAudio === true,
        });
      }
      if (!next.controlling) await this.session.control(true);
    } catch (error) {
      if (options.remembered) this.rememberedGaveUp = true;
      if (error instanceof Error && error.message === 'INVOKE_TIMEOUT') {
        this.cancel(true);
        void this.connect();
      }
      throw error;
    } finally {
      if (this.session.lease === lease) {
        this.publish({ controlPending: false });
        this.syncControl();
      }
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
      !this.api.resolution ||
      !(caps?.resolutionRestore || caps?.viewerDisplay) ||
      this.state.fittedDisplay ||
      this.rememberedGaveUp ||
      this.rememberedLease === lease.lease
    )
      return;
    this.rememberedLease = lease.lease;
    const displayId = this.state.displayId;
    const { id, width, height } = lease.display;
    const unchanged = () =>
      this.session.lease === lease &&
      lease.display.id === id &&
      lease.display.width === width &&
      lease.display.height === height &&
      !this.state.fittedDisplay;
    try {
      const remembered = await this.api.resolution(this.scope.generation, displayId);
      if (!remembered) return;
      await this.unlockAttempt;
      if (!unchanged()) return;
      if (remembered.kind === 'fit') {
        if (!caps.viewerDisplay) return;
        const size = { width: remembered.width, height: remembered.height };
        await this.fitDisplay(size.width, size.height, true, undefined, {
          ratio: size,
          remembered: true,
        });
        return;
      }
      if (!caps.resolutionRestore) return;
      const mode = findRememberedMode(await this.resolutionModes(), remembered);
      if (!mode || mode.current || !unchanged()) return;
      await this.fitDisplay(mode.width, mode.height, true, mode.id, { remembered: true });
    } catch {
    }
  }
  private async heartbeat(): Promise<void> {
    if (!this.scope.active || this.disposed || this.state.closing) return;
    if (!this.session.lease) {
      if (!this.state.error && Date.now() >= this.retryAt) void this.connect();
      return;
    }
    const lease = this.session.lease;
    const leaseId = lease.lease;
    if (this.heartbeatBusy === leaseId) return;
    this.heartbeatBusy = leaseId;
    const sample = this.heartbeats.add({ requestedAt: Date.now() });
    const epoch = this.epoch;
    try {
      const result = await this.session.heartbeat();
      sample.settledAt = Date.now();
      sample.result = result.controlling ? 'controlling' : 'view-only';
      if (epoch === this.epoch) {
        const shape = lease.screen ? liveScreenShape(result.shape) : null;
        if (shape && this.session.lease === lease) this.applyScreenShape(lease, shape);
        if (!result.controlling && !this.opening && !this.state.controlPending)
          this.fail(new Error('DESKTOP_VIEW_ONLY'), 'heartbeat');
        else this.syncControl();
      }
    } catch (error) {
      sample.settledAt = Date.now();
      sample.result = desktopDiagnosticCode(error);
      if (epoch === this.epoch && !(error instanceof Error && error.message === 'INVOKE_TIMEOUT'))
        this.fail(error, 'heartbeat');
    } finally {
      if (this.heartbeatBusy === leaseId) this.heartbeatBusy = null;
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
    try {
      const result = await this.request<{ jpeg: string | null; cursor?: unknown }>({
        op: 'frame',
        lease: lease.lease,
        cursorOverlay: this.state.caps?.cursorOverlay === true,
      });
      if (
        this.session.lease === lease &&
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
          jpeg: result.jpeg,
          ...('cursor' in result ? { cursor: result.cursor } : {}),
        });
      }
    } catch (error) {
      if (this.streaming && error instanceof Error && error.message === 'INVOKE_TIMEOUT') return;
      if (this.session.lease === lease) this.fail(error, 'frame');
    } finally {
      if (this.frameBusy === lease.lease) this.frameBusy = null;
    }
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
      case 'scaleMode':
        if (message.mode === 'fit' || message.mode === 'actual' || message.mode === 'custom')
          this.publish({ scaleMode: message.mode });
        break;
      case 'streaming': {
        if (!this.media.streaming(message.attemptId)) break;
        const now = Date.now();
        this.streaming = true;
        this.streamingStartedAt = now;
        this.rttSamples = [];
        this.lossSamples = [];
        this.selectedKind = 'none';
        this.selectedTransport = null;
        this.lastLoggedRoute = null;
        const verification = this.pendingVerification;
        this.pendingVerification = null;
        this.degradation.onStreamingStarted(
          now,
          this.media.activeNodeId,
          verification ?? undefined,
        );
        this.emitIceTelemetry({
          event: 'connected',
          nodeId: this.media.activeNodeId ?? null,
          connectMs: this.attemptStartedAt > 0 ? Math.max(0, now - this.attemptStartedAt) : null,
          estRttMs: this.lastEstRttMs,
        });
        this.publish({ transport: 'video', latency: null, videoQuality: null });
        this.present('live');
        void this.syncHidden();
        break;
      }
      case 'framePresented':
        if (this.streaming) break;
        this.publish({ transport: 'screenshots', latency: null, videoQuality: null });
        this.present('compatibility');
        break;
      case 'fallback':
        if (!this.media.fallback(message)) break;
        if (this.streaming && this.streamingStartedAt > 0) {
          this.emitSessionEndedTelemetry();
        }
        this.mediaChanging = false;
        this.streaming = false;
        this.streamingStartedAt = 0;
        this.pendingVerification = null;
        this.degradation.onStreamingStopped();
        this.lastLoggedRoute = null;
        this.abandonChannelRequests();
        this.publish({ transport: 'screenshots', status: 'compatibility', latency: null, videoQuality: null });
        this.applySettings();
        break;
      case 'channelRequestState':
        if (typeof message.id === 'string' && message.sent !== true)
          this.channelRequests.get(message.id)?.settle({ kind: 'relay' });
        break;
      case 'channelReply': {
        const reply = parseRemoteDesktopChannelReply({ ...message, type: 'reply' });
        const pending = reply && this.channelRequests.get(reply.id);
        if (!reply || !pending) break;
        if (reply.ok) pending.settle({ kind: 'result', value: reply.result });
        else
          pending.settle(
            reply.error === 'DESKTOP_CHANNEL_UNSUPPORTED' ||
              reply.error === 'DESKTOP_CHANNEL_BUSY' ||
              (reply.error === 'DESKTOP_REPLY_TOO_LARGE' &&
                (pending.op === 'displayModes' || pending.op === 'clipboardVersion'))
              ? { kind: 'relay' }
              : { kind: 'error', code: reply.error },
          );
        break;
      }
      case 'reconnecting':
        if (message.attemptId !== undefined && !this.media.matches(message.attemptId)) break;
        this.publish({ status: 'reconnecting', videoQuality: null });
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
        const videoQuality = this.mediaChanging ? null : readVideoReceiveQuality(message);
        const receiveRate =
          typeof message.bytesPerSecond === 'number' &&
          Number.isFinite(message.bytesPerSecond) &&
          message.bytesPerSecond >= 0
            ? message.bytesPerSecond
            : null;
        const now = Date.now();
        if (route?.localType) {
          this.selectedKind = route.localType as DesktopIceTelemetryKind;
        } else if (transport === 'relay') {
          this.selectedKind = 'relay';
        }
        const proto = route?.relayProtocol ?? route?.protocol ?? null;
        if (proto === 'udp' || proto === 'tcp' || proto === 'tls') {
          this.selectedTransport = proto;
        }
        if (latency !== null) {
          this.rttSamples.push(latency);
          if (this.rttSamples.length > 60) this.rttSamples.shift();
        }
        if (videoQuality?.packetLossPercent !== null && videoQuality?.packetLossPercent !== undefined) {
          this.lossSamples.push(videoQuality.packetLossPercent);
          if (this.lossSamples.length > 60) this.lossSamples.shift();
        }
        this.publish({
          transport,
          videoQuality,
          receiveRate,
          latency,
        });
        this.statsAt = now;
        if (!this.mediaChanging && !this.rerouting) {
          const decision = this.degradation.onSample(
            {
              at: now,
              transport,
              latencyMs: latency,
              packetLossPercent: videoQuality?.packetLossPercent ?? null,
              bytesPerSecond: receiveRate,
            },
            {
              routePreference: this.state.preferences.connectionRoute,
              visible: !this.hidden,
              online: typeof navigator === 'undefined' || navigator.onLine !== false,
            },
          );
          if (decision.action !== 'none') {
            void this.handleDegradationDecision(decision);
          }
        }
        break;
      }
      case 'inputOverflow':
        this.fail(new Error('DESKTOP_INPUT_UNAVAILABLE'), 'input-overflow');
        break;
      case 'clipboardIntent':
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
        void this.request({
          op: 'input',
          lease: lease.lease,
          sequence: message.sequence as number,
          events: message.events,
        })
          .catch((error) => {
            if (
              this.session.lease === lease &&
              (this.scope.target?.handoff ||
                !(error instanceof Error && error.message === 'INVOKE_TIMEOUT'))
            )
              this.fail(error, 'input');
          })
          .finally(() => {
            if (this.session.lease === lease)
              this.runtime.receive({ type: 'ack', epoch: lease.lease, sequence: message.sequence });
          });
        break;
    }
  }
  private async selectDynamicIcePlan(
    route: RemoteDesktopConnectionRoute,
  ): Promise<DynamicDesktopIcePlan | null> {
    if (!this.api.iceProbes) return null;
    const generation = this.scope.generation;
    const snapshot = await this.api
      .iceProbes(generation, { maxWaitMs: 600 })
      .catch(() => null);
    if (!snapshot || !snapshot.catalog.nodes.length || this.disposed) return null;
    if (snapshot.networkGeneration !== this.probeNetworkGeneration) {
      this.probeNetworkGeneration = snapshot.networkGeneration;
      this.iceBackoff.resetForNetworkChange();
      this.degradation.resetForNetworkChange();
    }
    this.proxiedHint = snapshot.proxiedHint;
    const ranked = rankDesktopIceNodes({
      catalog: snapshot.catalog,
      viewerProbes: snapshot.report.nodes,
      viewerHttpsOnly: false,
      hostProbes: this.hostIceProbes,
      backoff: this.iceBackoff,
    });
    if (!ranked.candidateIds.length) return null;
    const best = ranked.ranked[0];
    const rttV = extractDesktopIceProbeRttMs(best?.viewerProbe);
    const rttH = extractDesktopIceProbeRttMs(best?.hostProbe);
    this.lastEstRttMs =
      rttV !== null && rttH !== null ? rttV + rttH : (rttV ?? null);
    const initialPolicy =
      route === 'relay'
        ? 'relay'
        : route === 'auto'
          ? ranked.initialAutoRoute
          : 'all';
    log.info('remote-desktop dynamic ice selection', {
      nodeCount: snapshot.catalog.nodes.length,
      topNodeIds: ranked.candidateIds,
      initialPolicy,
      usedHostProbes: ranked.usedHostProbes,
      clearedBackoff: ranked.clearedBackoff,
      proxiedHint: snapshot.proxiedHint,
    });
    return {
      queue: ranked.candidateIds,
      initialPolicy,
    };
  }
  private async handleDegradationDecision(
    decision: Exclude<DesktopDegradationDecision, { action: 'none' }>,
  ): Promise<void> {
    const lease = this.session.lease;
    const caps = this.state.caps;
    if (
      this.rerouting ||
      this.disposed ||
      !lease ||
      !caps?.iceNodeSelection ||
      !this.api.iceProbes
    )
      return;
    this.rerouting = true;
    const leaseId = lease.lease;
    const generation = this.scope.generation;
    const routePref = this.state.preferences.connectionRoute;
    try {
      const now = Date.now();
      if (decision.action === 'rollback') {
        this.iceBackoff.recordFailure(decision.failedNodeId, now);
      } else if (
        decision.snapshot.transport === 'direct' &&
        routePref === 'auto'
      ) {
        this.iceBackoff.recordDirectDegraded(now);
      }

      const [viewerSnapshot, hostReply] = await Promise.all([
        this.api
          .iceProbes(generation, { refresh: true, maxWaitMs: 1_000 })
          .catch(() => null),
        new Promise<unknown>((resolve) => {
          const timer = setTimeout(() => resolve(null), 1_000);
          void this.request<{ iceProbes?: unknown }>({
            op: 'iceProbes',
            lease: leaseId,
            refresh: true,
          })
            .then((reply) => {
              clearTimeout(timer);
              resolve(reply);
            })
            .catch(() => {
              clearTimeout(timer);
              resolve(null);
            });
        }),
      ]);

      if (
        this.disposed ||
        this.session.lease?.lease !== leaseId ||
        this.scope.generation !== generation ||
        !viewerSnapshot ||
        !viewerSnapshot.catalog.nodes.length
      )
        return;

      if (viewerSnapshot.networkGeneration !== this.probeNetworkGeneration) {
        this.probeNetworkGeneration = viewerSnapshot.networkGeneration;
        this.iceBackoff.resetForNetworkChange();
        this.degradation.resetForNetworkChange();
      }
      this.proxiedHint = viewerSnapshot.proxiedHint;
      const freshHostProbes = parseRemoteDesktopIceProbeReport(
        (hostReply as { iceProbes?: unknown } | null)?.iceProbes,
      );
      if (freshHostProbes) this.hostIceProbes = freshHostProbes;

      const ranked = rankDesktopIceNodes({
        catalog: viewerSnapshot.catalog,
        viewerProbes: viewerSnapshot.report.nodes,
        viewerHttpsOnly: false,
        hostProbes: this.hostIceProbes,
        backoff: this.iceBackoff,
      });
      if (!ranked.ranked.length) {
        this.degradation.recordCooldown(Date.now());
        return;
      }

      let nextQueue: string[] = [];
      let prevNodeId: string | null = null;
      if (
        decision.action === 'reroute' &&
        decision.snapshot.transport === 'direct' &&
        routePref === 'auto'
      ) {
        nextQueue = ranked.candidateIds;
      } else {
        const currentId =
          decision.action === 'rollback'
            ? decision.failedNodeId
            : decision.snapshot.nodeId;
        prevNodeId = currentId ?? null;
        const alternatives = ranked.ranked.filter((item) => item.id !== currentId);
        const bestAlt = alternatives[0];
        if (!bestAlt) {
          this.degradation.recordCooldown(Date.now());
          return;
        }
        if (decision.action === 'reroute') {
          const currentRanked = ranked.ranked.find((item) => item.id === currentId);
          const shouldSwitch = shouldSwitchRelayNode({
            currentScore: currentRanked?.baseScore ?? Number.POSITIVE_INFINITY,
            candidateScore: bestAlt.baseScore,
            currentLossPct: decision.snapshot.avgLossPct,
            candidateZeroLoss: bestAlt.zeroObservedLoss,
          });
          if (!shouldSwitch) {
            this.degradation.recordCooldown(Date.now());
            return;
          }
        }
        nextQueue = alternatives.slice(0, 3).map((item) => item.id);
      }
      if (!nextQueue.length) return;

      const rerouteNow = Date.now();
      this.degradation.recordReroute(rerouteNow);
      this.pendingVerification =
        decision.action === 'reroute'
          ? { candidateNodeId: nextQueue[0]!, previous: decision.snapshot }
          : null;
      this.media.setDynamicPlan(leaseId, routePref, nextQueue, 'relay');
      this.emitIceTelemetry({
        event: 'rerouted',
        nodeId: nextQueue[0] ?? null,
        prevNodeId,
        switchReason: decision.reason,
      });
      log.info('remote-desktop auto reroute', {
        action: decision.action,
        reason: decision.reason,
        prevNodeId,
        nextNodeId: nextQueue[0] ?? null,
      });
      this.pendingSettings = true;
      if (this.settingsTimer) clearTimeout(this.settingsTimer);
      this.settingsTimer = setTimeout(() => {
        this.settingsTimer = null;
        this.applySettings();
      }, 0);
    } finally {
      this.rerouting = false;
    }
  }
  private emitSessionEndedTelemetry(): void {
    const durationSec =
      this.streamingStartedAt > 0
        ? Math.max(0, Math.round((Date.now() - this.streamingStartedAt) / 1000))
        : null;
    const sortedRtt = [...this.rttSamples].sort((a, b) => a - b);
    const p50RttMs = sortedRtt.length
      ? sortedRtt[Math.floor(sortedRtt.length * 0.5)]!
      : null;
    const p95RttMs = sortedRtt.length
      ? sortedRtt[Math.min(sortedRtt.length - 1, Math.floor(sortedRtt.length * 0.95))]!
      : null;
    const lossPct = this.lossSamples.length
      ? this.lossSamples.reduce((a, b) => a + b, 0) / this.lossSamples.length
      : null;
    this.emitIceTelemetry({
      event: 'session-ended',
      nodeId: this.media.activeNodeId ?? null,
      durationSec,
      p50RttMs,
      p95RttMs,
      lossPct,
    });
  }
  private emitIceTelemetry(
    patch: Partial<DesktopIceTelemetryEvent> & Pick<DesktopIceTelemetryEvent, 'event'>,
  ): void {
    if (!this.api.iceTelemetry || this.disposed) return;
    const payload: DesktopIceTelemetryEvent = {
      v: 1,
      event: patch.event,
      platform: 'desktop',
      routePref: this.state.preferences.connectionRoute,
      nodeId: patch.nodeId ?? null,
      selectedKind: patch.selectedKind ?? this.selectedKind,
      transport: patch.transport ?? this.selectedTransport,
      connectMs: patch.connectMs ?? null,
      durationSec: patch.durationSec ?? null,
      estRttMs: patch.estRttMs ?? this.lastEstRttMs,
      p50RttMs: patch.p50RttMs ?? null,
      p95RttMs: patch.p95RttMs ?? null,
      lossPct: patch.lossPct ?? null,
      failReason: patch.failReason ?? null,
      switchReason: patch.switchReason ?? null,
      prevNodeId: patch.prevNodeId ?? null,
      proxiedHint: this.proxiedHint,
    };
    void this.api.iceTelemetry(this.scope.generation, payload).catch(() => {});
  }
  private clipboardIntent(action: 'copy' | 'paste', pasteId?: unknown): void {
    if (this.scope.target?.handoff) {
      if (action !== 'paste' || !Number.isSafeInteger(pasteId)) return;
      const epoch = this.epoch;
      const attempt = ++this.pasteAttempt;
      if (this.state.pasteFailure) this.publish({ pasteFailure: null });
      void this.transferClipboard('paste', false).catch((error: unknown) => {
        const code = error instanceof Error ? error.message : '';
        if (epoch !== this.epoch || this.disposed) return;
        if (code === 'INVOKE_TIMEOUT') {
          this.fail(error, 'input');
          return;
        }
        if (code !== 'DESKTOP_STOPPED' && attempt === this.pasteAttempt)
          this.publish({ pasteFailure: { code, attempt } });
      }).finally(() => {
        if (epoch === this.epoch && !this.disposed)
          this.runtime.receive({ type: 'hostPasteDone', pasteId });
      });
      return;
    }
    const wanted =
      this.state.preferences.clipboardSync && this.state.controlling && !!this.api.clipboardSync;
    if (action === 'copy') {
      if (!wanted) return;
      if (this.copyTimer) clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => {
        this.copyTimer = null;
        void this.syncClipboard();
      }, CLIPBOARD_COPY_DELAY_MS);
      return;
    }
    const epoch = this.epoch,
      wait = ++this.pasteWait;
    const release = () => {
      if (!this.disposed && epoch === this.epoch && wait === this.pasteWait)
        this.runtime.receive({ type: 'inputGate' });
    };
    if (!wanted) {
      release();
      return;
    }
    if (!this.pasteSync) {
      const pending: Promise<void> = this.syncClipboard().finally(() => {
        if (this.pasteSync === pending) this.pasteSync = null;
      });
      this.pasteSync = pending;
    }
    void Promise.race([
      this.pasteSync,
      new Promise<void>((resolve) => setTimeout(resolve, CLIPBOARD_PASTE_WAIT_MS)),
    ]).then(release, release);
  }
  private async syncClipboard(): Promise<void> {
    if (!this.state.ready || this.state.closing || !this.api.clipboardSync) return;
    const epoch = this.epoch;
    try {
      const safety = await this.api.clipboardSync(this.scope.generation);
      if (epoch === this.epoch && !this.disposed) this.publish({ safety });
    } catch {
    }
  }
  private present(status: string): void {
    if (status === 'live') this.mediaChanging = false;
    this.retryDelay = 1000;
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
  }
  dispose(): void {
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
