import type {
  RemoteDesktopCapabilities,
  RemoteDesktopDisplayMode,
  RemoteDesktopLease,
  RemoteDesktopRequest,
} from "./remoteDesktop.js";

// Whole foreground connection/recovery budget, including retries and first frame.
export const REMOTE_DESKTOP_CONNECTION_TIMEOUT_MS = 60_000;

export type DesktopViewerRequest = <T>(
  request: RemoteDesktopRequest,
  beforeSend?: () => void,
) => Promise<T>;

/** Local lifecycle callbacks do not change the remote wire protocol. */
interface ViewerConnectOptions {
  displayId?: string;
  resume?: boolean;
  takeover?: boolean;
  isCurrent: () => boolean;
  /** Ask a host advertising `autoControl` to grant control with the lease. */
  control?: boolean;
  /**
   * Open a 代输入 live view of the window this pending request is about. Needs a
   * host advertising `handoffWindow`; the reported caps keep only what applies
   * to a single window.
   */
  handoff?: string;
  /**
   * Open a plugin live screen from the host's `screens` list. Needs a host
   * advertising `liveScreens`; the reported caps keep only what applies to it.
   */
  screen?: { plugin: string; id: string; pluginIdentity?: string };
  onCapabilities?: (caps: RemoteDesktopCapabilities) => void | Promise<void>;
  onStart?: () => void;
}

/** Viewer-side lease ownership, shared by native Mobile and the Desktop window.
 * A viewer never owns the shared Device Link: stop releases only its own lease.
 */
export class RemoteDesktopViewerSession {
  private generation = 0;
  private active: RemoteDesktopLease | null = null;
  private controlPending: Promise<unknown> | null = null;
  private controlGeneration = 0;
  private releaseUnconfirmed = false;
  private lifecycle: Promise<void> | null = null;
  private starting: { lockScreen: boolean } | null = null;
  constructor(private readonly request: DesktopViewerRequest) {}

  get lease(): RemoteDesktopLease | null {
    return this.active;
  }

  connect(
    options: ViewerConnectOptions,
  ): Promise<{ caps: RemoteDesktopCapabilities; lease: RemoteDesktopLease }> {
    const generation = ++this.generation;
    return this.serialize(() => this.startConnection(generation, options));
  }

