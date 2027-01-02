import {
  MAX_FRAME_BYTES,
  NOTIFY_BODY_MAX_LENGTH,
  NOTIFY_ACTION_DETAIL_MAX_LENGTH,
  NOTIFY_ACTION_MAX_OPTIONS,
  NOTIFY_ACTION_OPTION_MAX_LENGTH,
  NOTIFY_ACTION_QUESTION_MAX_LENGTH,
  NOTIFY_ACTION_REQUEST_ID_MAX_LENGTH,
  NOTIFY_AVATAR_JPEG_MAX_LENGTH,
  NOTIFY_COLLAPSE_ID_MAX_LENGTH,
  NOTIFY_DEEP_LINK_MAX_LENGTH,
  NOTIFY_TITLE_MAX_LENGTH,
  PROTOCOL_VERSION,
  SERVER_CAPABILITY_NOTIFY,
  type DeviceInfo,
  type Envelope,
  type EnvelopeKind,
  type HelloAckPayload,
  type HelloPayload,
  type NotifyAction,
  type NotifyActionKind,
  type NotifyCategory,
  type NotifyPayload,
  type NotifySender,
  type PresenceSetPayload,
  type PresenceSnapshot,
  type RelayErrorCode,
  type RelayErrorPayload,
} from '@cindy/device-link-protocol';
import type { InvokeResultTransfer, InvokeTransferOptions } from './invokeTransfer.js';
import { isDeviceSharePeer } from './deviceSharePeer.js';
import { isProviderSharePeer as isProviderSharePeerLocal } from './providerSharePeer.js';
import { isSharedTaskPeer as isSharedTaskPeerLocal } from './sharedTaskPeer.js';

export {
  SHARED_TASK_RELAY_CAPABILITY,
  SHARED_TASK_EXTENDED_GUESTS_CAPABILITY,
  sharedTaskDeviceId,
  parseSharedTaskScope,
  type SharedTaskScope,
} from '@cindy/device-link-protocol';
export { sharedTaskHostPeer, sharedTaskGuestPeer, isSharedTaskPeer, parseSharedTaskPeer } from './sharedTaskPeer.js';
export type { SharedTaskPeer } from './sharedTaskPeer.js';
export {
  PROVIDER_SHARE_RELAY_CAPABILITY,
  parseProviderShareScope,
  providerShareIdentifier,
  type ProviderShareEndpoint,
  type ProviderShareScope,
} from '@cindy/device-link-protocol';
export { providerShareHostPeer, providerShareGuestPeer, isProviderSharePeer, parseProviderSharePeer } from './providerSharePeer.js';
export type { ProviderSharePeer } from './providerSharePeer.js';

export * from './deviceSharePeer.js';
export { DEVICE_SHARE_CHANNEL, DEVICE_SHARE_RELAY_CAPABILITY } from '@cindy/device-link-protocol';

export function isScopedPeer(value: unknown): boolean {
  return isSharedTaskPeerLocal(value) || isProviderSharePeerLocal(value) || isDeviceSharePeer(value);
}

export {
  MAX_FRAME_BYTES,
  NOTIFY_BODY_MAX_LENGTH,
  NOTIFY_ACTION_DETAIL_MAX_LENGTH,
  NOTIFY_ACTION_MAX_OPTIONS,
  NOTIFY_ACTION_OPTION_MAX_LENGTH,
  NOTIFY_ACTION_QUESTION_MAX_LENGTH,
  NOTIFY_ACTION_REQUEST_ID_MAX_LENGTH,
  NOTIFY_AVATAR_JPEG_MAX_LENGTH,
  NOTIFY_COLLAPSE_ID_MAX_LENGTH,
  NOTIFY_DEEP_LINK_MAX_LENGTH,
  NOTIFY_TITLE_MAX_LENGTH,
  PROTOCOL_VERSION,
  SERVER_CAPABILITY_NOTIFY,
};
export type {
  DeviceInfo,
  Envelope,
  EnvelopeKind,
  HelloAckPayload,
  HelloPayload,
  NotifyAction,
  NotifyActionKind,
  NotifyCategory,
  NotifyPayload,
  NotifySender,
  PresenceSetPayload,
  PresenceSnapshot,
  RelayErrorCode,
  RelayErrorPayload,
};

