import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import type { BotGroupThreadSummary } from '../../shared/botGroupChat.js';

const MAX_BYTES = 1024 * 1024;
const MAX_MEMORY_ROOMS = 24;
export const THREAD_INDEX_CACHE_MAX_ENTRIES = 120;
const WRITE_DELAY_MS = 400;

export interface CachedThreadIndexEntry {
  summary: BotGroupThreadSummary;
  /** Reply count at which this entry's replies were last fully summarized. */
  hydratedReplyCount: number;
  /** True once the root message body/author was resolved (not a placeholder). */
  rootResolved: boolean;
  /** Highest known message sequence folded into this entry (root or reply). */
  latestSeq: string;
  /** Root message revision when summarized, if known. */
  rootRevision?: number;
  /** Marked true when a message in this thread was edited/deleted until re-summarized. */
  dirty?: boolean;
}

export interface CachedRoomThreadIndex {
  version: 1;
  roomId: string;
  /** Highest room cursor whose main-chat/thread messages are folded into `entries`. */
  cursor: string;
  /** True once bounded historical discovery completed for this room. */
  backfillComplete: boolean;
  /** Oldest main-chat seq scanned during historical discovery, or null if none. */
  backfillFloorSeq: string | null;
  entries: Record<string, CachedThreadIndexEntry>;
}

const isSeq = (value: unknown): value is string => typeof value === 'string' && /^\d{1,30}$/.test(value);

function isValidEntry(value: unknown): value is CachedThreadIndexEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<CachedThreadIndexEntry>;
  const summary = entry.summary as Partial<BotGroupThreadSummary> | undefined;
  return !!summary
    && typeof summary.rootId === 'string'
    && typeof summary.rootAuthorName === 'string'
    && (summary.rootAuthorBotId === null || typeof summary.rootAuthorBotId === 'string')
    && typeof summary.rootText === 'string'
    && typeof summary.replyCount === 'number'
    && Number.isFinite(summary.replyCount)
    && typeof entry.hydratedReplyCount === 'number'
    && Number.isFinite(entry.hydratedReplyCount)
    && typeof entry.rootResolved === 'boolean'
    && isSeq(entry.latestSeq);
}