  /** A cancelled start must finish retiring its lease before this viewer starts again. */
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    let pending: Promise<T>;
    try {
      // Idle teardown dispatches immediately, preserving Mobile's exit-lock ordering.
      pending = this.lifecycle ? this.lifecycle.then(operation) : operation();
    } catch (error) {
      return Promise.reject(error);
    }
    const settled = () => {
      if (this.lifecycle === tail) this.lifecycle = null;
    };
    const tail = pending.then(settled, settled);
    this.lifecycle = tail;
    return pending;
  }

  private async startConnection(
    generation: number,
    options: ViewerConnectOptions,
  ): Promise<{ caps: RemoteDesktopCapabilities; lease: RemoteDesktopLease }> {
    const check = () => {
      if (generation !== this.generation || !options.isCurrent())
        throw new Error("DESKTOP_VIDEO_STOPPED");
    };
    check();
    let caps = await this.request<RemoteDesktopCapabilities>(
      { op: "capabilities" },
      check,
    );
    check();
    if (caps?.version !== 1) throw new Error("CHANNEL_NOT_ALLOWED");
    if (!caps.enabled) throw new Error("DESKTOP_DISABLED");
    if (options.resume && !caps.automaticReconnect)
      throw new Error("CHANNEL_NOT_ALLOWED");
    if (options.handoff !== undefined) {
      if (!caps.handoffWindow) throw new Error("CHANNEL_NOT_ALLOWED");
      caps = handoffWindowCapabilities(caps);
    }
    if (options.screen !== undefined) {
      if (!caps.liveScreens || options.handoff !== undefined)
        throw new Error("CHANNEL_NOT_ALLOWED");
      caps = liveScreenCapabilities(caps);
    }
    await options.onCapabilities?.(caps);
    check();
    const display = options.screen
      ? { id: "live-screen" }
      : (caps.displays.find((d) => d.id === options.displayId) ??
        caps.displays[0]);
    if (!display) throw new Error("DESKTOP_DISPLAY_MISSING");
    options.onStart?.();
    const starting = { lockScreen: false };
    this.starting = starting;
    let lease: RemoteDesktopLease;
    try {
      lease = await this.request<RemoteDesktopLease>(
        {
          op: "start",
          displayId: display.id,
          ...(options.takeover && caps.connectionTakeover
            ? { takeover: true }
            : options.resume
              ? { resume: true }
              : {}),
          ...(options.control && caps.autoControl && caps.canControl
            ? { control: true }
            : {}),
          ...(options.handoff !== undefined
            ? { handoff: options.handoff }
            : {}),
          ...(options.screen
            ? {
                screen: {
                  plugin: options.screen.plugin,
                  ...(options.screen.pluginIdentity === undefined ? {} : {pluginIdentity:options.screen.pluginIdentity}),
                  id: options.screen.id,
                },
              }
            : {}),
        },
        check,
      );
    } finally {
      if (this.starting === starting) this.starting = null;
    }
    if (generation !== this.generation || !options.isCurrent()) {
      await this.request({
        op: "stop",
        lease: lease.lease,
        ...(starting.lockScreen && !options.handoff && !options.screen
          ? { lockScreen: true }
          : {}),
      }).catch(() => {});
      throw new Error("DESKTOP_VIDEO_STOPPED");
    }
    // A window view that came back as a whole display is not what was asked for.
    if (
      options.handoff !== undefined &&
      typeof lease.window?.app !== "string"
    ) {
      await this.request({ op: "stop", lease: lease.lease }).catch(() => {});
      throw new Error("INVALID_RESPONSE");
    }
    // Likewise a live screen must come back as that screen, never as the desktop.
    if (
      options.screen &&
      (lease.screen?.plugin !== options.screen.plugin ||
        lease.screen.id !== options.screen.id ||
        (options.screen.pluginIdentity !== undefined && lease.screen.pluginIdentity !== options.screen.pluginIdentity))
    ) {
      await this.request({ op: "stop", lease: lease.lease }).catch(() => {});
      throw new Error("INVALID_RESPONSE");
    }
    // Only a confirmed grant counts; older hosts always start view only.
    lease.controlling = lease.controlling === true;
    this.active = lease;
    return { caps, lease };
  }

  async control(enabled: boolean): Promise<{ controlling: boolean }> {
    const lease = this.active;
    if (!lease) throw new Error("DESKTOP_LEASE_EXPIRED");
    if (this.controlPending) throw new Error("DESKTOP_INPUT_BUSY");
    if (enabled && this.releaseUnconfirmed)
      throw new Error("DESKTOP_INPUT_BUSY");
    this.controlGeneration++;
    if (!enabled) this.releaseUnconfirmed = true;
    const check = () => {
      if (this.active !== lease) throw new Error("DESKTOP_LEASE_EXPIRED");
    };
    const operation = this.request<{ controlling: boolean }>(
      { op: "control", lease: lease.lease, enabled },
      check,
    );
    this.controlPending = operation;
    try {
      const result = await operation;
      check();
      lease.controlling = result.controlling === true;
      if (!lease.controlling) this.releaseUnconfirmed = false;
      return { controlling: lease.controlling };
    } finally {
      if (this.controlPending === operation) this.controlPending = null;
    }
  }

  /** `shape` is a live screen's upright size as the host sent it, unchecked. */
  async heartbeat(): Promise<{ controlling: boolean; shape?: unknown }> {
    const lease = this.active;
    if (!lease) throw new Error("DESKTOP_LEASE_EXPIRED");
    const pendingAtStart = this.controlPending;
    const controlGeneration = this.controlGeneration;
    const result = await this.request<{
      controlling: boolean;
      shape?: unknown;
    }>({
      op: "heartbeat",
      lease: lease.lease,
    });
    if (this.active !== lease) throw new Error("DESKTOP_LEASE_EXPIRED");
    // Older/malformed heartbeats without a control projection are not evidence
    // that the host revoked control. Preserve the last confirmed state.
    if (!result || typeof result.controlling !== "boolean")
      return { controlling: lease.controlling };
    // A heartbeat sent before a control transition cannot acknowledge that transition.
    if (
      !pendingAtStart &&
      !this.controlPending &&
      controlGeneration === this.controlGeneration
    ) {
      lease.controlling = result.controlling === true;
      if (!lease.controlling) this.releaseUnconfirmed = false;
      else if (this.releaseUnconfirmed) {
        await this.control(false);
      }
    }
    return {
      controlling: lease.controlling,
      ...(result.shape === undefined ? {} : { shape: result.shape }),
    };
  }

  /**
   * Keep the lease and input sequence, replacing only its display geometry.
   * With `keepVideo`, a host advertising `liveDisplaySwitch` may also keep the
   * current video stream; the result then carries `videoKept: true`. With
   * `control`, a host advertising `autoControl` grants control in the same
   * request; otherwise the lease returns view only, as before.
   */
  async fitDisplay(
    width: number,
    height: number,
    restore = false,
    modeId?: string,
    keepVideo = false,
    control = false,
  ): Promise<RemoteDesktopLease> {
    const lease = this.active;
    if (!lease?.controlling) throw new Error("DESKTOP_VIEW_ONLY");
    if (this.controlPending) throw new Error("DESKTOP_INPUT_BUSY");
    this.controlGeneration++;
    const check = () => {
      if (this.active !== lease) throw new Error("DESKTOP_LEASE_EXPIRED");
    };
    const operation = this.request<RemoteDesktopLease>(
      modeId
        ? {
            op: "resolution",
            lease: lease.lease,
            modeId,
            temporary: true,
            ...(keepVideo ? { keepVideo: true } : {}),
            ...(control ? { control: true } : {}),
          }
        : restore
          ? {
              op: "restoreViewerDisplay",
              lease: lease.lease,
              ...(keepVideo ? { keepVideo: true } : {}),
              ...(control ? { control: true } : {}),
            }
          : {
              op: "viewerDisplay",
              lease: lease.lease,
              width,
              height,
              ...(keepVideo ? { keepVideo: true } : {}),
              ...(control ? { control: true } : {}),
            },
      check,
    );
    this.controlPending = operation;
    try {
      const result = await operation;
      check();
      const adjustedViewerDisplay =
        !modeId &&
        !restore &&
        result.viewerDisplayRequest?.width === width &&
        result.viewerDisplayRequest?.height === height &&
        Number.isSafeInteger(result.display?.width) &&
        result.display.width > 0 &&
        result.display.width <= 4096 &&
        Number.isSafeInteger(result.display?.height) &&
        result.display.height > 0 &&
        result.display.height <= 4096 &&
        Math.abs(
          result.display.width * height - result.display.height * width,
        ) <= Math.max(width, height);
      if (
        result.lease !== lease.lease ||
        typeof result.display?.id !== "string" ||
        result.display.id.length === 0 ||
        (!restore &&
          !adjustedViewerDisplay &&
          (result.display.width !== width ||
            result.display.height !== height)) ||
        !Number.isFinite(result.display.width) ||
        result.display.width <= 0 ||
        !Number.isFinite(result.display.height) ||
        result.display.height <= 0 ||
        // Control comes back only when it was asked for.
        (control
          ? typeof result.controlling !== "boolean"
          : result.controlling !== false)
      )
        throw new Error("INVALID_RESPONSE");
      lease.display = result.display;
      lease.controlling = control && result.controlling === true;
      return keepVideo && result.videoKept === true
        ? { ...lease, videoKept: true }
        : lease;
    } finally {
      if (this.controlPending === operation) this.controlPending = null;
    }
  }

  /** A protected transient retry leaves the bounded host lease running, so its
   * idle deadline survives. The next start must resume; absent recovery, the
   * host's heartbeat expiry locks it. Explicit exits always send stop. */
  stop(lockScreen = false, preserveLease = false): Promise<unknown> {
    this.generation++;
    if (this.starting && lockScreen) this.starting.lockScreen = true;
    const lease = this.active;
    this.active = null;
    this.controlPending = null;
    this.controlGeneration++;
    this.releaseUnconfirmed = false;
    return this.serialize(() =>
      lease && (!preserveLease || lockScreen)
        ? this.request({
            op: "stop",
            lease: lease.lease,
            ...(lockScreen ? { lockScreen: true } : {}),
          })
        : Promise.resolve(),
    );
  }
}

