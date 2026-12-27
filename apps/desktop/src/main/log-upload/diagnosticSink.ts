import type { DeviceLinkDropCause, DeviceLinkErrorCode } from '@cindy/device-link';
import { PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS } from '@cindy/maker-shared/device-link-contract';
import {
  bucketMediaSizeBytes,
  classifyMediaUploadErrorCode,
  classifySyncErrorCode,
  classifyTurnErrorCode,
  type StructuredDiagnosticEventInput,
  type TurnErrorInput,
} from '@cindy/maker-shared/diagnostic-events';
import { agentNetMediaFailureReason } from '../device-link/agentNetMediaFailure.js';
import type { RelayDropObservation } from '../device-link/relayDropObservation.js';

const ERROR_CODES = {
  DEVICE_OFFLINE: true,
  REMOTE_DISABLED: true,
  VERSION_MISMATCH: true,
  PAYLOAD_TOO_LARGE: true,
  RATE_LIMITED: true,
  BAD_REQUEST: true,
  INTERNAL: true,
  CHANNEL_NOT_ALLOWED: true,
  NOT_FOUND: true,
  ACCESS_REVOKED: true,
  INVOKE_TIMEOUT: true,
  PEER_RESET: true,
  LINK_NOT_OPEN: true,
  NOT_CONNECTED: true,
  BACKPRESSURE: true,
  MEDIA_FETCH_FAILED: true,
  VOICE_TRANSCRIBE_FAILED: true,
  VOICE_CREDENTIAL_SYNC_FAILED: true,
  VOICE_CREDENTIAL_SYNC_REMOVED: true,
  VOICE_DICTIONARY_LEARNING_FAILED: true,
  VOICE_DICTIONARY_GET_FAILED: true,
  IPC_ERROR: true,
  DEVICE_UNRESPONSIVE: true,
} satisfies Record<DeviceLinkErrorCode | 'IPC_ERROR' | 'DEVICE_UNRESPONSIVE', true>;

export function isDeviceLinkDiagnosticCode(code: string): boolean {
  return Object.hasOwn(ERROR_CODES, code);
}

const IPC_DETAIL_CODES = new Set([
  'NOT_FOUND', 'PERMISSION_DENIED', 'PRECONDITION_FAILED', 'INVALID_PARAMS', 'INTERNAL',
  'UNSUPPORTED_CAPABILITY', 'CONFLICT', 'BUSY', 'TIMEOUT', 'DEVICE_UNRESPONSIVE',
]);

function syncFailureReason(code: string, rawError?: string): string | undefined {
  if (code === 'IPC_ERROR') {
    const detail = /^(?:\[IPC_ERROR\]\s*)?\[([A-Z_]+)\]/.exec(rawError?.slice(0, 96) ?? '')?.[1];
    if (detail && IPC_DETAIL_CODES.has(detail)) return detail;
  }
  return isDeviceLinkDiagnosticCode(code) ? code : undefined;
}

const IPC_CAUSE_CODES = new Set<string>([
  ...PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS, 'UPSTREAM_INVOKE_TIMEOUT', 'UPSTREAM_INVOKE_FAILED',
  'AUTH_REQUIRED', 'CHAT_UNAVAILABLE', 'HOST_NOT_READY', 'IMPORT_PENDING', 'LIFECYCLE_UNAVAILABLE',
  'MEMBER_UNAVAILABLE', 'PERMISSION_DENIED', 'REQUEST_TIMEOUT', 'SERVICE_ERROR',
]);

const IPC_CAUSE_SCAN_CHARS = 160;

const NAMED_CHANNEL_DENIAL = /^(\[DEVICE_LINK_CHANNEL_NOT_ALLOWED\] )?channel '([^']{1,200})' not allowed( remotely| for shared providers)?$/;
const REDACTED_CHANNEL = 'UNKNOWN';

function channelDenialCause(channel: string, message?: string): string {
  const named = message === undefined ? null : NAMED_CHANNEL_DENIAL.exec(message);
  if (named) {
    if (named[2] !== channel && channel !== REDACTED_CHANNEL) return 'OTHER';
    if (named[3] === ' remotely') return named[1] ? 'TAGGED_REMOTE_DENIAL' : 'REMOTE_DENIAL';
    if (named[1]) return 'OTHER';
    return named[3] ? 'SHARED_PROVIDER_DENIAL' : 'CHANNEL_DENIAL';
  }
  switch (message) {
    case 'An account-owned link is required': return 'ACCOUNT_LINK_REQUIRED';
    case 'Encrypted transport required': return 'ENCRYPTION_REQUIRED';
    case 'Untrusted transport mode': return 'UNTRUSTED_TRANSPORT';
    case 'Transport disabled by current host policy': return 'TRANSPORT_DISABLED';
    default: return 'OTHER';
  }
}

