import { Buffer } from 'node:buffer';

import {
  HOOK_PROTOCOL_VERSION,
  parseHookMessage,
  type TaskAckPayload,
  type TurnEndPayload,
} from '@cindy/slack-hook-protocol';

import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { companionUnavailableSessionId } from './companionDispatchFailure.js';

const FILE_VERSION = 1;
const MAX_ENTRY_BYTES = 8_000_000;
export const HOOK_REQUEST_LEDGER_LIMITS = { entries: 2_000, fileBytes: 32_000_000 } as const;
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
  prune?(): void;
}

interface LedgerFile {
  version: typeof FILE_VERSION;
  entries: HookTerminalRecord[];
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

function isCompanionUnavailableTerminal(requestId: string, ack: TaskAckPayload, turnEnd: TurnEndPayload): boolean {
  return ack.result === 'accepted'
    && ack.sessionId === companionUnavailableSessionId(requestId)
    && turnEnd.status === 'error'
    && turnEnd.sessionId === null;
}

export function isTerminalRecord(value: unknown): value is HookTerminalRecord {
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
    (value.turnEnd.sessionId === value.ack.sessionId
      || isCompanionUnavailableTerminal(value.requestId, value.ack, value.turnEnd))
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
  const maxEntries = Math.max(1, Math.floor(deps.maxEntries ?? HOOK_REQUEST_LEDGER_LIMITS.entries));
  const maxFileBytes = Math.max(1_024, Math.floor(deps.maxFileBytes ?? HOOK_REQUEST_LEDGER_LIMITS.fileBytes));
  const pendingTtlMs = Math.max(0, Math.floor(deps.pendingTtlMs ?? HOOK_TERMINAL_DELIVERY_TTL_MS));
  const now = deps.now ?? Date.now;
  let cachedEntries: HookTerminalRecord[] | undefined;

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
      cachedEntries = [];
      return cachedEntries;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      deps.log.warn('read hook request ledger failed (invalid-json)');
      cachedEntries = [];
      return cachedEntries;
    }
    if (!isRecord(parsed) || parsed.version !== FILE_VERSION || !Array.isArray(parsed.entries)) {
      deps.log.warn('read hook request ledger failed (invalid-shape)');
      cachedEntries = [];
      return cachedEntries;
    }
    cachedEntries = parsed.entries.filter(isTerminalRecord);
    return cachedEntries;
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
    let data: LedgerFile = { version: FILE_VERSION, entries: next };
    let serialized = JSON.stringify(data);
    const mediaBudget = () => next.reduce((sum, entry) => sum +
      (entry.media ?? []).reduce((bytes, ref) => bytes + Math.ceil(ref.bytes / 3) * 4, 0), 0);
    while (next.length > maxEntries || utf8ByteLength(serialized) + mediaBudget() > maxFileBytes) {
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
      data = { version: FILE_VERSION, entries: next };
      serialized = JSON.stringify(data);
    }

    try {
      atomicWriteFileSync(deps.filePath, `${serialized}\n`);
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
