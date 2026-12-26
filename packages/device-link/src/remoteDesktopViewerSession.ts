import {
  desktopPermissionReady,
  distinguishDesktopDisplays,
} from "./remoteDesktop.js";
import type {
  RemoteDesktopCapabilities,
  RemoteDesktopDisplayMode,
  RemoteDesktopLease,
  RemoteDesktopRequest,
  RemoteWindowDisplay,
} from "./remoteDesktop.js";

export const REMOTE_DESKTOP_CONNECTION_TIMEOUT_MS = 60_000;
const PRIVACY_CONFIRMATION_TIMEOUT_MS = 12_000;
const PRIVACY_RETIRE_TIMEOUT_MS = 2_000;
const PRIVACY_START_UNSUPPORTED = Symbol.for(
  "cindy.remoteDesktop.privacyStartUnsupported",
);

type PrivacyStartUnsupportedError = Error & {
  [PRIVACY_START_UNSUPPORTED]?: true;
};

function createPrivacyStartUnsupportedError(): Error {
  const error = new Error(
    "DESKTOP_PRIVACY_UNAVAILABLE",
  ) as PrivacyStartUnsupportedError;
  Object.defineProperty(error, PRIVACY_START_UNSUPPORTED, {
    value: true,
    enumerable: false,
  });
  return error;
}

export function supportsRemoteDesktopPrivacyStart(
  caps: RemoteDesktopCapabilities | null | undefined,
): boolean {
  return (
    caps?.canControl === true &&
    caps.autoControl === true &&
    caps.privacyScreen === true &&
    caps.privacyScreenOnStart === true
  );
}

export function isRemoteDesktopPrivacyStartUnsupported(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as PrivacyStartUnsupportedError)[PRIVACY_START_UNSUPPORTED] === true
  );
}

