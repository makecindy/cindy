import { REMOTE_DESKTOP_DEFAULT_IDLE_MINUTES } from '@cindy/device-link';
import type {
  ClipboardSyncIntent,
  DesktopVideoIceConfig,
  RemoteDesktopConnectionRoute,
  RemoteDesktopRequest,
} from '@cindy/device-link';

export const REMOTE_VIEWER = {
  PREPARE: 'remote-desktop-viewer:prepare',
  OPEN: 'remote-desktop-viewer:open',
  STATE: 'remote-desktop-viewer:state',
  REQUEST: 'remote-desktop-viewer:request',
  ICE: 'remote-desktop-viewer:ice',
  LINK: 'remote-desktop-viewer:link',
  CLIPBOARD: 'remote-desktop-viewer:clipboard',
  CLOSE: 'remote-desktop-viewer:close',
  CLOSE_REQUESTED: 'remote-desktop-viewer:close-requested',
  READY: 'remote-desktop-viewer:ready',
  PRESENTED: 'remote-desktop-viewer:presented',
  ACTIVE: 'remote-desktop-viewer:active',
  HIDDEN: 'remote-desktop-viewer:hidden',
  LOCALE: 'remote-desktop-viewer:locale',
  FULLSCREEN: 'remote-desktop-viewer:fullscreen',
  RESIZE: 'remote-desktop-viewer:resize',
  FLOATING: 'remote-desktop-viewer:floating',
  INPUT_FOCUS: 'remote-desktop-viewer:input-focus',
  PREFERENCES: 'remote-desktop-viewer:preferences',
  SAFETY: 'remote-desktop-viewer:safety',
  CLIPBOARD_SYNC: 'remote-desktop-viewer:clipboard-sync',
  CREDENTIAL: 'remote-desktop-viewer:credential',
  RESOLUTION: 'remote-desktop-viewer:resolution',
  CHANNEL_REQUEST: 'remote-desktop-viewer:channel-request',
  CHANNEL_REPLY: 'remote-desktop-viewer:channel-reply',
  ACTIVE_TARGETS: 'remote-desktop-viewer:active-targets',
  ACTIVE_TARGETS_CHANGED: 'remote-desktop-viewer:active-targets-changed',
  SYSTEM_KEY: 'remote-desktop-viewer:system-key',
  SHORTCUT_PERMISSION: 'remote-desktop-viewer:shortcut-permission',
} as const;

export const LIVE_SCREEN_EMBED = {
  OPEN: 'live-screen-embed:open',
  REQUEST: 'live-screen-embed:request',
  ICE: 'live-screen-embed:ice',
  CLOSE: 'live-screen-embed:close',
  CHANNEL_REPLY: 'live-screen-embed:channel-reply',
  ACTIVE: 'live-screen-embed:active',
  CHANNEL_REQUEST: 'live-screen-embed:channel-request',
} as const;
export const LIVE_SCREEN_EMBED_ID = /^[A-Za-z0-9_-]{1,64}$/;
export interface LiveScreenEmbedBridge {
  open(embedId: string, target: RemoteViewerTarget): Promise<RemoteViewerState>;
  request(
    embedId: string,
    generation: number,
    request: RemoteDesktopRequest,
    mediaAttempt?: string,
  ): Promise<unknown>;
  ice(
    embedId: string,
    generation: number,
    mediaAttempt: string,
    direct?: boolean,
  ): Promise<DesktopVideoIceConfig>;
  close(embedId: string): Promise<void>;
  channelReply(
    embedId: string,
    generation: number,
    id: string,
    outcome: RemoteViewerChannelOutcome,
  ): Promise<boolean | void>;
  onActive(listener: (payload: { embedId: string; state: RemoteViewerState }) => void): () => void;
  onChannelRequest(
    listener: (payload: { embedId: string } & RemoteViewerChannelRequest) => void,
  ): () => void;
}

