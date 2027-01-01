import { PROTOCOL_VERSION, type Envelope } from './protocol.js';

export const DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT = 'reliable-transport-v1';

export const DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE = 'transport-timeout-close-v1';

export const DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM = 'reliable-link-confirm-v1';

export const DEVICE_LINK_CAPABILITY_COMPACT_MESSAGE_HISTORY_V1 = 'compact-message-history-v1';

export const DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1 = 'history-view-v1';
export const DEVICE_LINK_CAPABILITY_GITHUB_READ_V1 = 'github-read-v1';
export const DEVICE_LINK_CAPABILITY_QUEUE_EDIT_LOCK_ID_V1 = 'queue-edit-lock-id-v1';

export const DEVICE_LINK_TRANSPORT_ACK_CHANNEL = '__cindy/device-link/transport-ack';

export const DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2 = 'transport-ack-v2';
export const DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1 = 'read-deadline-v1';
export const MAX_TRANSPORT_READ_DEADLINE_MS = 3_600_000;
export const TRANSPORT_ACK_STREAM_PREFIX_CHARS = 12;
export const TRANSPORT_DELAYED_ACK_MS = 200;
export const TRANSPORT_DELAYED_ACK_MESSAGES = 2;
export const TRANSPORT_DELAYED_ACK_BYTES = 32 * 1024;

export const MAX_TRANSPORT_CHUNK_BYTES = 128 * 1024;
export const MAX_TRANSPORT_SEGMENTS = 64;
export const MAX_TRANSPORT_MESSAGE_BYTES = 4 * 1024 * 1024;
export const MAX_TRANSPORT_REASSEMBLY_BYTES = 16 * 1024 * 1024;
export const MAX_TRANSPORT_REASSEMBLIES = 16;
export const MAX_TRANSPORT_SEQUENCE_WINDOW = 64;
export const MAX_TRANSPORT_PENDING_MESSAGES = 64;
export const MAX_TRANSPORT_PENDING_BYTES = 16 * 1024 * 1024;
export const MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES = 8 * 1024 * 1024;
export const TRANSPORT_RETRY_INTERVAL_MS = 2_000;
export const TRANSPORT_MAX_RETRY_ATTEMPTS = 5;
export const TRANSPORT_RETRY_PASS_BUDGET = 8;
export const TRANSPORT_PENDING_PUSH_MAX_AGE_MS = 5 * 60_000;
export const TRANSPORT_ADAPTIVE_RETRY_MAX_MS = 10_000;

export interface RetransmitEstimate {
  srttMs: number | null;
  rttVarMs: number;
  deliveryBytesPerMs?: number;
}

const MIN_RETRANSMIT_DELIVERY_BYTES_PER_MS = 2;

export function updateDeliveryEstimate(
  estimate: RetransmitEstimate,
  bytes: number,
  elapsedMs: number,
  attempts = 1,
): void {
  if (
    bytes < 64 * 1024
    || !Number.isFinite(elapsedMs)
    || elapsedMs <= 0
    || !Number.isFinite(attempts)
    || attempts < 1
  ) {
    return;
  }
  const sample = bytes / elapsedMs;
  const previous = estimate.deliveryBytesPerMs;
  if (attempts <= 1) {
    estimate.deliveryBytesPerMs = previous === undefined ? sample : Math.min(sample, previous * 0.75 + sample * 0.25);
    return;
  }
  const boundedSample = Math.max(MIN_RETRANSMIT_DELIVERY_BYTES_PER_MS, sample);
  if (previous === undefined) {
    estimate.deliveryBytesPerMs = boundedSample;
    return;
  }
  if (boundedSample >= previous) return;
  estimate.deliveryBytesPerMs = 1 / (0.5 / previous + 0.5 / boundedSample);
}

export function updateRetransmitEstimate(estimate: RetransmitEstimate, sampleMs: number): void {
  const sample = Math.min(TRANSPORT_ADAPTIVE_RETRY_MAX_MS, Math.max(0, sampleMs));
  if (estimate.srttMs === null) {
    estimate.srttMs = sample;
    estimate.rttVarMs = sample / 2;
    return;
  }
  estimate.rttVarMs = 0.75 * estimate.rttVarMs + 0.25 * Math.abs(estimate.srttMs - sample);
  estimate.srttMs = 0.875 * estimate.srttMs + 0.125 * sample;
}