function syncFailureCause(code: string, channel: string, rawError?: string): string | undefined {
  if (code === 'CHANNEL_NOT_ALLOWED') return channelDenialCause(channel, rawError);
  if (code !== 'IPC_ERROR') return undefined;
  const text = rawError ?? '';
  const head = text.slice(0, IPC_CAUSE_SCAN_CHARS);
  if (/(?:localDb|DbClient) not ready/i.test(head)) return 'DB_NOT_READY';
  const tokens = head.split(/[^A-Za-z0-9_]+/);
  if (text.length > IPC_CAUSE_SCAN_CHARS) tokens.pop();
  return tokens.find(token => IPC_CAUSE_CODES.has(token)) ?? 'OTHER';
}

const RELAY_DROP_CODES: Record<DeviceLinkDropCause, string> = {
  'heartbeat-lost': 'RELAY_HEARTBEAT_LOST',
  'heartbeat-slow': 'RELAY_HEARTBEAT_SLOW',
  'ack-timeout': 'RELAY_ACK_TIMEOUT',
  'all-peers-stalled': 'RELAY_ALL_PEERS_STALLED',
  'network-probe': 'RELAY_NETWORK_PROBE',
  'send-queue-stalled': 'RELAY_SEND_QUEUE_STALLED',
  'system-suspend': 'RELAY_SYSTEM_SUSPEND',
  'local-restart': 'RELAY_LOCAL_RESTART',
  'peer-recovery': 'RELAY_PEER_RECOVERY',
  replaced: 'RELAY_REPLACED',
  'service-restart': 'RELAY_SERVICE_RESTART',
  'network-moved': 'RELAY_NETWORK_MOVED',
  'remote-heartbeat-timeout': 'RELAY_REMOTE_HEARTBEAT_TIMEOUT',
  congestion: 'RELAY_CONGESTION',
  'too-many-connections': 'RELAY_TOO_MANY_CONNECTIONS',
  'auth-failed': 'RELAY_AUTH_FAILED',
  'device-removed': 'RELAY_DEVICE_REMOVED',
  'version-mismatch': 'RELAY_VERSION_MISMATCH',
  'socket-error': 'RELAY_SOCKET_ERROR',
  'closed-without-frame': 'RELAY_CLOSED_WITHOUT_FRAME',
  'closed-by-remote': 'RELAY_CLOSED_BY_REMOTE',
};

const RELAY_CLOSE_CODES: ReadonlySet<number> = new Set([
  1000, 1001, 1002, 1005, 1006, 1008, 1009, 1011, 1012, 1013, 4400, 4401, 4403, 4406, 4408, 4409, 4410, 4429,
]);

function relayOnlineStage(onlineForMs: number): string {
  if (onlineForMs < 10_000) return 'ONLINE_UNDER_10S';
  if (onlineForMs < 50_000) return 'ONLINE_10S_TO_50S';
  if (onlineForMs < 75_000) return 'ONLINE_50S_TO_75S';
  if (onlineForMs < 300_000) return 'ONLINE_75S_TO_300S';
  return 'ONLINE_OVER_300S';
}

const RELAY_STATE_CODES: Record<Exclude<RelayDropObservation['state'], 'dropped'>, string> = {
  delegated: 'RELAY_DELEGATED',
  unavailable: 'RELAY_UNAVAILABLE',
  stopped: 'RELAY_STOPPED',
  online: 'RELAY_ONLINE',
  'never-online': 'RELAY_NEVER_ONLINE',
};

function relayDropMeta(relay: RelayDropObservation): Record<string, string> {
  if (relay.state !== 'dropped') return { code: RELAY_STATE_CODES[relay.state] };
  const { drop, layer } = relay;
  return {
    code: Object.hasOwn(RELAY_DROP_CODES, drop.cause) ? RELAY_DROP_CODES[drop.cause] : 'RELAY_OTHER',
    connection: drop.closeCode === null ? 'CLOSE_LOCAL'
      : RELAY_CLOSE_CODES.has(drop.closeCode) ? `CLOSE_${drop.closeCode}` : 'CLOSE_OTHER',
    stage: relayOnlineStage(drop.onlineForMs),
    transport: layer === 'uplink' ? 'encrypted_uplink' : drop.encrypted ? 'encrypted' : 'relay',
  };
}

export type StructuredDiagnosticRecorder = (input: StructuredDiagnosticEventInput) => void;

let recorder: StructuredDiagnosticRecorder | null = null;

export function setStructuredDiagnosticRecorder(next: StructuredDiagnosticRecorder | null): void {
  recorder = next;
}

export function recordStructuredDiagnostic(input: StructuredDiagnosticEventInput): void {
  const current = recorder;
  if (!current) return;
  try {
    current(input);
  } catch {
    return;
  }
}

