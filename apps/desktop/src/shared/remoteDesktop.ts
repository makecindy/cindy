import type {
  DesktopInput,
  RemoteDesktopCursor,
  RemoteWindowDisplay,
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
  GPU_CAPTURE: 'remote-desktop:gpu-capture',
  WINDOWS_SUPPORT: 'remote-desktop:windows-support',
  PERMISSIONS: 'remote-desktop:permissions',
  OPEN_PERMISSION: 'remote-desktop:open-permission',
  DISMISS_GUIDE: 'remote-desktop:dismiss-permission-guide',
  GUIDE_CHANGED: 'remote-desktop:permission-guide-changed',
} as const;
export const DESKTOP_GPU_CAPTURE_CANVAS = 'cindy-gpu-capture';
export const DESKTOP_GPU_CAPTURE_FRAME = 'cindy-gpu-capture-frame';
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
    | 'window-display'
    | 'viewer-hidden'
    | 'background-viewing'
    | 'ice'
    | 'prepare'
    | 'frame';
  windowDisplay?: RemoteWindowDisplay;
  portalCapture?: boolean;
  attemptId?: string;
  retire?: true;
  candidates?: RemoteDesktopIceCandidate[];
  after?: number;
  nativeCapture?: boolean;
  preferNativeVideo?: boolean;
  continuousNativeCapture?: boolean;
  gpuCapture?: boolean;
  gpuFallback?: boolean;
  restoreDisplayCapture?: boolean;
  nativeAudio?: boolean;
  cursorOverlay?: boolean;
  liveScreen?: boolean;
  hidden?: boolean;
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
  windowsRegistration?: WindowsDesktopSupport;
  windowsPersistentApproval?: boolean;
  backgroundService?: boolean;
  daemonSession?: 'viewing' | 'controlling';
}
export type DesktopHostReply =
  | string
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
export type WindowsDesktopSupport =
  | 'ready'
  | 'missing'
  | 'stopped'
  | 'mismatch'
  | 'refused'
  | 'installRequired'
  | 'unavailable';
export type LocalDesktopPermissions = RemoteDesktopPermissions & {
  appBundlePath?: string;
  permissionAppName?: string;
  macSystemVersion?: string;
  permissionAppIcon?: string;
  separateWindowRetries?: DesktopPermission[];
  accessibilityChosenAppsOnly?: true;
  kdeRemoteControl?: true;
};
export interface RemoteDesktopApi {
  state(checkWindowsSupport?: boolean): Promise<DesktopLocalState>;
  onPermissionGuideChanged(listener: () => void): () => void;
  enable(enabled: boolean): Promise<void>;
  windowsSupport(enabled: boolean): Promise<void>;
  stop(): Promise<void>;
  permissions(): Promise<LocalDesktopPermissions>;
  openPermission(permission: DesktopPermission): Promise<void>;
  dismissPermissionGuide(): Promise<void>;
}
export interface NativeCaptureFrame extends RemoteDesktopCursorFrame {
  change?: number;
}
export interface NativeBinaryFrame extends Omit<NativeCaptureFrame, 'jpeg'> {
  jpegBytes: Uint8Array<ArrayBuffer>;
  pacedFps?: number;
}
export interface NativeUnchangedFrame {
  unchanged: true;
  coalescing?: true;
  cursor: RemoteDesktopCursor | null;
}
export interface NativeTextureFrame extends Omit<NativeCaptureFrame, 'jpeg'> {
  textureId: string;
  width: number;
  height: number;
  pacedFps: number;
}
export type NativeVideoFrame =
  | string
  | NativeCaptureFrame
  | NativeBinaryFrame
  | NativeTextureFrame
  | NativeUnchangedFrame
  | null;
export interface DesktopCaptureApi {
  stop(): Promise<void>;
  registerHost(): Promise<void>;
  onCommand(listener: (command: DesktopHostCommand) => void): () => void;
  reply(id: string, result: DesktopHostReply): Promise<void>;
  viewHeartbeat(lease: string): Promise<void>;
  diagnostic?(lease: string, entry: DesktopHostDiagnostic): Promise<void>;
  nativeFrame(
    lease: string,
    keyframe?: boolean,
  ): Promise<NativeVideoFrame>;
  drawNativeTexture?(textureId: string, canvasId: string): boolean;
  nativeAudio?(lease: string): Promise<Uint8Array>;
  liveScreenFrames?(lease: string, keyframe: boolean): Promise<Uint8Array[] | null>;
  gpuCapture?(lease: string): Promise<boolean>;
  stopGpuCapture?(lease: string, offerId: string): Promise<boolean>;
  gpuFallback?(lease: string): Promise<string | null>;
  input(lease: string, sequence: number, events: DesktopInput[], unordered?: boolean): Promise<void>;
  request?(lease: string, request: unknown): Promise<DesktopChannelResult>;
}
export type DesktopChannelResult = { ok: true; result: unknown } | { ok: false; error: string };