/**
 * What a 代输入 window view may use. Everything that reaches past the one window —
 * display modes, whole-system audio, the clipboard, privacy screen, window and
 * workspace actions, locking — is left out, so the viewer hides those controls;
 * the host refuses them for a window lease either way.
 */
export function handoffWindowCapabilities(
  caps: RemoteDesktopCapabilities,
): RemoteDesktopCapabilities {
  return {
    version: caps.version,
    enabled: caps.enabled,
    canControl: caps.canControl,
    platform: caps.platform,
    displays: caps.displays,
    ...(caps.permissions ? { permissions: caps.permissions } : {}),
    ...(caps.automaticReconnect ? { automaticReconnect: true } : {}),
    ...(caps.videoSettings ? { videoSettings: true } : {}),
    ...(caps.trickleIce ? { trickleIce: true } : {}),
    ...(caps.iceRegion === true && caps.trickleIce === true ? { iceRegion: true } : {}),
    ...(caps.iceTransportPolicy === true ? { iceTransportPolicy: true } : {}),
    ...(caps.channelRequests ? { channelRequests: true } : {}),
    ...(caps.autoControl ? { autoControl: true } : {}),
    ...(caps.backgroundViewing ? { backgroundViewing: true } : {}),
    ...(caps.cursorOverlay ? { cursorOverlay: true } : {}),
    ...(caps.viewerHidden ? { viewerHidden: true } : {}),
    handoffWindow: true,
  };
}

/**
 * What a plugin live screen may use: video, input to the plugin and the
 * connection features. Nothing that acts on the desktop itself; input needs no
 * desktop permission, so control is always possible.
 */
