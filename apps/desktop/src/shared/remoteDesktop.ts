import type {
  DesktopInput,
  RemoteDesktopCursor,
  RemoteDesktopCursorFrame,
  DesktopPermission,
  RemoteDesktopVideoSettings,
  RemoteDesktopPermissions,
  RemoteDesktopIceCandidate,
  RemoteDesktopIceReply,
  DesktopIceServer,
  DesktopIceTransportPolicy,
} from '@cindy/device-link';
import type { DesktopHostDiagnostic } from './remoteDesktopDiagnostics';
// Initial capture plus three lease-scoped audio retries; also bounds Main's grant.
export const DESKTOP_AUDIO_RETRY_MS = [3_000, 10_000, 30_000] as const;
export const DESKTOP_LOCAL = {
  STATE: 'remote-desktop:state',
  ENABLE: 'remote-desktop:enable',
  STOP: 'remote-desktop:stop',
  CAPTURE_STOP: 'remote-desktop:capture-stop',
  REGISTER: 'remote-desktop:register-host',
  COMMAND: 'remote-desktop:host-command',
  REPLY: 'remote-desktop:host-reply',
  INPUT: 'remote-desktop:host-input',
  CHANNEL_REQUEST: 'remote-desktop:channel-request',
  VIEW_HEARTBEAT: 'remote-desktop:view-heartbeat',
  DIAGNOSTIC: 'remote-desktop:host-diagnostic',
  NATIVE_FRAME: 'remote-desktop:native-frame',
  NATIVE_AUDIO: 'remote-desktop:native-audio',
  LIVE_SCREEN_FRAMES: 'remote-desktop:live-screen-frames',
  WINDOWS_SUPPORT: 'remote-desktop:windows-support',
  PERMISSIONS: 'remote-desktop:permissions',
  OPEN_PERMISSION: 'remote-desktop:open-permission',
  DISMISS_GUIDE: 'remote-desktop:dismiss-permission-guide',
  /** Main → main window: the permission guide opened or closed; re-read `STATE`. */
  GUIDE_CHANGED: 'remote-desktop:permission-guide-changed',
} as const;
export interface DesktopHostCommand {
  iceServers?: DesktopIceServer[];
  iceTransportPolicy?: DesktopIceTransportPolicy;
  id: string;
  op:
    | 'offer'
    | 'stop'
    | 'capture-reset'
    | 'display-hold'
    | 'display-swap'
    | 'viewer-hidden'
    | 'background-viewing'
    | 'ice'
    | 'prepare'
    | 'frame';
  /** Local-only: retain the system-selected Wayland stream for this lease. */
  portalCapture?: boolean;
  attemptId?: string;
  retire?: true;
  candidates?: RemoteDesktopIceCandidate[];
  after?: number;
  nativeCapture?: boolean;
  /** Local-only: persistent Linux capture follows the negotiated video rate. */
  continuousNativeCapture?: boolean;
  /** Local-only output monitor, enabled only by the main process audio grant. */
  nativeAudio?: boolean;
  cursorOverlay?: boolean;
  /** offer: the video is a plugin live screen whose messages come from `liveScreenFrames`. */
  liveScreen?: boolean;
  /** viewer-hidden: stop sending video while the viewer is hidden. */
  hidden?: boolean;
  /** offer / background-viewing: the viewer is view-only in the background
   * (phone picture-in-picture), so the encoder uses the saver ceilings. */
  background?: boolean;
  lease?: string;
  sourceId?: string;
  sdp?: string;
  settings?: RemoteDesktopVideoSettings;
}
export interface DesktopLocalState {
  enabled: boolean;
  permissionGuide?: boolean;
  windowsSupport?: WindowsDesktopSupport;
  daemonSession?: 'viewing' | 'controlling';
}
export type DesktopHostReply =
  | string
  /** display-swap: true only when native capture kept a live stream;
   * viewer-hidden: true once the video encoder applied the change. */
  | boolean
  | RemoteDesktopIceReply
  | {
      error:
        | 'DESKTOP_AUDIO_UNAVAILABLE'
        | 'DESKTOP_VIDEO_UNAVAILABLE'
        | 'DESKTOP_VIDEO_TIMEOUT'
        | 'DESKTOP_VIDEO_STOPPED';
    }
  | null;
export type WindowsDesktopSupport = 'ready' | 'missing' | 'installRequired' | 'unavailable';
/** Only the local settings renderer receives an installation path. */
export type LocalDesktopPermissions = RemoteDesktopPermissions & {
  appBundlePath?: string;
  separateWindowRetries?: DesktopPermission[];
  /** macOS 27.3+: Cindy may control chosen apps only; remote keyboard and mouse need the whole Mac. */
  accessibilityChosenAppsOnly?: true;
};
export interface RemoteDesktopApi {
  state(checkWindowsSupport?: boolean): Promise<DesktopLocalState>;
  /** The permission guide opened or closed in Main. Replaces polling `state()`. */
  onPermissionGuideChanged(listener: () => void): () => void;
  enable(enabled: boolean): Promise<void>;
  windowsSupport(enabled: boolean): Promise<void>;
  stop(): Promise<void>;
  permissions(): Promise<LocalDesktopPermissions>;
  openPermission(permission: DesktopPermission): Promise<void>;
  dismissPermissionGuide(): Promise<void>;
}
/** A native capture frame. `change` is the share (0–1) of the picture that
 * changed since the caller's previous frame, when the capture helper knows it. */
export interface NativeCaptureFrame extends RemoteDesktopCursorFrame {
  change?: number;
}
/** The picture the caller already drew is still current; only the pointer may have moved. */
export interface NativeUnchangedFrame {
  unchanged: true;
  cursor: RemoteDesktopCursor | null;
}
/** Narrow bridge exposed only to the dedicated capture surface. */
export interface DesktopCaptureApi {
  stop(): Promise<void>;
  registerHost(): Promise<void>;
  onCommand(listener: (command: DesktopHostCommand) => void): () => void;
  reply(id: string, result: DesktopHostReply): Promise<void>;
  viewHeartbeat(lease: string): Promise<void>;
  /** Privacy-safe ICE/route diagnostics projected by Main before logging. */
  diagnostic?(lease: string, entry: DesktopHostDiagnostic): Promise<void>;
  /** `keyframe` asks for the full picture even when it has not changed, after
   * the caller cleared or lost what it drew. */
  nativeFrame(
    lease: string,
    keyframe?: boolean,
  ): Promise<string | NativeCaptureFrame | NativeUnchangedFrame | null>;
  nativeAudio?(lease: string): Promise<Uint8Array>;
  /**
   * A live screen lease's next frame-stream messages (`[type][payload]`), `[]`
   * after a quiet second, null once the stream ended. `keyframe` asks for a new
   * keyframe after the decoder lost its state.
   */
  liveScreenFrames?(lease: string, keyframe: boolean): Promise<Uint8Array[] | null>;
  input(lease: string, sequence: number, events: DesktopInput[]): Promise<void>;
  /** A control request the viewer sent over `input-v1`; Main authorizes it. */
  request?(lease: string, request: unknown): Promise<DesktopChannelResult>;
}
export type DesktopChannelResult = { ok: true; result: unknown } | { ok: false; error: string };