export function retransmitBaseMs(estimate: RetransmitEstimate, configuredMs: number): number {
  if (estimate.srttMs === null) return configuredMs;
  const adaptive = Math.min(
    TRANSPORT_ADAPTIVE_RETRY_MAX_MS,
    estimate.srttMs + 4 * estimate.rttVarMs,
  );
  return Math.max(configuredMs, adaptive);
}

export function reliableRetryDelayMs(
  estimate: RetransmitEstimate,
  configuredMs: number,
  sizeIntervals: number,
  attempts: number,
  bytes = 0,
): number {
  const backoff = Math.min(4, 2 ** Math.max(0, attempts - 1));
  const measuredDelivery = bytes >= 64 * 1024 && estimate.deliveryBytesPerMs
    ? bytes / estimate.deliveryBytesPerMs * 1.5 : 0;
  const delivery = Math.min(120_000,
    Math.max(configuredMs * sizeIntervals, measuredDelivery) * (bytes > 512 * 1024 ? backoff : 1));
  return Math.max(delivery, retransmitBaseMs(estimate, configuredMs) * backoff);
}

const TRANSPORT_MARKER = '__cindyDeviceLinkTransport';
const TRANSPORT_SKIP_MARKER = '__cindyDeviceLinkTransportSkip';
const TRANSPORT_VERSION = 1;

export interface ReliableTransportMeta {
  version: 1;
  streamId: string;
  seq: number;
  baseSeq?: number;
  deadlineMs?: number;
  segment?: {
    index: number;
    total: number;
    totalBytes: number;
  };
}

export interface ReliableTransportPayload {
  [TRANSPORT_MARKER]: ReliableTransportMeta;
  data: string;
}

export interface TransportAckPayload {
  streamId: string;
  ackSeq: number;
  linkRequestId?: string;
  streamPrefix?: true;
  delayed?: true;
}

export interface TransportSkipPayload {
  [TRANSPORT_SKIP_MARKER]: true;
}

export interface ParsedTransportPayload {
  meta: ReliableTransportMeta;
  data: string;
}