export interface RemoteViewerTarget {
  deviceId: string;
  name: string;
  displayId?: string;
  handoff?: string;
  screen?: RemoteViewerScreen;
}
export interface RemoteViewerScreen {
  plugin: string;
  pluginIdentity?: string;
  id: string;
  name?: string;
}
export function sameViewerScope(
  a: Pick<RemoteViewerTarget, 'deviceId' | 'handoff' | 'screen'> | null | undefined,
  b: Pick<RemoteViewerTarget, 'deviceId' | 'handoff' | 'screen'>,
): boolean {
  return (
    a?.deviceId === b.deviceId &&
    a.handoff === b.handoff &&
    a.screen?.plugin === b.screen?.plugin &&
    a.screen?.pluginIdentity === b.screen?.pluginIdentity &&
    a.screen?.id === b.screen?.id
  );
}
export interface RemoteViewerState {
  target: RemoteViewerTarget | null;
  active: boolean;
  generation: number;
  resume?: boolean;
  siblingDisplays?: string[];
  ownedDisplays?: string[];
  hasSiblingWindows?: boolean;
  windowRole?: 'primary' | 'child';
  dropTarget?: boolean;
  activateDisplayId?: string;
  activateDisplaySeq?: number;
  audioOwner?: boolean;
  preferences?: RemoteViewerPreferences;
}
export type RemoteViewerReply = { ok: true; result: unknown } | { ok: false; code: string };
export interface RemoteViewerPreferences {
  audio: boolean;
  privacyScreen: boolean;
  hostMute: boolean;
  clipboardSync: boolean;
  lockOnExit: boolean;
  idleTimeoutMinutes: number;
  connectionRoute: RemoteDesktopConnectionRoute;
  localIme: boolean;
  smartKeyMapping: boolean;
  captureSystemShortcuts: boolean;
}
export const DEFAULT_VIEWER_PREFERENCES: RemoteViewerPreferences = {
  audio: true,
  privacyScreen: true,
  hostMute: false,
  clipboardSync: true,
  lockOnExit: false,
  idleTimeoutMinutes: REMOTE_DESKTOP_DEFAULT_IDLE_MINUTES,
  connectionRoute: 'auto',
  localIme: false,
  smartKeyMapping: true,
  captureSystemShortcuts: true,
};
const DESKTOP_PLATFORMS = new Set(['darwin', 'win32', 'linux']);
export function isCrossPlatformKeyMapping(
  viewerPlatform: string | undefined,
  hostPlatform: string | undefined,
): boolean {
  return (
    typeof viewerPlatform === 'string' &&
    typeof hostPlatform === 'string' &&
    DESKTOP_PLATFORMS.has(viewerPlatform) &&
    DESKTOP_PLATFORMS.has(hostPlatform) &&
    (viewerPlatform === 'darwin') !== (hostPlatform === 'darwin')
  );
}
export type RemoteViewerShortcutCaptureStatus = 'idle' | 'active' | 'permission' | 'unavailable';
export type RemoteViewerSystemKeyEvent =
  | {
      kind: 'key';
      code: string;
      down: boolean;
      ctrl: boolean;
      alt: boolean;
      shift: boolean;
      meta: boolean;
      repeat?: boolean;
    }
  | { kind: 'escape' }
  | { kind: 'status'; status: RemoteViewerShortcutCaptureStatus };
export interface RemoteViewerSafety {
  privacyActive: boolean;
  notice: string | null;
  clipboardNoticeVersion?: number;
  clipboardProgress: number | null;
  fileProgress?: number;
  filePaused?: number;
  filePausedDirect?: true;
}
export type RememberedViewerResolution =
  | { kind: 'mode'; modeId: string; width: number; height: number }
  | { kind: 'fit' | 'fixed'; width: number; height: number };

export function parseRememberedViewerResolution(value: unknown): RememberedViewerResolution | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const size = [v.width, v.height];
  if (!size.every((n) => Number.isInteger(n) && (n as number) >= 320 && (n as number) <= 8192))
    return null;
  const width = v.width as number,
    height = v.height as number;
  if (
    v.kind === 'mode' &&
    typeof v.modeId === 'string' &&
    v.modeId.length > 0 &&
    v.modeId.length <= 256
  )
    return { kind: 'mode', modeId: v.modeId, width, height };
  return (v.kind === 'fit' || v.kind === 'fixed') && width <= 2560 && height <= 2560
    ? { kind: v.kind, width, height }
    : null;
}

export type RemoteViewerOutcome<T> = { result: T } | { ended: string };

