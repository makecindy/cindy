import type { DeviceLinkErrorCode } from '@cindy/device-link';
import { PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS } from '@cindy/maker-shared/device-link-contract';
import {
  bucketMediaSizeBytes,
  classifyMediaUploadErrorCode,
  classifySyncErrorCode,
  classifyTurnErrorCode,
  type StructuredDiagnosticEventInput,
  type TurnErrorInput,
} from '@cindy/maker-shared/diagnostic-events';

type LocalDeviceLinkDiagnosticCode =
  | 'IPC_ERROR'
  | 'DEVICE_UNRESPONSIVE'
  | 'METADATA_SCOPE_CHANGED'
  | 'MODEL_VISIBILITY_NOT_READY'
  | 'DEVICE_LINK_CONTROL_DISABLED'
  | 'DEVICE_LINK_STANDBY'
  | 'REMOTE_AGENT_UNAVAILABLE';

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
  METADATA_SCOPE_CHANGED: true,
  MODEL_VISIBILITY_NOT_READY: true,
  DEVICE_LINK_CONTROL_DISABLED: true,
  DEVICE_LINK_STANDBY: true,
  REMOTE_AGENT_UNAVAILABLE: true,
} satisfies Record<DeviceLinkErrorCode | LocalDeviceLinkDiagnosticCode, true>;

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

function syncFailureCause(code: string, rawError?: string): string | undefined {
  if (code !== 'IPC_ERROR') return undefined;
  const text = rawError ?? '';
  const head = text.slice(0, IPC_CAUSE_SCAN_CHARS);
  if (/(?:localDb|DbClient) not ready/i.test(head)) return 'DB_NOT_READY';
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
}): void {
  if (!recorder) return;
  const code = classifySyncErrorCode(input.rawError, input.code === 'MAPPED_NOT_CONNECTED' ? 'NOT_CONNECTED' : input.code);
  if ((input.operation === 'open-link' || input.operation === 'unsubscribe')
    && (code === 'SYNC_OFFLINE' || code === 'SYNC_NOT_CONNECTED')) return;
  if (input.operation === 'unsubscribe' && code === 'SYNC_LINK_CLOSED') return;
  const reason = syncFailureReason(input.code, input.rawError);
  const cause = syncFailureCause(input.code, input.rawError);
  recordStructuredDiagnostic({
    level: 'warn',
    category: 'sync-error',
    code,
    message: 'device link operation failed',
    ...(input.peerId ? { peerId: input.peerId } : {}),
    meta: {
      service: 'device-link', action: input.operation, channel: input.channel, source: 'main',
      ...(input.kind ? { kind: input.kind } : {}), ...(reason ? { reason } : {}), ...(cause ? { code: cause } : {}),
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

export function recordMediaUploadDiagnostic(input: {
  error: unknown;
  mediaType: 'image' | 'file';
  sizeBytes?: number;
}): void {
  if (!recorder) return;
  const meta: Record<string, string> = { service: 'media', uploadKind: 'attachment', mediaType: input.mediaType, source: 'main' };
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
