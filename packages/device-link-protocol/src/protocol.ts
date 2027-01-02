export const PROTOCOL_VERSION = 1;

export * from './sharedTask.js';
export * from './providerShare.js';
export const DEVICE_SHARE_RELAY_CAPABILITY = 'device-share-v1';
export const DEVICE_SHARE_CHANNEL = 'device-share:request:v1';

export const MAX_FRAME_BYTES = 2 * 1024 * 1024;

export const WS_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

export type EnvelopeKind =
  | 'hello'
  | 'hello-ack'
  | 'presence-set'
  | 'presence-changed'
  | 'ping'
  | 'pong'
  | 'notify'
  | 'link-open'
  | 'link-accept'
  | 'link-close'
  | 'invoke'
  | 'invoke-result'
  | 'push'
  | 'relay-error';

export interface Envelope {
  v: number;
  kind: EnvelopeKind;
  id?: string;
  src?: string;
  dst?: string;
  sharedTask?: import('./sharedTask.js').SharedTaskScope;
  providerShare?: import('./providerShare.js').ProviderShareScope;
  deviceShare?: import('./providerShare.js').ProviderShareScope;
  payload?: unknown;
}

export const ROUTED_KINDS: ReadonlySet<EnvelopeKind> = new Set([
  'link-open',
  'link-accept',
  'link-close',
  'invoke',
  'invoke-result',
  'push',
]);

export const CONTROL_KINDS: ReadonlySet<EnvelopeKind> = new Set(['link-open', 'invoke']);

export type RelayErrorCode =
  | 'DEVICE_OFFLINE'
  | 'REMOTE_DISABLED'
  | 'VERSION_MISMATCH'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'BAD_REQUEST'
  | 'INTERNAL';

export interface RelayErrorPayload {
  code: RelayErrorCode;
  message: string;
  dst?: string;
}

export interface HelloPayload {
  deviceName: string;
  platform: string;
  app?: string;
  appVersion: string;
  remoteControlEnabled: boolean;
  remoteDesktopEnabled?: boolean;
  busy: boolean;
  deviceInfo?: DeviceInfo;
  capabilities?: string[];
}

export interface HelloAckPayload {
  serverProtocolVersion: number;
  deviceId: string;
  userId: string;
  capabilities?: string[];
}

export const SERVER_CAPABILITY_NOTIFY = 'notify';

export interface PresenceSetPayload {
  remoteControlEnabled?: boolean;
  remoteDesktopEnabled?: boolean;
  busy?: boolean;
}

export type NotifyCategory = 'session-done' | 'session-error' | 'session-needs-reply';

export const NOTIFY_TITLE_MAX_LENGTH = 120;
export const NOTIFY_BODY_MAX_LENGTH = 240;
export const NOTIFY_DEEP_LINK_MAX_LENGTH = 512;
export const NOTIFY_COLLAPSE_ID_MAX_LENGTH = 128;
export const NOTIFY_AVATAR_JPEG_MAX_LENGTH = 2048;

export interface NotifySender {
  id: string;
  avatarKey?: string;
  avatar?: { kind: 'jpeg' | 'symbol' | 'preset'; value: string };
}

export type NotifyActionKind = 'permission' | 'reply' | 'question';
export const NOTIFY_ACTION_REQUEST_ID_MAX_LENGTH = 128;
export const NOTIFY_ACTION_MAX_OPTIONS = 8;
export const NOTIFY_ACTION_OPTION_MAX_LENGTH = 80;
export const NOTIFY_ACTION_DETAIL_MAX_LENGTH = 160;
export const NOTIFY_ACTION_QUESTION_MAX_LENGTH = 600;

export interface NotifyAction {
  kind: NotifyActionKind;
  requestId?: string;
  options?: string[];
  details?: string[];
  question?: string;
}

export interface NotifyPayload {
  notificationId?: string;
  recipientId?: string;
  category: NotifyCategory;
  title: string;
  body?: string;
  deepLink: string;
  collapseId: string;
  targetDeviceId?: string;
  sender?: NotifySender;
  action?: NotifyAction;
}

export interface DeviceInfo {
  cpuLabel?: string;
  memoryGb?: number;
  osVersion?: string;
  modelLabel?: string;
}

export interface PresenceSnapshot {
  deviceId: string;
  online: boolean;
  deviceName: string;
  selfName?: string | null;
  deviceInfo?: DeviceInfo | null;
  platform: string;
  app?: string;
  appVersion: string;
  lastSeenAt: number;
  remoteControlEnabled: boolean;
  remoteDesktopEnabled?: boolean;
  busy: boolean;
}
