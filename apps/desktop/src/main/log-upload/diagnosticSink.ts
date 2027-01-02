import { REMOTE_DESKTOP_CHANNEL, type DeviceLinkErrorCode } from '@cindy/device-link';
import { PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS } from '@cindy/maker-shared/device-link-contract';
import {
  bucketMediaSizeBytes,
  classifyMediaUploadErrorCode,
  classifySyncErrorCode,
  classifyTurnErrorCode,
  type StructuredDiagnosticEventInput,
  type TurnErrorInput,
} from '@cindy/maker-shared/diagnostic-events';
import { CONTROLLED_MODEL_CATALOG_CHANNEL } from '../../shared/controlledModelCatalog.js';
import { desktopDiagnosticCode } from '../../shared/remoteDesktopDiagnostics.js';
import type { AgentNetDialEvidence } from '../device-link/agentNetDialEvidence.js';
import { agentNetMediaFailureReason } from '../device-link/agentNetMediaFailure.js';
import { METADATA_SCOPE_CHANGED_MESSAGE, metadataScopeChangeOf, type MetadataScopeChange } from '../device-link/metadataScopeChange.js';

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
  'MODEL_VISIBILITY_NOT_READY', 'REMOTE_AGENT_UNAVAILABLE',
]);

const LOCAL_FAILURE_REASONS = [
  'METADATA_SCOPE_CHANGED', 'MODEL_VISIBILITY_NOT_READY', 'REMOTE_AGENT_UNAVAILABLE',
  'DEVICE_LINK_CONTROL_DISABLED', 'DEVICE_LINK_STANDBY', 'UNSUPPORTED_CAPABILITY', 'PERMISSION_DENIED',
  'FILE_PEER_CANCELLED', 'REMOTE_DAEMON_OUTBOUND_FAILED', 'ABORTED', 'UNCLASSIFIED',
] as const;
type LocalFailureReason = typeof LOCAL_FAILURE_REASONS[number];

export interface LocalSyncFailure {
  reason: LocalFailureReason;
  scopeChange?: MetadataScopeChange;
}

export function classifyLocalSyncFailure(error: unknown): LocalSyncFailure {
  try {
    if (!error || typeof error !== 'object') return { reason: 'UNCLASSIFIED' };
    const { code, message, name } = error as { code?: unknown; message?: unknown; name?: unknown };
    if (message === METADATA_SCOPE_CHANGED_MESSAGE) {
      return { reason: 'METADATA_SCOPE_CHANGED', scopeChange: metadataScopeChangeOf(error) };
    }
    const tag = typeof message === 'string' ? /^\[([A-Z_]+)\]/.exec(message.slice(0, 96))?.[1] : undefined;
    const reason = LOCAL_FAILURE_REASONS.find(known => known === code || known === tag || known === message);
    return { reason: reason ?? (name === 'AbortError' ? 'ABORTED' : 'UNCLASSIFIED') };
  } catch {
    return { reason: 'UNCLASSIFIED' };
  }
}

function syncFailureReason(code: string, rawError?: string, local?: LocalSyncFailure): string | undefined {
  if (code === 'IPC_ERROR') {
    const detail = /^(?:\[IPC_ERROR\]\s*)?\[([A-Z_]+)\]/.exec(rawError?.slice(0, 96) ?? '')?.[1];
    if (detail && IPC_DETAIL_CODES.has(detail)) return detail;
  }
  if (isDeviceLinkDiagnosticCode(code)) return code;
  return code === 'MAPPED_NOT_CONNECTED' ? undefined : local?.reason ?? 'UNCLASSIFIED';
}

const IPC_CAUSE_CODES = new Set<string>([
  ...PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS, 'UPSTREAM_INVOKE_TIMEOUT', 'UPSTREAM_INVOKE_FAILED',
  'AUTH_REQUIRED', 'CHAT_UNAVAILABLE', 'HOST_NOT_READY', 'IMPORT_PENDING', 'LIFECYCLE_UNAVAILABLE',
  'MEMBER_UNAVAILABLE', 'PERMISSION_DENIED', 'REQUEST_TIMEOUT', 'SERVICE_ERROR',
]);

const IPC_CAUSE_SCAN_CHARS = 160;

const MODEL_CATALOG_CAUSES = new Map([
  ['[PRECONDITION_FAILED] Model source is unavailable on the task computer', 'SOURCE_NOT_LISTED'],
  ['[PRECONDITION_FAILED] Model source is no longer available', 'SOURCE_UNLISTED_DURING_READ'],
  ['[PRECONDITION_FAILED] Model source refused access on the task computer', 'SOURCE_ACCESS_REFUSED'],
  ['[PRECONDITION_FAILED] Model source is currently unavailable', 'SOURCE_READ_REJECTED'],
  ['[PRECONDITION_FAILED] Same-account remote control required', 'SAME_ACCOUNT_REQUIRED'],
  ['[PRECONDITION_FAILED] Model catalog account changed', 'CATALOG_ACCOUNT_CHANGED'],
  ['[MODEL_VISIBILITY_NOT_READY] Model source directory is temporarily unavailable', 'SOURCE_DIRECTORY_DEGRADED'],
]);