async function withPrivacyDeadline<T>(
  pending: Promise<T>,
  retireLate?: (reply: T) => Promise<void>,
  timeoutMs = PRIVACY_CONFIRMATION_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (retireLate) void pending.then(retireLate).catch(() => {});
      reject(new Error("DESKTOP_PRIVACY_TIMEOUT"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([pending, deadline]);
  } catch (error) {
    const code =
      (error as { code?: unknown } | null)?.code ??
      (error instanceof Error ? error.message : error);
    if (
      code === "INVOKE_TIMEOUT" ||
      code === "REQUEST_TIMEOUT" ||
      code === "DEVICE_LINK_TIMEOUT" ||
      code === "DESKTOP_CONNECTION_TIMEOUT"
    )
      throw new Error("DESKTOP_PRIVACY_TIMEOUT");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export type DesktopViewerRequest = <T>(
  request: RemoteDesktopRequest,
  beforeSend?: () => void,
) => Promise<T>;

interface ViewerConnectOptions {
  displayId?: string;
  requireDisplay?: boolean;
  multiDisplay?: boolean;
  resume?: boolean;
  takeover?: boolean;
  isCurrent: () => boolean;
  control?: boolean;
  handoff?: string;
  screen?: { plugin: string; id: string; pluginIdentity?: string };
  onCapabilities?: (caps: RemoteDesktopCapabilities) => void | Promise<void>;
  requirePrivacy?: (caps: RemoteDesktopCapabilities) => boolean | Promise<boolean>;
  onPrivacyStart?: () => void;
  onStart?: () => void;
}

export class RemoteDesktopViewerSession {
  private generation = 0;
  private active: RemoteDesktopLease | null = null;
  private windowDisplays: Set<string> | null = null;
  private canSwitchInputSource = false;
  private switchableDisplays: Set<string> | null = null;
  private lastWindowSerial = -1;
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

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    let pending: Promise<T>;
    try {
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
      {
        op: "capabilities",
        ...(options.displayId && options.displayId.length <= 128 && !options.screen && !options.handoff
          ? { displayId: options.displayId }
          : {}),
      },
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
    const displays = distinguishDesktopDisplays(caps.displays);
    if (displays !== caps.displays) caps = { ...caps, displays };
    await options.onCapabilities?.(caps);
    check();
    const protectedStart = options.requirePrivacy
      ? await withPrivacyDeadline(Promise.resolve(options.requirePrivacy(caps)))
      : false;
    check();
    if (
      protectedStart !== false &&
      (protectedStart !== true ||
        options.control !== true ||
        !supportsRemoteDesktopPrivacyStart(caps))
    ) {
      const unsupported =
        protectedStart === true &&
        options.control === true &&
        caps.platform === "win32" &&
        caps.canControl === true &&
        caps.autoControl === true &&
        caps.privacyScreen === true &&
        caps.displays.length > 0 &&
        (!caps.permissions ||
          (desktopPermissionReady(caps.permissions.screenRecording) &&
            desktopPermissionReady(caps.permissions.accessibility))) &&
        caps.privacyScreenOnStart !== true;
      throw unsupported
        ? createPrivacyStartUnsupportedError()
        : new Error("DESKTOP_PRIVACY_UNAVAILABLE");
    }
    const display = options.screen
      ? { id: "live-screen" }
      : options.requireDisplay && options.displayId !== undefined
        ? caps.displays.find((d) => d.id === options.displayId)
        : (caps.displays.find((d) => d.id === options.displayId) ??
          caps.displays[0]);
    if (protectedStart && options.displayId !== undefined && display?.id !== options.displayId)
      throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
    if (!display) throw new Error("DESKTOP_DISPLAY_MISSING");
    if (protectedStart) options.onPrivacyStart?.();
    options.onStart?.();
    check();
    const starting = { lockScreen: false };
    this.starting = starting;
    const retire = async (reply: RemoteDesktopLease) => {
      if (
        typeof reply?.lease !== "string" ||
        !reply.lease ||
        reply.lease === this.active?.lease
      )
        return;
      try {
        await this.request({
          op: "stop",
          lease: reply.lease,
          ...(starting.lockScreen && !options.handoff && !options.screen
            ? { lockScreen: true }
            : {}),
        });
      } catch {}
    };
    let lease: RemoteDesktopLease;
    try {
      const start = this.request<RemoteDesktopLease>(
        {
          op: "start",
          displayId: display.id,
          ...(options.takeover && caps.connectionTakeover
            ? { takeover: true }
            : options.resume
              ? { resume: true }
              : {}),
          ...(options.multiDisplay && caps.multiDisplay === true && !options.handoff && !options.screen
            ? { multiDisplay: true }
            : {}),
          ...(options.control && caps.autoControl && caps.canControl
            ? { control: true }
            : {}),
          ...(protectedStart ? { privacyScreenOnStart: true as const } : {}),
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
        () => {
          check();
          if (this.starting !== starting)
            throw new Error("DESKTOP_VIDEO_STOPPED");
        },
      );
      lease = protectedStart
        ? await withPrivacyDeadline(start, retire)
        : await start;
    } finally {
      if (this.starting === starting) this.starting = null;
    }
    const cancelled = generation !== this.generation || !options.isCurrent();
    const unprotected =
      protectedStart &&
      (lease?.privacyActive !== true ||
        lease.controlling !== true ||
        lease.display?.id !== display.id ||
        !lease.lease ||
        typeof lease.lease !== "string" ||
        !!lease.window ||
        !!lease.screen);
    if (cancelled || unprotected) {
      const cleanup = retire(lease);
      if (!protectedStart) await cleanup;
      else
        await withPrivacyDeadline(
          cleanup,
          undefined,
          cancelled ? PRIVACY_CONFIRMATION_TIMEOUT_MS : PRIVACY_RETIRE_TIMEOUT_MS,
        ).catch(() => {});
      throw new Error(
        cancelled ? "DESKTOP_VIDEO_STOPPED" : "DESKTOP_PRIVACY_UNAVAILABLE",
      );
    }
    if (
      options.handoff !== undefined &&
      typeof lease.window?.app !== "string"
    ) {
      await this.request({ op: "stop", lease: lease.lease }).catch(() => {});
      throw new Error("INVALID_RESPONSE");
    }
    if (
      options.screen &&
      (lease.screen?.plugin !== options.screen.plugin ||
        lease.screen.id !== options.screen.id ||
        (options.screen.pluginIdentity !== undefined && lease.screen.pluginIdentity !== options.screen.pluginIdentity))
    ) {
      await this.request({ op: "stop", lease: lease.lease }).catch(() => {});
      throw new Error("INVALID_RESPONSE");
    }
    lease.controlling = lease.controlling === true;
    this.active = lease;
    const displayIds = !lease.window && !lease.screen
      ? new Set(caps.displays.map((display) => display.id))
      : null;
    this.windowDisplays = caps.windowDisplay === true ? displayIds : null;
    this.switchableDisplays =
      !lease.privacyActive &&
      (caps.windowDisplay === true || caps.multiDisplay === true)
        ? displayIds
        : null;
    this.canSwitchInputSource = caps.switchInputSource === true && !lease.screen;
    this.lastWindowSerial = -1;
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

  async heartbeat(): Promise<{ controlling: boolean; shape?: unknown; windowDisplay?: unknown }> {
    const lease = this.active;
    if (!lease) throw new Error("DESKTOP_LEASE_EXPIRED");
    const pendingAtStart = this.controlPending;
    const controlGeneration = this.controlGeneration;
    const result = await this.request<{
      controlling: boolean;
      shape?: unknown;
      windowDisplay?: unknown;
    }>({
      op: "heartbeat",
      lease: lease.lease,
    });
    if (this.active !== lease) throw new Error("DESKTOP_LEASE_EXPIRED");
    if (!result || typeof result.controlling !== "boolean")
      return { controlling: lease.controlling };
    const currentControl =
      !pendingAtStart &&
      !this.controlPending &&
      controlGeneration === this.controlGeneration;
    if (currentControl) {
      lease.controlling = result.controlling === true;
      if (!lease.controlling) this.releaseUnconfirmed = false;
      else if (this.releaseUnconfirmed) {
        await this.control(false);
      }
    }
    return {
      controlling: lease.controlling,
      ...(result.shape === undefined ? {} : { shape: result.shape }),
      ...(currentControl && lease.controlling && result.windowDisplay
        ? { windowDisplay: result.windowDisplay }
        : {}),
    };
  }

  takeWindowDisplay(raw: unknown): RemoteWindowDisplay | null {
    const hint = raw as Partial<RemoteWindowDisplay> | null;
    if (
      !this.active?.controlling || !this.windowDisplays || this.controlPending ||
      typeof hint?.id !== "string" || !this.windowDisplays.has(hint.id) ||
      typeof hint.serial !== "number" || !Number.isSafeInteger(hint.serial) ||
      hint.serial <= this.lastWindowSerial
    )
      return null;
    this.lastWindowSerial = hint.serial;
    return hint.id === this.active.display.id ? null : { id: hint.id, serial: hint.serial };
  }

  async switchDisplay(displayId: string, serial?: number): Promise<RemoteDesktopLease | null> {
    const lease = this.active;
    if (!lease?.controlling) throw new Error("DESKTOP_VIEW_ONLY");
    const allowed = serial === undefined ? this.switchableDisplays : this.windowDisplays;
    if (lease.privacyActive || !allowed?.has(displayId) || this.controlPending) return null;
    const generation = ++this.controlGeneration;
    const check = () => {
      if (this.active !== lease || generation !== this.controlGeneration || !lease.controlling)
        throw new Error("DESKTOP_LEASE_EXPIRED");
    };
    const operation = this.request<RemoteDesktopLease | null>(
      { op: "switchDisplay", lease: lease.lease, displayId, ...(serial === undefined ? {} : { serial }) },
      check,
    );
    this.controlPending = operation;
    try {
      const result = await operation;
      check();
      if (result === null) return null;
      if (
        result?.lease !== lease.lease || result.controlling !== true ||
        result.display?.id !== displayId ||
        !Number.isSafeInteger(result.display.width) || result.display.width <= 0 ||
        !Number.isSafeInteger(result.display.height) || result.display.height <= 0
      )
        throw new Error("INVALID_RESPONSE");
      lease.display = result.display;
      return { ...lease, videoKept: result.videoKept === true };
    } finally {
      if (this.controlPending === operation) this.controlPending = null;
    }
  }

  async moveWindowHere(): Promise<boolean> {
    const lease = this.active;
    if (!lease?.controlling || !this.windowDisplays || this.controlPending) return false;
    const check = () => {
      if (this.active !== lease || !lease.controlling || this.controlPending)
        throw new Error("DESKTOP_LEASE_EXPIRED");
    };
    const result = await this.request<{ moved: boolean }>(
      { op: "moveWindowHere", lease: lease.lease },
      check,
    );
    check();
    return result?.moved === true;
  }

  async switchInputSource(): Promise<boolean> {
    const lease = this.active;
    if (!lease?.controlling || !this.canSwitchInputSource || this.controlPending)
      return false;
    const check = () => {
      if (this.active !== lease || !lease.controlling || this.controlPending)
        throw new Error("DESKTOP_LEASE_EXPIRED");
    };
    const result = await this.request<{ switched: boolean }>(
      { op: "switchInputSource", lease: lease.lease },
      check,
    );
    check();
    return result?.switched === true;
  }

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

  stop(lockScreen = false, preserveLease = false): Promise<unknown> {
    this.generation++;
    if (this.starting && lockScreen) this.starting.lockScreen = true;
    const lease = this.active;
    this.active = null;
    this.windowDisplays = null;
    this.switchableDisplays = null;
    this.canSwitchInputSource = false;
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
    ...(caps.extendedKeys ? { extendedKeys: true } : {}),
    ...(caps.switchInputSource ? { switchInputSource: true } : {}),
    ...(caps.editableClick ? { editableClick: true } : {}),
    handoffWindow: true,
  };
}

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

export function remoteDesktopRequiresEncryption(code: unknown, message: unknown): boolean {
  return (
    typeof message === "string" &&
    (code === "CHANNEL_NOT_ALLOWED" ||
      code === "DEVICE_LINK_CHANNEL_NOT_ALLOWED" ||
      /\b(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\b/.test(message)) &&
    /\bEncrypted transport required\b/i.test(message)
  );
}

export function remoteDesktopFailureKey(code: string): string | null {
  if (/DESKTOP_PRIVACY_TIMEOUT/.test(code)) return "privacyStartTimeout";
  if (/DESKTOP_PRIVACY_UNAVAILABLE/.test(code)) return "privacyStartFailed";
  if (/DESKTOP_ENCRYPTION_REQUIRED/.test(code)) return "encryptionRequired";
  if (/DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED/.test(code))
    return "lockScreenServiceRequired";
  if (/DESKTOP_INPUT_UNSUPPORTED/.test(code)) return "inputUnsupported";
  if (/DESKTOP_IDLE_TIMEOUT/.test(code)) return "idleDisconnected";
  if (/DESKTOP_CONNECTION_TIMEOUT/.test(code)) return "connectionTimeout";
  if (/ACCESS_REVOKED/.test(code)) return "accessRevoked";
  if (/REMOTE_DISABLED/.test(code)) return "remoteDisabled";
  if (/DESKTOP_BUSY/.test(code)) return "connectionBusy";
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
