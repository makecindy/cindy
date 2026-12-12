import { Buffer } from 'node:buffer';

import {
  HOOK_PROTOCOL_VERSION,
  parseHookMessage,
  type TaskAckPayload,
  type TurnEndPayload,
} from '@cindy/slack-hook-protocol';

import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

const FILE_VERSION = 1;
const DEFAULT_MAX_ENTRIES = 2_000;
const MAX_ENTRY_BYTES = 8_000_000;
const DEFAULT_MAX_FILE_BYTES = 32_000_000;
export const HOOK_TERMINAL_DELIVERY_TTL_MS = 24 * 60 * 60_000;

export function terminalDeliveryExpired(
  completedAt: number,
  nowMs: number,
  ttlMs: number = HOOK_TERMINAL_DELIVERY_TTL_MS,
): boolean {
  return nowMs - completedAt > ttlMs;
}

export interface HookMediaReference {
  url: string;
  refId: string;
  name: string | null;
  mimeType: string;
  bytes: number;
}

export interface HookTerminalRecord {
  media?: HookMediaReference[];
  mediaReleased?: true;
  connectionId: string;
  requestId: string;
  ack: TaskAckPayload;
  turnEnd?: TurnEndPayload;
  delivery: 'pending' | 'sent';
  completedAt: number;
}

export interface HookRequestLedger {
  get(connectionId: string, requestId: string): HookTerminalRecord | null;
  listPending(connectionId: string): HookTerminalRecord[];
  set(record: HookTerminalRecord): boolean;
  markSent(connectionId: string, requestId: string): boolean;
  cancellationStatus?(connectionId: string, requestId: string): 'cancelled' | 'clear' | 'unavailable';
  recordCancellation?(connectionId: string, requestId: string): boolean;
  listCancellations?(connectionId: string): string[] | null;
  removeCancellation?(connectionId: string, requestId: string): boolean;
  prune?(): void;
}

interface CancellationIntent {
  connectionId: string;
  requestId: string;
}

interface LedgerFile {
  version: 1 | 2;
  entries: HookTerminalRecord[];
  cancellations?: CancellationIntent[];
}

const CANCELLATION_PREFIX = '\u0000hook-cancellation:';
const CANCELLATION_ID = 'hook-cancellation';

function cancellationRecord(intents: CancellationIntent[]): HookTerminalRecord {
  return {
    connectionId: CANCELLATION_PREFIX + JSON.stringify(intents.map(item => [item.connectionId, item.requestId])),
    requestId: CANCELLATION_ID,
    ack: { requestId: CANCELLATION_ID, result: 'accepted', reason: null, sessionId: CANCELLATION_ID, queuePosition: null },
    turnEnd: { requestId: CANCELLATION_ID, externalKey: CANCELLATION_ID, sessionId: CANCELLATION_ID,
      status: 'cancelled', finalText: '', errorMessage: null, usage: { durationMs: null } },
    delivery: 'pending', completedAt: Number.MAX_VALUE,
  };
}

function parseCancellation(record: HookTerminalRecord): CancellationIntent[] | null {
  if (!record.connectionId.startsWith(CANCELLATION_PREFIX)) return null;
  try {
    const encoded: unknown = JSON.parse(record.connectionId.slice(CANCELLATION_PREFIX.length));
    const pairs = Array.isArray(encoded) && typeof encoded[0] === 'string' ? [encoded] : encoded;
    if (!Array.isArray(pairs) || !pairs.length || !pairs.every(pair => Array.isArray(pair) && pair.length === 2
      && pair.every(value => typeof value === 'string' && value.length > 0))) throw new Error('Invalid intent');
    const intents = pairs.map(pair => ({ connectionId: pair[0] as string, requestId: pair[1] as string }));
    const expected = cancellationRecord(intents);
    if (Array.isArray(encoded) && typeof encoded[0] === 'string') expected.connectionId = record.connectionId;
    if (JSON.stringify(record) === JSON.stringify(expected)) return intents;
  } catch { }
  throw new Error('Invalid cancellation record');
}