const MODEL_CATALOG_CAUSE_CODES = new Set([
  'REMOTE_AGENT_SHARE_UNAVAILABLE', 'REMOTE_AGENT_SHARE_PAUSED', 'REMOTE_AGENT_SHARE_REMOVED',
  'REMOTE_AGENT_SHARE_LEGACY_DISABLED',
  'DEVICE_LINK_TIMEOUT', 'DEVICE_LINK_DEVICE_OFFLINE', 'DEVICE_LINK_NOT_CONNECTED', 'DEVICE_LINK_BUSY',
  'DEVICE_LINK_DEVICE_UNRESPONSIVE', 'DEVICE_LINK_ACCESS_REVOKED', 'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
]);

function modelCatalogCause(rawError: string): string | undefined {
  const text = rawError.replace(/^\[IPC_ERROR\]\s*/, '');
  const known = MODEL_CATALOG_CAUSES.get(text);
  if (known) return known;
  const code = /^\[([A-Z_]{1,64})\]/.exec(text)?.[1];
  return code && MODEL_CATALOG_CAUSE_CODES.has(code) ? code : undefined;
}

const REMOTE_DESKTOP_REFUSALS = new Set([
  'DESKTOP_DELEGATED_TO_DAEMON', 'DESKTOP_SCREEN_UNAVAILABLE', 'INVALID_REQUEST',
  'REMOTE_DAEMON_NOT_CONNECTED',
]);

function remoteDesktopCause(rawError: string): string | undefined {
  const text = rawError.replace(/^\[IPC_ERROR\]\s*/, '');
  if (text.startsWith('[NOT_SUPPORTED] requestRemoteDesktop ')) return 'HOST_NOT_SUPPORTED';
  if (REMOTE_DESKTOP_REFUSALS.has(text)) return text;
  if (text.startsWith('Command failed: ') || /^spawn .{1,400} EACCES$/.test(text)) return 'PEER_COMMAND_FAILED';
  if (/^spawn .{1,400} ENOENT$/.test(text)) return 'PEER_COMMAND_MISSING';
  const known = desktopDiagnosticCode(text);
  return known.startsWith('DESKTOP_') ? known : undefined;
}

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

const PEER_UNREACHABLE_CAUSE = 'PEER_UNREACHABLE';

function notConnectedCause(message?: string): string {
  switch (message?.replace(/^\[DEVICE_LINK_NOT_CONNECTED\] /, '').replace(/ \(request not sent\)$/, '')) {
    case 'peer is listed online but could not be reached yet': return PEER_UNREACHABLE_CAUSE;
    case 'not connected to relay':
    case 'no active connection':
    case 'relay connection lost': return 'LOCAL_LINK_DOWN';
    default: return 'OTHER';
  }
}

const PEER_REF = /^(.{1,48}) for peer \S{1,64}$/;

function backpressureCause(message?: string): string {
  const text = message?.replace(/^\[DEVICE_LINK_BUSY\] /, '') ?? '';
  if (/^request expired before socket write within \d{1,9}ms$/.test(text)) return 'EXPIRED_BEFORE_WRITE';
  switch (PEER_REF.exec(text)?.[1] ?? text) {
    case 'local remote invoke queue is full': return 'LOCAL_QUEUE_FULL';
    case 'remote invoke expired before dispatch': return 'LOCAL_QUEUE_EXPIRED';
    case 'remote invoke expired across system suspend': return 'SYSTEM_SUSPEND';
    case 'background refresh paused while checking relay connectivity': return 'RELAY_PROBE_PAUSE';
    case 'reliable transport buffer is full': return 'PEER_SEND_BUFFER_FULL';
    case 'websocket send buffer is full':
    case 'relay frame burst budget is full': return 'SOCKET_SEND_BUFFER_FULL';
    case 'Agent-Net session send backlog is full': return 'SESSION_SEND_BUFFER_FULL';
    case 'invoke expired before session dispatch': return 'SESSION_QUEUE_EXPIRED';
    case 'remote invoke execution queue is full': return 'REMOTE_EXECUTION_QUEUE_FULL';
    case 'Too many pending requests': return 'REMOTE_REPLY_TABLE_FULL';
    default: return 'OTHER';
  }
}