export function recordSyncDiagnostic(input: {
  operation: string;
  channel: string;
  kind?: string;
  code: string;
  rawError?: string;
  peerId?: string;
  relay?: RelayDropObservation;
}): void {
  if (!recorder) return;
  const code = classifySyncErrorCode(input.rawError, input.code === 'MAPPED_NOT_CONNECTED' ? 'NOT_CONNECTED' : input.code);
  if ((input.operation === 'open-link' || input.operation === 'unsubscribe')
    && (code === 'SYNC_OFFLINE' || code === 'SYNC_NOT_CONNECTED')) return;
  if (input.operation === 'unsubscribe' && code === 'SYNC_LINK_CLOSED') return;
  const reason = syncFailureReason(input.code, input.rawError);
  const cause = syncFailureCause(input.code, input.channel, input.rawError);
  recordStructuredDiagnostic({
    level: 'warn',
    category: 'sync-error',
    code,
    message: 'device link operation failed',
    ...(input.peerId ? { peerId: input.peerId } : {}),
    meta: {
      service: 'device-link', action: input.operation, channel: input.channel, source: 'main',
      ...(input.kind ? { kind: input.kind } : {}), ...(reason ? { reason } : {}), ...(cause ? { code: cause } : {}),
      ...(input.relay && code === 'SYNC_NOT_CONNECTED' ? relayDropMeta(input.relay) : {}),
    },
  });
}

export interface TurnDiagnosticInput extends TurnErrorInput {
  phase: string;
  elapsedMs?: number;
  serverCount?: number;
}

export function recordTurnDiagnostic(input: TurnDiagnosticInput): void {
  if (!recorder) return;
  const meta: Record<string, string | number> = { service: 'turn', phase: input.phase, source: 'main' };
  if (typeof input.status === 'number' && Number.isFinite(input.status)) meta.httpStatus = input.status;
  if (typeof input.elapsedMs === 'number' && Number.isFinite(input.elapsedMs)) meta.elapsedMs = Math.round(input.elapsedMs);
  if (typeof input.serverCount === 'number' && Number.isFinite(input.serverCount)) meta.serverCount = input.serverCount;
  recordStructuredDiagnostic({
    level: 'warn',
    category: 'transport-issue',
    code: classifyTurnErrorCode(input),
    message: 'turn relay configuration unavailable',
    meta,
  });
}

const MEDIA_UPLOAD_REASON_CODES = new Set([
  'UPLOAD_CANCELLED', 'FILE_PEER_CANCELLED', 'FILE_PEER_CHANGED', 'MEDIA_SOURCE_CHANGED',
  'AGENT_NET_MEDIA_TARGET_CHANGED', 'REMOTE_FILE_TOO_LARGE', 'INVALID_FILE_SIZE_LIMIT',
  'AGENT_NET_MEDIA_PEER_UNAVAILABLE', 'AGENT_NET_ENCRYPTED_MEDIA_TARGET_REQUIRED', 'AGENT_NET_ENCRYPTED_MEDIA_REQUIRED',
  'DEVICE_OFFLINE', 'DEVICE_LINK_DEVICE_OFFLINE', 'FILE_PEER_UNAVAILABLE',
  'DEVICE_LINK_MEDIA_ACCESS_DENIED', 'ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'EBUSY',
]);

const MEDIA_UPLOAD_REASON_BY_ERROR_NAME: Record<string, string> = {
  OssPutNetworkUnavailableError: 'OSS_NETWORK_UNAVAILABLE',
  AbortError: 'ABORTED',
  TimeoutError: 'TIMEOUT',
};

export type MediaUploadCancelSource = 'sender' | 'sibling_failure';

const MEDIA_UPLOAD_CANCEL_REASONS: Record<MediaUploadCancelSource, string> = {
  sender: 'CANCELLED_BY_SENDER',
  sibling_failure: 'CANCELLED_BY_SIBLING_FAILURE',
};

function mediaUploadFailureReason(error: unknown, cancelledBy: MediaUploadCancelSource | undefined): string {
  try {
    if (cancelledBy && Object.hasOwn(MEDIA_UPLOAD_CANCEL_REASONS, cancelledBy)) return MEDIA_UPLOAD_CANCEL_REASONS[cancelledBy];
    if (!error || typeof error !== 'object') return 'OTHER';
    const peerReason = agentNetMediaFailureReason(error);
    if (peerReason) return peerReason;
    const { code, message, name } = error as { code?: unknown; message?: unknown; name?: unknown };
    for (const token of [code, message]) {
      if (typeof token === 'string' && MEDIA_UPLOAD_REASON_CODES.has(token)) return token;
    }
    return typeof name === 'string' && Object.hasOwn(MEDIA_UPLOAD_REASON_BY_ERROR_NAME, name)
      ? MEDIA_UPLOAD_REASON_BY_ERROR_NAME[name]!
      : 'OTHER';
  } catch {
    return 'OTHER';
  }
}

export function recordMediaUploadDiagnostic(input: {
  error: unknown;
  mediaType: 'image' | 'file';
  sizeBytes?: number;
  cancelledBy?: MediaUploadCancelSource;
}): void {
  if (!recorder) return;
  const meta: Record<string, string> = {
    service: 'media', uploadKind: 'attachment', mediaType: input.mediaType, source: 'main',
    reason: mediaUploadFailureReason(input.error, input.cancelledBy),
  };
  if (typeof input.sizeBytes === 'number' && Number.isFinite(input.sizeBytes)) {
    meta.sizeBucket = bucketMediaSizeBytes(input.sizeBytes);
  }
  recordStructuredDiagnostic({
    level: 'warn',
    category: 'media-error',
    code: classifyMediaUploadErrorCode(input.error),
    message: 'attachment upload failed',
    meta,
  });
}
