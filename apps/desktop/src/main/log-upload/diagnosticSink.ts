import {
  bucketMediaSizeBytes,
  classifyMediaUploadErrorCode,
  classifySyncErrorCode,
  classifyTurnErrorCode,
  type StructuredDiagnosticEventInput,
  type TurnErrorInput,
} from '@cindy/maker-shared/diagnostic-events';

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
  code: string;
  rawError?: string;
  peerId?: string;
}): void {
  if (!recorder) return;
  const code = classifySyncErrorCode(input.rawError, input.code);
  // Teardown cleanup against an already-offline peer is expected and not an actionable sync error.
  if (input.operation === 'unsubscribe' && code === 'SYNC_OFFLINE') return;
  recordStructuredDiagnostic({
    level: 'warn',
    category: 'sync-error',
    code,
    message: 'device link operation failed',
    ...(input.peerId ? { peerId: input.peerId } : {}),
    meta: { service: 'device-link', action: input.operation, channel: input.channel, source: 'main' },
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
