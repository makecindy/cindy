import type {
  AiVirtualDisplayBackendKind,
  AiVirtualDisplayCapabilities,
  AiVirtualDisplayErrorCode,
  AiVirtualDisplayInfo,
  AiVirtualDisplayPlatform,
  AiVirtualDisplayRouteResult,
} from '@cindy/device-link';

/**
 * Structured error thrown by AI virtual display backends and service.
 * Always carries a stable protocol errorCode for IPC and device-link transport.
 */
export class AiVirtualDisplayError extends Error {
  constructor(
    public readonly errorCode: AiVirtualDisplayErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AiVirtualDisplayError';
  }
}

export interface AiVirtualDisplayProbe {
  supported: boolean;
  platform: AiVirtualDisplayPlatform;
  backend: AiVirtualDisplayBackendKind;
  unsupportedCode?: AiVirtualDisplayErrorCode;
  unsupportedReason?: string;
  capabilities: AiVirtualDisplayCapabilities;
}

export interface AiVirtualDisplayCreateOptions {
  width: number;
  height: number;
  label: string;
}

export interface AiVirtualDisplayRouteWindowOptions {
  pid?: number;
  windowId?: string;
  title?: string;
}

/**
 * Host-internal display launch environment (e.g. Linux Xvfb `DISPLAY` + `XAUTHORITY`).
 * Never serialized over remote device-link channels because `XAUTHORITY` points to
 * a host-local temporary cookie file.
 */
export interface AiVirtualDisplayLaunchEnv {
  DISPLAY: string;
  XAUTHORITY: string;
  /** Host-local owning Xvfb PID used to verify socket ownership before probing with Xauthority. */
  serverPid?: number;
  /** Resolved python3 executable path used for SO_PEERCRED socket peer verification (aligned with probe()). */
  peerCredPythonPath?: string;
  /** Host-bound live validator invoked immediately before spawning Chrome onto this endpoint. */
  verify?: () => boolean | Promise<boolean>;
}

/**
 * Clean, daemon-agnostic backend contract so macOS CoreGraphics, Linux
 * (Hyprland headless / Xvfb), and future Windows IDD or remote-daemon adapters
 * plug in without coupling to unmerged upstream daemon internals.
 */
export interface AiVirtualDisplayBackend {
  readonly platform: AiVirtualDisplayPlatform;
  probe(): Promise<AiVirtualDisplayProbe>;
  create(
    options: AiVirtualDisplayCreateOptions,
    onUnexpectedExit: () => void,
    assertAuthorized?: () => void,
  ): Promise<AiVirtualDisplayInfo>;
  getActiveDisplay(): AiVirtualDisplayInfo | null;
  getLaunchDisplayEnv?(): AiVirtualDisplayLaunchEnv | null;
  routeWindow?(options: AiVirtualDisplayRouteWindowOptions): Promise<AiVirtualDisplayRouteResult>;
  destroy(): Promise<void>;
}