export function liveScreenCapabilities(
  caps: RemoteDesktopCapabilities,
): RemoteDesktopCapabilities {
  return {
    version: caps.version,
    enabled: caps.enabled,
    canControl: true,
    platform: caps.platform,
    displays: [],
    ...(caps.automaticReconnect ? { automaticReconnect: true } : {}),
    ...(caps.connectionTakeover ? { connectionTakeover: true } : {}),
    ...(caps.videoSettings ? { videoSettings: true } : {}),
    ...(caps.trickleIce ? { trickleIce: true } : {}),
    ...(caps.iceRegion === true && caps.trickleIce === true ? { iceRegion: true } : {}),
    ...(caps.iceTransportPolicy === true ? { iceTransportPolicy: true } : {}),
    ...(caps.channelRequests ? { channelRequests: true } : {}),
    ...(caps.autoControl ? { autoControl: true } : {}),
    ...(caps.backgroundViewing ? { backgroundViewing: true } : {}),
    ...(caps.viewerHidden ? { viewerHidden: true } : {}),
    liveScreens: true,
  };
}

/** Layout points determine the ratio; cap the long edge instead of sending phone DPR pixels. */
export function viewerDisplaySize(
  width: number,
  height: number,
  longEdge = 1920,
): { width: number; height: number } | null {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  )
    return null;
  const scale = longEdge / Math.max(width, height);
  const result = {
    width: Math.round((width * scale) / 2) * 2,
    height: Math.round((height * scale) / 2) * 2,
  };
  return Math.min(result.width, result.height) >= 320 ? result : null;
}

type DisplaySize = { width: number; height: number };

/** Resize the fitted desktop without offering modes from the physical monitor. */
export function fittedDisplayModes(
  fitted: DisplaySize,
  current: DisplaySize,
): RemoteDesktopDisplayMode[] {
  const modes = new Map<string, RemoteDesktopDisplayMode>();
  const add = ({ width, height }: DisplaySize) => {
    if (
      ![width, height].every(
        (size) => Number.isInteger(size) && size >= 320 && size <= 2560,
      )
    )
      return;
    const id = `fitted:${width}x${height}`;
    modes.set(id, {
      id,
      width,
      height,
      current: width === current.width && height === current.height,
    });
  };
  for (const edge of [960, 1280, 1600, 1920, 2560]) {
    const scale = edge / Math.max(fitted.width, fitted.height);
    add({
      width: Math.round((fitted.width * scale) / 2) * 2,
      height: Math.round((fitted.height * scale) / 2) * 2,
    });
  }
  add(current);
  return [...modes.values()].sort((a, b) => a.width - b.width);
}

/** Mode IDs may change after OS or monitor updates; fall back to the same size. */
export function findRememberedMode(
  modes: RemoteDesktopDisplayMode[],
  remembered: { modeId: string } & DisplaySize,
): RemoteDesktopDisplayMode | undefined {
  const sameSize = (mode: RemoteDesktopDisplayMode) =>
    mode.width === remembered.width && mode.height === remembered.height;
  return (
    modes.find((mode) => mode.id === remembered.modeId && sameSize(mode)) ??
    modes.find(sameSize)
  );
}

/** Only transient connection errors may restart a viewer. Explicit stop wins. */
export function remoteDesktopFailureKey(code: string): string | null {
  if (/DESKTOP_INPUT_UNSUPPORTED/.test(code)) return "inputUnsupported";
  if (/DESKTOP_IDLE_TIMEOUT/.test(code)) return "idleDisconnected";
  if (/DESKTOP_CONNECTION_TIMEOUT/.test(code)) return "connectionTimeout";
  if (/ACCESS_REVOKED/.test(code)) return "accessRevoked";
  if (/REMOTE_DISABLED/.test(code)) return "remoteDisabled";
  if (/DESKTOP_BUSY/.test(code)) return "connectionBusy";
  // A device screen whose device was shut down or removed: retrying cannot help.
  if (/DESKTOP_SCREEN_NOT_(RUNNING|FOUND)/.test(code))
    return "screenNotRunning";
  if (/DESKTOP_HANDOFF_ENDED/.test(code)) return "handoffEnded";
  if (/DESKTOP_HANDOFF_(UNAVAILABLE|WINDOW_ONLY)/.test(code))
    return "handoffUnavailable";
  if (/CHANNEL_NOT_ALLOWED/.test(code)) return "upgrade";
  if (/DESKTOP_DISABLED/.test(code)) return "disabled";
  if (/PERMISSION|ACCESSIBILITY/.test(code)) return "permissionHint";
  if (/DESKTOP_STOPPED|DESKTOP_AUTHENTICATION_REQUIRED/.test(code))
    return "disconnected";
  return null;
}