function isValidIndex(value: unknown, roomId: string): value is CachedRoomThreadIndex {
  if (!value || typeof value !== 'object') return false;
  const parsed = value as Partial<CachedRoomThreadIndex>;
  if (parsed.version !== 1 || parsed.roomId !== roomId || !isSeq(parsed.cursor) || typeof parsed.backfillComplete !== 'boolean') {
    return false;
  }
  if (parsed.backfillFloorSeq !== null && !isSeq(parsed.backfillFloorSeq)) return false;
  if (!parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) return false;
  for (const [key, entry] of Object.entries(parsed.entries)) {
    if (!isValidEntry(entry) || entry.summary.rootId !== key) return false;
  }
  return true;
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Disposable per-room thread index cache for instant 话题列表 opening.
 * Memory-cached (LRU) with coalesced async atomic disk persistence, isolated per
 * owner + endpoint + actor, and cleared immediately on revocation or room reset.
 */
export function createChatThreadIndexCache(
  endpoint: string,
  actorId: () => string,
  current: () => boolean,
) {
  const memory = new Map<string, CachedRoomThreadIndex | null>();
  const loading = new Map<string, Promise<CachedRoomThreadIndex | null>>();
  const roomEpochs = new Map<string, number>();
  const pendingWrites = new Map<string, { raw: string; epoch: number; timer: ReturnType<typeof setTimeout> | null }>();
  const inFlightWrites = new Map<string, Promise<void>>();
  const lastSavedRaw = new Map<string, string>();
  let disposed = false;

  const normalizedEndpoint = endpoint.replace(/\/$/, '');
  const bumpRoomEpoch = (roomId: string) => {
    const next = (roomEpochs.get(roomId) ?? 0) + 1;
    roomEpochs.set(roomId, next);
    return next;
  };
  const roomEpoch = (roomId: string) => roomEpochs.get(roomId) ?? 0;

  function resolvePath(roomId: string): { dir: string; file: string } | null {
    const self = actorId();
    if (!self || disposed || !current()) return null;
    try {
      const dir = ownerScopedUserDataPath('chat-thread-index', hash(`${normalizedEndpoint}\0${self}`));
      return { dir, file: path.join(dir, `${hash(roomId)}.json`) };
    } catch {
      return null;
    }
  }

  function remember(roomId: string, value: CachedRoomThreadIndex | null) {
    memory.delete(roomId);
    memory.set(roomId, value);
    while (memory.size > MAX_MEMORY_ROOMS) {
      const oldest = memory.keys().next().value;
      if (oldest === undefined) break;
      memory.delete(oldest);
      lastSavedRaw.delete(oldest);
    }
  }

  async function commitWrite(roomId: string): Promise<void> {
    if (inFlightWrites.has(roomId)) return inFlightWrites.get(roomId);
    const task = (async () => {
      while (!disposed && current()) {
        const queued = pendingWrites.get(roomId);
        if (!queued || queued.timer !== null) break;
        pendingWrites.delete(roomId);
        if (queued.epoch !== roomEpoch(roomId)) continue;
        const target = resolvePath(roomId);
        if (!target) break;
        const temp = `${target.file}.tmp.${process.pid}.${randomUUID()}`;
        try {
          await mkdir(target.dir, { recursive: true, mode: 0o700 });
          if (disposed || !current() || queued.epoch !== roomEpoch(roomId)) break;
          await writeFile(temp, queued.raw, { encoding: 'utf8', mode: 0o600 });
          if (disposed || !current() || queued.epoch !== roomEpoch(roomId)) {
            await rm(temp, { force: true }).catch(() => undefined);
            break;
          }
          await rename(temp, target.file);
          lastSavedRaw.set(roomId, queued.raw);
        } catch {
          await rm(temp, { force: true }).catch(() => undefined);
        }
      }
    })();
    inFlightWrites.set(roomId, task);
    void task.finally(() => {
      if (inFlightWrites.get(roomId) === task) inFlightWrites.delete(roomId);
    });
    return task;
  }

  function scheduleWrite(roomId: string, index: CachedRoomThreadIndex) {
    if (disposed || !current()) return;
    const raw = JSON.stringify(index);
    if (Buffer.byteLength(raw) > MAX_BYTES) return;
    if (lastSavedRaw.get(roomId) === raw && !pendingWrites.has(roomId)) return;
    const existing = pendingWrites.get(roomId);
    if (existing?.timer) clearTimeout(existing.timer);
    const epoch = roomEpoch(roomId);
    const entry: { raw: string; epoch: number; timer: ReturnType<typeof setTimeout> | null } = {
      raw,
      epoch,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void commitWrite(roomId);
    }, WRITE_DELAY_MS);
    entry.timer.unref?.();
    pendingWrites.set(roomId, entry);
  }

  return {
    /** Zero-I/O synchronous memory lookup; returns `undefined` if not yet loaded from disk. */
    peek(roomId: string): CachedRoomThreadIndex | null | undefined {
      if (disposed || !current()) return undefined;
      if (!memory.has(roomId)) return undefined;
      const value = memory.get(roomId) ?? null;
      // Touch LRU order.
      memory.delete(roomId);
      memory.set(roomId, value);
      return value;
    },

    /** Loads from memory if present, otherwise performs one bounded async disk read. */
    async load(roomId: string): Promise<CachedRoomThreadIndex | null> {
      if (disposed || !current()) return null;
      if (memory.has(roomId)) return this.peek(roomId) ?? null;
      const existing = loading.get(roomId);
      if (existing) return existing;
      const startedEpoch = roomEpoch(roomId);
      const task = (async (): Promise<CachedRoomThreadIndex | null> => {
        const target = resolvePath(roomId);
        if (!target) return null;
        try {
          const raw = await readFile(target.file, 'utf8');
          if (disposed || !current() || roomEpoch(roomId) !== startedEpoch) return null;
          if (!raw || Buffer.byteLength(raw) > MAX_BYTES) {
            remember(roomId, null);
            return null;
          }
          const parsed = JSON.parse(raw);
          if (!isValidIndex(parsed, roomId)) {
            remember(roomId, null);
            return null;
          }
          remember(roomId, parsed);
          lastSavedRaw.set(roomId, raw);
          return parsed;
        } catch {
          if (!disposed && current() && roomEpoch(roomId) === startedEpoch) remember(roomId, null);
          return null;
        }
      })();
      loading.set(roomId, task);
      void task.finally(() => {
        if (loading.get(roomId) === task) loading.delete(roomId);
      });
      return task;
    },

    /** Updates memory immediately and coalesces an async disk write when content changed. */
    save(roomId: string, index: CachedRoomThreadIndex): void {
      if (disposed || !current()) return;
      remember(roomId, index);
      scheduleWrite(roomId, index);
    },

    /** Immediately revokes memory and disk state for a room (leave, hide, 403/404, RESET_REQUIRED). */
    forget(roomId: string): void {
      bumpRoomEpoch(roomId);
      const pending = pendingWrites.get(roomId);
      if (pending?.timer) clearTimeout(pending.timer);
      pendingWrites.delete(roomId);
      lastSavedRaw.delete(roomId);
      memory.set(roomId, null);
      const target = resolvePath(roomId);
      if (target) {
        const previous = inFlightWrites.get(roomId);
        const removal = (previous ? previous.catch(() => undefined) : Promise.resolve())
          .then(() => rm(target.file, { force: true }).catch(() => undefined));
        inFlightWrites.set(roomId, removal);
        void removal.finally(() => {
          if (inFlightWrites.get(roomId) === removal) inFlightWrites.delete(roomId);
        });
      }
    },

    /** Flushes any debounced writes immediately (used in tests and clean teardown). */
    async flush(): Promise<void> {
      const rooms = [...pendingWrites.keys()];
      for (const roomId of rooms) {
        const pending = pendingWrites.get(roomId);
        if (pending?.timer) {
          clearTimeout(pending.timer);
          pending.timer = null;
        }
      }
      await Promise.all(rooms.map(roomId => commitWrite(roomId)));
      await Promise.all([...inFlightWrites.values()]);
    },

    dispose(): void {
      disposed = true;
      for (const pending of pendingWrites.values()) if (pending.timer) clearTimeout(pending.timer);
      pendingWrites.clear();
      loading.clear();
      memory.clear();
      lastSavedRaw.clear();
    },
  };
}

export type ChatThreadIndexCache = ReturnType<typeof createChatThreadIndexCache>;