export function unwrapViewerOutcome<T>(outcome: RemoteViewerOutcome<T>): T {
  if ('ended' in outcome) throw new Error(`[PRECONDITION_FAILED] ${outcome.ended}`);
  return outcome.result;
}

export interface RemoteViewerChannelRequest {
  generation: number;
  id: string;
  request: RemoteDesktopRequest;
}
export type RemoteViewerChannelOutcome =
  { kind: 'result'; value: unknown } | { kind: 'relay' } | { kind: 'error'; code: string };

export function parseRemoteViewerChannelOutcome(value: unknown): RemoteViewerChannelOutcome | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.kind === 'relay') return { kind: 'relay' };
  if (v.kind === 'result') return { kind: 'result', value: v.value };
  return v.kind === 'error' && typeof v.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(v.code)
    ? { kind: 'error', code: v.code }
    : null;
}

export interface RemoteViewerCredentialState {
  available: boolean;
  autoUnlock: boolean;
  biometricAvailable: boolean;
  biometricVerification: boolean;
}
export const FLOATING_VIEWER_BAR_HEIGHT = 34;
export type FloatingViewerCommand =
  | { kind: 'enter'; aspect: number }
  | { kind: 'leave' }
  | { kind: 'opacity'; percent: number }
  | { kind: 'ignoreMouse'; enabled: boolean };

export interface RemoteDesktopViewerApi {
  floating?(generation: number, command: FloatingViewerCommand): Promise<void>;
  state(): Promise<RemoteViewerState>;
  request(
    generation: number,
    request: RemoteDesktopRequest,
    mediaAttempt?: string,
  ): Promise<unknown>;
  ice(generation: number, mediaAttempt: string, direct?: boolean): Promise<DesktopVideoIceConfig>;
  linkDirect?(generation: number): Promise<boolean>;
  files?(generation: number, action: 'copy' | 'paste' | 'download' | 'cancel' | 'resume' | {
    files: File[];
    point: { x: number; y: number };
  }): Promise<boolean | 'cancelled' | 'paused' | 'downloaded'>;
  clipboard(generation: number, action: 'copy' | 'paste'): Promise<void>;
  close(generation: number): Promise<void>;
  fullscreen(): Promise<void>;
  resize(generation: number, width: number, height: number): Promise<void>;
  rendererReady(): Promise<void>;
  presentationReady(): Promise<void>;
  onActive(listener: (state: RemoteViewerState) => void): () => void;
  onLocale(listener: (locale: string) => void): () => void;
  onCloseRequested(listener: (generation: number) => void): () => void;
  onHidden?(listener: (hidden: boolean) => void): () => void;
  onSystemKey?(listener: (event: RemoteViewerSystemKeyEvent) => void): () => void;
  openShortcutPermission?(): Promise<boolean>;
  inputFocus(generation: number, focused: boolean): Promise<void>;
  preferences?(
    generation: number,
    patch?: Partial<RemoteViewerPreferences>,
  ): Promise<RemoteViewerPreferences>;
  safety?(generation: number, retry?: boolean): Promise<RemoteViewerSafety>;
  clipboardSync?(generation: number, intent?: ClipboardSyncIntent): Promise<RemoteViewerSafety>;
  onChannelRequest?(listener: (request: RemoteViewerChannelRequest) => void): () => void;
  channelReply?(generation: number, id: string, outcome: RemoteViewerChannelOutcome): Promise<boolean | void>;
  resolution?(
    generation: number,
    displayId: string,
    value?: RememberedViewerResolution | null,
  ): Promise<RememberedViewerResolution | null>;
  credential?(
    generation: number,
    action: 'settings' | 'enable' | 'disable' | 'unlock' | 'biometric',
    enabled?: boolean,
  ): Promise<RemoteViewerCredentialState>;
  openDisplay?(
    generation: number,
    displayId: string,
    position?: { screenX: number; screenY: number },
  ): Promise<void>;
  mergeDisplay?(generation: number, displayId: string): Promise<void>;
  mergeAllDisplays?(generation: number): Promise<void>;
  dragDisplayHover?(
    generation: number,
    position: { screenX: number; screenY: number } | null,
  ): Promise<boolean>;
}