function serializeLedger(entries: HookTerminalRecord[], cancellations: CancellationIntent[]): string {
  return JSON.stringify({ version: FILE_VERSION, entries: [...entries, ...(cancellations.length ? [cancellationRecord(cancellations)] : [])] });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isAck(value: unknown): value is TaskAckPayload {
  const parsed = parseHookMessage({
    v: HOOK_PROTOCOL_VERSION,
    type: 'task.ack',
    id: 'hook-request-ledger-validation',
    ts: 0,
    payload: value,
  });
  return parsed.ok && parsed.message.type === 'task.ack';
}

function isTurnEnd(value: unknown): value is TurnEndPayload {
  const parsed = parseHookMessage({
    v: HOOK_PROTOCOL_VERSION,
    type: 'turn.end',
    id: 'hook-request-ledger-validation',
    ts: 0,
    payload: value,
  });
  return parsed.ok && parsed.message.type === 'turn.end';
}

function isTerminalRecord(value: unknown): value is HookTerminalRecord {
  if (!isRecord(value)) return false;
  if (
    typeof value.connectionId !== 'string' ||
    value.connectionId.length === 0 ||
    typeof value.requestId !== 'string' ||
    value.requestId.length === 0 ||
    !isAck(value.ack) ||
    (value.turnEnd !== undefined && !isTurnEnd(value.turnEnd)) ||
    (value.delivery !== 'pending' && value.delivery !== 'sent') ||
    typeof value.completedAt !== 'number' ||
    !Number.isFinite(value.completedAt)
  ) {
    return false;
  }
  if (value.mediaReleased !== undefined && value.mediaReleased !== true) return false;
  if (value.media !== undefined && (!Array.isArray(value.media) || value.media.length > 8
    || value.media.some((ref) => !isRecord(ref)
      || typeof ref.url !== 'string' || !/^cindy-media:\/\/blobs\/[a-f0-9]{64}\.[a-z0-9]+$/.test(ref.url)
      || typeof ref.refId !== 'string' || (ref.name !== null && typeof ref.name !== 'string') || typeof ref.mimeType !== 'string'
      || typeof ref.bytes !== 'number' || !Number.isInteger(ref.bytes) || ref.bytes <= 0 || ref.bytes > 15 * 1024 * 1024)
    || value.media.reduce((sum, ref) => sum + ref.bytes, 0) > 30 * 1024 * 1024)) return false;
  if (value.ack.requestId !== value.requestId) return false;
  if (value.ack.result === 'rejected') {
    return value.turnEnd === undefined && value.delivery === 'sent';
  }
  return (
    value.turnEnd !== undefined &&
    value.turnEnd.requestId === value.requestId &&
    value.turnEnd.sessionId === value.ack.sessionId
  );
}

function safeErrorCode(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string') return error.code;
  if (error instanceof SyntaxError) return 'invalid-json';
  return error instanceof Error ? error.name : 'unknown-error';
}

function sameRequest(
  entry: Pick<HookTerminalRecord, 'connectionId' | 'requestId'>,
  connectionId: string,
  requestId: string,
): boolean {
  return entry.connectionId === connectionId && entry.requestId === requestId;
}

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

export function createHookRequestLedger(deps: {
  filePath: string;
  log: { warn(msg: string): void };
  maxEntries?: number;
  maxFileBytes?: number;
  pendingTtlMs?: number;
  now?: () => number;
  releaseMedia?: (media: HookMediaReference[]) => Promise<void>;
}): HookRequestLedger {
  const maxEntries = Math.max(1, Math.floor(deps.maxEntries ?? DEFAULT_MAX_ENTRIES));
  const maxFileBytes = Math.max(1_024, Math.floor(deps.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES));
  const pendingTtlMs = Math.max(0, Math.floor(deps.pendingTtlMs ?? HOOK_TERMINAL_DELIVERY_TTL_MS));
  const now = deps.now ?? Date.now;
  let cachedEntries: HookTerminalRecord[] | undefined;
  let cancellations: CancellationIntent[] = [];

  function pendingExpired(entry: HookTerminalRecord, nowMs: number): boolean {
    return (
      entry.delivery === 'pending' &&
      terminalDeliveryExpired(entry.completedAt, nowMs, pendingTtlMs)
    );
  }

  function reclaimable(entry: HookTerminalRecord, nowMs: number): boolean {
    return entry.delivery === 'sent' || pendingExpired(entry, nowMs);
  }

  function readEntries(): HookTerminalRecord[] | null {
    if (cachedEntries !== undefined) return cachedEntries;
    let raw: string | null;
    try {
      raw = readAtomicFileSync(deps.filePath);
    } catch (error) {
      deps.log.warn(`read hook request ledger failed (${safeErrorCode(error)})`);
      return null;
    }
    if (raw === null) {
      cachedEntries = [];
      return cachedEntries;
    }
    if (utf8ByteLength(raw) > maxFileBytes) {
      deps.log.warn('read hook request ledger failed (file-too-large)');
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      deps.log.warn('read hook request ledger failed (invalid-json)');
      return null;
    }
    if (!isRecord(parsed) || (parsed.version !== FILE_VERSION && parsed.version !== 2) || !Array.isArray(parsed.entries)
      || !parsed.entries.every(isTerminalRecord) || (parsed.version === 2 && (!Array.isArray(parsed.cancellations)
        || !parsed.cancellations.every((item: unknown) => isRecord(item) && typeof item.connectionId === 'string'
          && item.connectionId.length > 0 && typeof item.requestId === 'string' && item.requestId.length > 0)))) {
      deps.log.warn('read hook request ledger failed (invalid-shape)');
      return null;
    }
    try {
      cancellations = parsed.version === 2 ? parsed.cancellations as CancellationIntent[] : [];
      const entries: HookTerminalRecord[] = [];
      for (const entry of parsed.entries) {
        const intent = parseCancellation(entry);
        if (intent) cancellations.push(...intent);
        else entries.push(entry);
      }
      cachedEntries = entries;
      return cachedEntries;
    } catch {
      deps.log.warn('read hook request ledger failed (invalid-cancellation)');
      return null;
    }
  }

  function release(media: HookMediaReference[] | undefined): void {
    if (media?.length) void deps.releaseMedia?.(media).catch(() => {
      deps.log.warn('hook media pin cleanup deferred to expiry');
    });
  }

  function withoutMedia(record: HookTerminalRecord): HookTerminalRecord {
    const { media: _media, ...rest } = record;
    if (!rest.turnEnd) return rest;
    const { attachments: _bytes, ...turnEnd } = rest.turnEnd;
    return { ...rest, turnEnd, ...((record.media?.length || _bytes?.length) ? { mediaReleased: true as const } : {}) };
  }

  function prune(): void {
    const entries = readEntries();
    if (!entries) return;
    for (const record of entries) {
      if ((record.media?.length || record.turnEnd?.attachments?.length) && reclaimable(record, now()))
        writeRecord(withoutMedia(record));
    }
  }

  function writeRecord(record: HookTerminalRecord): boolean {
    if (reclaimable(record, now())) record = withoutMedia(record);
    if (record.turnEnd?.attachments?.length) {
      deps.log.warn('write hook request ledger skipped (unmanaged-media)');
      return false;
    }
    if (!isTerminalRecord(record)) {
      deps.log.warn('write hook request ledger skipped (invalid-record)');
      return false;
    }
    const entries = readEntries();
    if (entries === null) return false;
    const recordSerialized = JSON.stringify(record);
    if (utf8ByteLength(recordSerialized) > MAX_ENTRY_BYTES) {
      deps.log.warn('write hook request ledger skipped (record-too-large)');
      return false;
    }

    const nowMs = now();
    const next = entries.filter(
      (entry) => !sameRequest(entry, record.connectionId, record.requestId),
    );
    next.push(record);
    let serialized = serializeLedger(next, cancellations);
    const mediaBudget = () => next.reduce((sum, entry) => sum +
      (entry.media ?? []).reduce((bytes, ref) => bytes + Math.ceil(ref.bytes / 3) * 4, 0), 0);
    while (next.length + Number(cancellations.length > 0) > maxEntries || utf8ByteLength(serialized) + 1 + mediaBudget() > maxFileBytes) {
      let removable = -1;
      let oldest = Number.POSITIVE_INFINITY;
      for (let index = 0; index < next.length; index += 1) {
        const entry = next[index];
        if (!reclaimable(entry, nowMs)) continue;
        if (sameRequest(entry, record.connectionId, record.requestId)) continue;
        if (entry.completedAt >= oldest) continue;
        oldest = entry.completedAt;
        removable = index;
      }
      if (removable < 0) {
        deps.log.warn('write hook request ledger skipped (pending-outbox-limit)');
        return false;
      }
      next.splice(removable, 1);
      serialized = serializeLedger(next, cancellations);
    }

    try {
      atomicWriteFileSync(deps.filePath, `${serialized}\n`, { durable: true });
      cachedEntries = next;
      const retained = new Set(next.flatMap((entry) => entry.media?.map((ref) => ref.refId) ?? []));
      release(entries.flatMap((entry) => entry.media ?? []).filter((ref) => !retained.has(ref.refId)));
      return true;
    } catch (error) {
      deps.log.warn(`write hook request ledger failed (${safeErrorCode(error)})`);
      return false;
    }
  }

  return {
    prune,
    get(connectionId, requestId) {
      prune();
      const entries = readEntries();
      if (entries === null) return null;
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (sameRequest(entry, connectionId, requestId)) return entry;
      }
      return null;
    },

    listPending(connectionId) {
      prune();
      const entries = readEntries();
      if (entries === null) return [];
      const nowMs = now();
      return entries
        .filter(
          (entry) =>
            entry.connectionId === connectionId &&
            entry.delivery === 'pending' &&
            !pendingExpired(entry, nowMs),
        )
        .sort((a, b) => a.completedAt - b.completedAt);
    },

    set: writeRecord,

    cancellationStatus(connectionId, requestId) {
      if (readEntries() === null) return 'unavailable';
      return cancellations.some(item => sameRequest(item, connectionId, requestId)) ? 'cancelled' : 'clear';
    },

    listCancellations(connectionId) {
      if (readEntries() === null) return null;
      return cancellations.filter(item => item.connectionId === connectionId).map(item => item.requestId);
    },

    removeCancellation(connectionId, requestId) {
      const entries = readEntries();
      if (entries === null) return false;
      const next = cancellations.filter(item => !sameRequest(item, connectionId, requestId));
      if (next.length === cancellations.length) return true;
      try {
        atomicWriteFileSync(deps.filePath, `${serializeLedger(entries, next)}\n`, { durable: true });
        cancellations = next;
        return true;
      } catch (error) {
        deps.log.warn(`remove hook cancellation failed (${safeErrorCode(error)})`);
        return false;
      }
    },

    recordCancellation(connectionId, requestId) {
      if (!connectionId || !requestId) return false;
      const entries = readEntries();
      if (entries === null) return false;
      if (cancellations.some(item => sameRequest(item, connectionId, requestId))) return true;
      const next = [...cancellations, { connectionId, requestId }];
      const retained = [...entries];
      let serialized = serializeLedger(retained, next);
      const mediaBytes = () => retained.reduce((sum, entry) => sum + (entry.media ?? [])
        .reduce((bytes, ref) => bytes + Math.ceil(ref.bytes / 3) * 4, 0), 0);
      while (retained.length + 1 > maxEntries || utf8ByteLength(serialized) + 1 + mediaBytes() > maxFileBytes) {
        const removable = retained.reduce((best, entry, index) => reclaimable(entry, now())
          && (best < 0 || entry.completedAt < retained[best].completedAt) ? index : best, -1);
        if (removable < 0) {
          deps.log.warn('write hook cancellation skipped (ledger-limit)');
          return false;
        }
        retained.splice(removable, 1);
        serialized = serializeLedger(retained, next);
      }
      try {
        atomicWriteFileSync(deps.filePath, `${serialized}\n`, { durable: true });
        cachedEntries = retained;
        cancellations = next;
        const retainedRefs = new Set(retained.flatMap(entry => entry.media?.map(ref => ref.refId) ?? []));
        release(entries.flatMap(entry => entry.media ?? []).filter(ref => !retainedRefs.has(ref.refId)));
        return true;
      } catch (error) {
        deps.log.warn(`write hook cancellation failed (${safeErrorCode(error)})`);
        return false;
      }
    },

    markSent(connectionId, requestId) {
      const entries = readEntries();
      if (entries === null) return false;
      const record = entries.findLast((entry) => sameRequest(entry, connectionId, requestId));
      if (!record) return false;
      if (record.delivery === 'sent') return true;
      return writeRecord({ ...record, delivery: 'sent' });
    },
  };
}