export function byteLength(text: string): number {
  const buf = (globalThis as { Buffer?: { byteLength?(value: string, encoding?: string): number } }).Buffer;
  if (buf && typeof buf.byteLength === 'function') {
    return buf.byteLength(text, 'utf8');
  }
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        bytes += 4;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function splitUtf8(text: string, maxBytes: number, knownTotalBytes?: number): string[] {
  if (maxBytes <= 0) throw new Error('maxBytes must be positive');
  if (text.length === 0) return [''];
  if (
    (knownTotalBytes !== undefined && knownTotalBytes <= maxBytes)
    || text.length * 3 <= maxBytes
  ) {
    return [text];
  }
  const chunks: string[] = [];
  let chunkStart = 0;
  let offset = 0;
  let chunkBytes = 0;
  while (offset < text.length) {
    const code = text.charCodeAt(offset);
    let step = 1;
    let charBytes: number;
    if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && offset + 1 < text.length) {
      const next = text.charCodeAt(offset + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        step = 2;
        charBytes = 4;
      } else {
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (offset > chunkStart && chunkBytes + charBytes > maxBytes) {
      chunks.push(text.slice(chunkStart, offset));
      chunkStart = offset;
      chunkBytes = 0;
    }
    if (charBytes > maxBytes) throw new Error('transport chunk size is smaller than one code point');
    offset += step;
    chunkBytes += charBytes;
  }
  if (offset > chunkStart) chunks.push(text.slice(chunkStart, offset));
  return chunks;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function makeTransportSkipPayload(): TransportSkipPayload {
  return { [TRANSPORT_SKIP_MARKER]: true };
}

export function isTransportSkipPayload(payload: unknown): payload is TransportSkipPayload {
  return isRecord(payload) && payload[TRANSPORT_SKIP_MARKER] === true;
}

export interface PreparedReliablePayload {
  totalBytes: number;
  chunks: readonly string[];
}

function assertStreamMeta(streamId: string, seq: number, baseSeq: number): void {
  if (
    !streamId
    || !Number.isSafeInteger(seq)
    || seq <= 0
    || !Number.isSafeInteger(baseSeq)
    || baseSeq <= 0
    || baseSeq > seq
  ) {
    throw new Error('invalid transport stream metadata');
  }
}

export function prepareReliablePayload(payload: unknown): PreparedReliablePayload {
  const json = JSON.stringify(payload);
  if (typeof json !== 'string') throw new Error('transport payload is not JSON serializable');
  const totalBytes = byteLength(json);
  if (totalBytes > MAX_TRANSPORT_MESSAGE_BYTES) {
    throw new Error(`transport payload exceeds ${MAX_TRANSPORT_MESSAGE_BYTES} bytes`);
  }
  const chunks = splitUtf8(json, MAX_TRANSPORT_CHUNK_BYTES, totalBytes);
  if (chunks.length > MAX_TRANSPORT_SEGMENTS) {
    throw new Error(`transport payload exceeds ${MAX_TRANSPORT_SEGMENTS} segments`);
  }
  return { totalBytes, chunks };
}

export function buildReliableFrames(
  env: Envelope,
  prepared: PreparedReliablePayload,
  streamId: string,
  seq: number,
  baseSeq = 1,
  deadlineMs?: number,
): Envelope[] {
  assertStreamMeta(streamId, seq, baseSeq);
  const validDeadlineMs =
    typeof deadlineMs === 'number'
    && Number.isSafeInteger(deadlineMs)
    && deadlineMs > 0
    && deadlineMs <= MAX_TRANSPORT_READ_DEADLINE_MS
      ? deadlineMs
      : undefined;
  const { chunks, totalBytes } = prepared;
  return chunks.map((data, index) => {
    const meta: ReliableTransportMeta = {
      version: TRANSPORT_VERSION,
      streamId,
      seq,
      ...(baseSeq > 1 ? { baseSeq } : {}),
      ...(validDeadlineMs !== undefined && index === 0 ? { deadlineMs: validDeadlineMs } : {}),
      ...(chunks.length > 1
        ? { segment: { index, total: chunks.length, totalBytes } }
        : {}),
    };
    return {
      ...env,
      payload: {
        [TRANSPORT_MARKER]: meta,
        data,
      } satisfies ReliableTransportPayload,
    };
  });
}

export function encodeReliableFrames(
  env: Envelope,
  streamId: string,
  seq: number,
  baseSeq = 1,
  deadlineMs?: number,
): Envelope[] {
  assertStreamMeta(streamId, seq, baseSeq);
  return buildReliableFrames(env, prepareReliablePayload(env.payload), streamId, seq, baseSeq, deadlineMs);
}

export function parseTransportPayload(payload: unknown): ParsedTransportPayload | null {
  if (!isRecord(payload)) return null;
  const rawMeta = payload[TRANSPORT_MARKER];
  if (!isRecord(rawMeta) || rawMeta.version !== TRANSPORT_VERSION) return null;
  const streamId = rawMeta.streamId;
  const seq = rawMeta.seq;
  const baseSeq = rawMeta.baseSeq === undefined ? 1 : rawMeta.baseSeq;
  if (
    typeof streamId !== 'string' ||
    streamId.length < 1 ||
    streamId.length > 128 ||
    typeof seq !== 'number' ||
    !Number.isSafeInteger(seq) ||
    seq <= 0 ||
    typeof baseSeq !== 'number' ||
    !Number.isSafeInteger(baseSeq) ||
    baseSeq <= 0 ||
    baseSeq > seq ||
    typeof payload.data !== 'string'
  ) {
    return null;
  }
  const deadlineMs =
    typeof rawMeta.deadlineMs === 'number'
    && Number.isSafeInteger(rawMeta.deadlineMs)
    && rawMeta.deadlineMs > 0
    && rawMeta.deadlineMs <= MAX_TRANSPORT_READ_DEADLINE_MS
      ? rawMeta.deadlineMs
      : undefined;
  const segment = rawMeta.segment;
  if (segment !== undefined) {
    if (!isRecord(segment)) return null;
    const index = segment.index;
    const total = segment.total;
    const totalBytes = segment.totalBytes;
    if (
      typeof index !== 'number' ||
      typeof total !== 'number' ||
      typeof totalBytes !== 'number' ||
      !Number.isSafeInteger(index) ||
      !Number.isSafeInteger(total) ||
      !Number.isSafeInteger(totalBytes) ||
      index < 0 ||
      total < 2 ||
      index >= total ||
      total > MAX_TRANSPORT_SEGMENTS ||
      totalBytes < 0 ||
      totalBytes > MAX_TRANSPORT_MESSAGE_BYTES ||
      totalBytes <= MAX_TRANSPORT_CHUNK_BYTES ||
      totalBytes > total * MAX_TRANSPORT_CHUNK_BYTES
    ) {
      return null;
    }
    return {
      meta: {
        version: TRANSPORT_VERSION,
        streamId,
        seq,
        ...(baseSeq > 1 ? { baseSeq } : {}),
        ...(deadlineMs !== undefined ? { deadlineMs } : {}),
        segment: {
          index,
          total,
          totalBytes,
        },
      },
      data: payload.data,
    };
  }
  return {
    meta: {
      version: TRANSPORT_VERSION,
      streamId,
      seq,
      ...(baseSeq > 1 ? { baseSeq } : {}),
      ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    },
    data: payload.data,
  };
}

export function decodeTransportJson(json: string, expectedBytes?: number): unknown {
  if (expectedBytes !== undefined && byteLength(json) !== expectedBytes) {
    throw new Error('transport payload byte length mismatch');
  }
  return JSON.parse(json);
}

export function makeTransportAck(
  dst: string,
  streamId: string,
  ackSeq: number,
  linkRequestId?: string,
  compact = false,
  delayed = false,
): Envelope {
  return {
    v: PROTOCOL_VERSION,
    kind: 'push',
    dst,
    payload: {
      channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
      payload: compact
        ? {
            s: streamId.slice(0, TRANSPORT_ACK_STREAM_PREFIX_CHARS),
            a: ackSeq,
            ...(linkRequestId ? { l: linkRequestId.slice(0, TRANSPORT_ACK_STREAM_PREFIX_CHARS) } : {}),
            ...(delayed ? { d: 1 } : {}),
          }
        : {
            streamId,
            ackSeq,
            ...(linkRequestId ? { linkRequestId } : {}),
            ...(delayed ? { delayed: true as const } : {}),
          } satisfies TransportAckPayload,
    },
  };
}

export function parseTransportAck(env: Envelope): TransportAckPayload | null {
  if (env.kind !== 'push' || !isRecord(env.payload)) return null;
  if (env.payload.channel !== DEVICE_LINK_TRANSPORT_ACK_CHANNEL) return null;
  const payload = env.payload.payload;
  if (isRecord(payload) && payload.streamId === undefined && typeof payload.s === 'string') {
    const prefix = payload.s;
    const seq = payload.a;
    const link = payload.l;
    if (prefix.length < 8 || prefix.length > 128 || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return null;
    if (link !== undefined && (typeof link !== 'string' || link.length < 8 || link.length > 128)) return null;
    return { streamId: prefix, ackSeq: seq, streamPrefix: true, ...(link !== undefined ? { linkRequestId: link } : {}),
      ...(payload.d === 1 ? { delayed: true as const } : {}) };
  }
  const streamId = isRecord(payload) ? payload.streamId : undefined;
  const ackSeq = isRecord(payload) ? payload.ackSeq : undefined;
  const linkRequestId = isRecord(payload) ? payload.linkRequestId : undefined;
  if (
    typeof streamId !== 'string' ||
    typeof ackSeq !== 'number' ||
    !Number.isSafeInteger(ackSeq) ||
    ackSeq < 0 ||
    (linkRequestId !== undefined && (
      typeof linkRequestId !== 'string'
      || linkRequestId.length < 1
      || linkRequestId.length > 256
    ))
  ) {
    return null;
  }
  return {
    ...(isRecord(payload) && payload.delayed === true ? { delayed: true as const } : {}),
    streamId,
    ackSeq,
    ...(typeof linkRequestId === 'string' ? { linkRequestId } : {}),
  };
}