const DIAL_FAILURE_REASONS = new Set([
  'NATIVE_CONNECT_TIMEOUT', 'NATIVE_CONNECTION_CLOSED', 'NATIVE_TRANSPORT_CLOSED',
  'NATIVE_PEER_ADDRESS_LIMIT', 'INVALID_NATIVE_PEER', 'PEER_ADDRESS_MISMATCH', 'UNAUTHORIZED_PEER', 'RELAY_REPLACED',
  'CONNECTION_LIMIT', 'PEER_NOT_ADMITTED', 'CONNECT_FAILED', 'STREAM_LIMIT',
  'INVALID_ADDRESS', 'INVALID_PEER_LIST', 'INVALID_RELAY_ID', 'DUPLICATE_PEER',
  'NATIVE_ENGINE_FAILURE', 'INVALID_NATIVE_COMMAND', 'AGENT_NET_NATIVE_COMMAND_FAILED', 'AGENT_NET_ENGINE_CLOSED',
  'HANDSHAKE_TIMEOUT', 'CONNECTION_CLOSED', 'DIAL_FAILED',
]);
const DIAL_RELAY_STATES = { down: 'relay-down', udp: 'relay-udp', websocket: 'relay-websocket' } as const;
const DIAL_ATTEMPT_FLOORS = [100, 20, 5, 1] as const;

function dialFailurePhase(dial: AgentNetDialEvidence | null | undefined): string {
  if (!dial) return 'unknown';
  if (dial.reason === null) return 'NO_RECENT_DIAL_FAILURE';
  return DIAL_FAILURE_REASONS.has(dial.reason) ? dial.reason : 'OTHER';
}

function dialMeta(dial: AgentNetDialEvidence | null | undefined): Record<string, string | number> {
  const relay = dial?.relay;
  const linked = dial?.otherPeerLinked;
  const attempt = dial?.attempt;
  const floor = typeof attempt === 'number' ? DIAL_ATTEMPT_FLOORS.find((value) => attempt >= value) : undefined;
  return {
    phase: dialFailurePhase(dial),
    disposition: relay && Object.hasOwn(DIAL_RELAY_STATES, relay) ? DIAL_RELAY_STATES[relay] : 'unknown',
    connection: linked === true ? 'other-peer-linked' : linked === false ? 'no-other-peer-linked' : 'unknown',
    ...(floor === undefined ? {} : { attempt: floor }),
  };
}

function syncFailureCause(code: string, channel: string, rawError?: string): string | undefined {
  if (code === 'NOT_CONNECTED' || code === 'MAPPED_NOT_CONNECTED') return notConnectedCause(rawError);
  if (code === 'CHANNEL_NOT_ALLOWED') return channelDenialCause(channel, rawError);
  if (code === 'BACKPRESSURE') return backpressureCause(rawError);
  if (code !== 'IPC_ERROR') return undefined;
  const text = rawError ?? '';
  const catalogCause = channel === CONTROLLED_MODEL_CATALOG_CHANNEL ? modelCatalogCause(text) : undefined;
  if (catalogCause) return catalogCause;
  const desktopCause = channel === REMOTE_DESKTOP_CHANNEL ? remoteDesktopCause(text) : undefined;
  if (desktopCause) return desktopCause;
  const head = text.slice(0, IPC_CAUSE_SCAN_CHARS);
  if (/(?:localDb|DbClient) not ready/i.test(head)) return 'DB_NOT_READY';
  if (head.startsWith("[NOT_FOUND] no local IPC handler for channel '")) return 'NO_LOCAL_HANDLER';
  if (text === '[NOT_FOUND] Session does not exist') return 'SESSION_NOT_FOUND';
  const tokens = head.split(/[^A-Za-z0-9_]+/);
  if (text.length > IPC_CAUSE_SCAN_CHARS) tokens.pop();
  return tokens.find(token => IPC_CAUSE_CODES.has(token)) ?? 'OTHER';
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
  dial?: AgentNetDialEvidence | null;
  local?: LocalSyncFailure;
}): void {
  if (!recorder) return;
  const code = classifySyncErrorCode(input.rawError, input.code === 'MAPPED_NOT_CONNECTED' ? 'NOT_CONNECTED' : input.code);
  if ((input.operation === 'open-link' || input.operation === 'unsubscribe')
    && (code === 'SYNC_OFFLINE' || code === 'SYNC_NOT_CONNECTED')) return;
  if (input.operation === 'unsubscribe' && code === 'SYNC_LINK_CLOSED') return;
  const reason = syncFailureReason(input.code, input.rawError, input.local);
  const cause = syncFailureCause(input.code, input.channel, input.rawError) ?? input.local?.scopeChange;
  recordStructuredDiagnostic({
    level: 'warn',
    category: 'sync-error',
    code,
    message: 'device link operation failed',
    ...(input.peerId ? { peerId: input.peerId } : {}),
    meta: {
      service: 'device-link', action: input.operation, channel: input.channel, source: 'main',
      ...(input.kind ? { kind: input.kind } : {}), ...(reason ? { reason } : {}), ...(cause ? { code: cause } : {}),
      ...(cause === PEER_UNREACHABLE_CAUSE ? dialMeta(input.dial) : {}),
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