export type DeviceLinkErrorCode = RelayErrorCode
  | 'CHANNEL_NOT_ALLOWED'
  | 'NOT_FOUND'
  | 'ACCESS_REVOKED'
  | 'INVOKE_TIMEOUT'
  | 'PEER_RESET'
  | 'LINK_NOT_OPEN'
  | 'NOT_CONNECTED'
  | 'BACKPRESSURE'
  | 'MEDIA_FETCH_FAILED'
  | 'VOICE_TRANSCRIBE_FAILED'
  | 'VOICE_CREDENTIAL_SYNC_FAILED'
  | 'VOICE_CREDENTIAL_SYNC_REMOVED'
  | 'VOICE_DICTIONARY_LEARNING_FAILED'
  | 'VOICE_DICTIONARY_GET_FAILED';

export class DeviceLinkError extends Error {
  inFlight?: boolean;
  expiredBeforeDelivery?: boolean;
  awaitingPeerAckMs?: number;
  sharedFailure?: object;

  constructor(
    public readonly code: DeviceLinkErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DeviceLinkError';
  }
}

export function isInFlightDeviceLinkError(err: unknown): boolean {
  return err instanceof DeviceLinkError && err.inFlight === true;
}

export function isAwaitingPeerAckError(err: unknown): boolean {
  return err instanceof DeviceLinkError && err.code === 'BACKPRESSURE' && err.awaitingPeerAckMs !== undefined;
}

export class DeviceLinkUnsentInvokeError extends DeviceLinkError {
  constructor() {
    super('BACKPRESSURE', 'unsent invoke yielded to an available route');
    this.inFlight = false;
  }
}

export interface LinkOpenPayload {
  controllerName: string;
  protocolVersion: number;
  appVersion: string;
  capabilities?: string[];
  transportStreamId?: string;
  transportBaseSeq?: number;
}

export const CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2 = 'provider-logo-kinds-v2';

export const CONTROLLER_CAPABILITY_PROVIDER_PICKER_V1 = 'provider-picker-v1';

export interface ProviderPickerModel {
  agent: 'claude-code' | 'codex' | 'pi';
  providerId: string | null;
  modelId: string;
}

export function providerPickerListArgs(retainedModel?: ProviderPickerModel) {
  return [{
    capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2, CONTROLLER_CAPABILITY_PROVIDER_PICKER_V1],
    ...(retainedModel ? { retainedModel } : {}),
  }];
}


export const CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1 =
  'set-model-explicit-provider-null-v1';

export const CONTROLLER_CAPABILITY_MODEL_WINDOW_CONFIRMATION_V1 =
  'model-window-confirmation-v1';

export const CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1 = 'maker-event-batch-v1';

export const CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1 = 'session-text-snapshot-v1';

export const CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1 = 'exact-message-not-found-v1';

export const CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1 = 'plugin-engine-switch-intent-v1';

export const DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1 = 'background-link-v1';

export const CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1 = 'orca-catalog-invalidations-v1';

export const CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1 = 'orca-worker-activity-v1';

export const DEVICE_LINK_CAPABILITY_AGENT_STATUS_BINARY_ONLY_V1 = 'agent-status-binary-only-v1';

export interface LinkAcceptPayload {
  appVersion: string;
  allowlistHash: string;
  capabilities?: string[];
  transportStreamId?: string;
  transportBaseSeq?: number;
}

export type LinkCloseReason = 'user' | 'toggle-off' | 'shutdown' | 'revoked' | 'transport-timeout';

export interface LinkClosePayload {
  reason: LinkCloseReason;
  openId?: string;
}

export interface InvokePayload {
  channel: string;
  args: unknown[];
  transfer?: InvokeTransferOptions;
}

export type InvokeResultPayload =
  | {
      ok: true;
      result: unknown;
      transfer?: InvokeResultTransfer;
    }
  | {
      ok: false;
      error: { code: DeviceLinkErrorCode | 'IPC_ERROR'; message: string };
    };

export interface PushOwnerStamp {
  dataOwnerId: string | null;
  ownerGeneration: number;
}

export interface PushPayload {
  channel: string;
  payload: unknown;
  ownerStamp?: PushOwnerStamp;
}

export interface DeviceView {
  deviceId: string;
  name: string;
  selfName?: string | null;
  deviceInfo?: DeviceInfo | null;
  platform: string | null;
  app?: string;
  appVersion: string | null;
  lastSeenAt: string | null;
  online: boolean;
  busy: boolean;
  remoteControlEnabled: boolean;
  remoteDesktopEnabled?: boolean;
  isSelf: boolean;
}
