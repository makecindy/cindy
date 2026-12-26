import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import type { BotGroupThreadSummary } from '../../shared/botGroupChat.js';

const MAX_BYTES = 1024 * 1024;
const MAX_MEMORY_ROOMS = 24;
export const THREAD_INDEX_CACHE_VERSION = 2;
export const THREAD_INDEX_CACHE_MAX_ENTRIES = 120;
export const THREAD_INDEX_CACHE_MAX_DELETED_ROOTS = 200;
const WRITE_DELAY_MS = 400;

export interface CachedThreadIndexEntry {
  summary: BotGroupThreadSummary;
  hydratedReplyCount: number;
  rootResolved: boolean;
  latestSeq: string;
  dirty?: boolean;
}

export interface CachedRoomThreadIndex {
  version: typeof THREAD_INDEX_CACHE_VERSION;
  roomId: string;
  historyRevision?: string;
  cursor: string;
  backfillComplete: boolean;
  deletedRootIds?: string[];
  entries: Record<string, CachedThreadIndexEntry>;
}

const isSeq = (v: unknown): v is string => typeof v === 'string' && /^\d{1,30}$/.test(v);
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function isValidIndex(value: unknown, roomId: string): value is CachedRoomThreadIndex {
  const p = value as Partial<CachedRoomThreadIndex> | null;
  if (!p || p.version !== THREAD_INDEX_CACHE_VERSION || p.roomId !== roomId || !isSeq(p.cursor) || typeof p.backfillComplete !== 'boolean') return false;
  if (p.historyRevision !== undefined && (typeof p.historyRevision !== 'string' || !p.historyRevision)) return false;
  if (p.deletedRootIds !== undefined && (!Array.isArray(p.deletedRootIds) || !p.deletedRootIds.every(id => typeof id === 'string' && id.length > 0))) return false;
  if (!p.entries || typeof p.entries !== 'object' || Array.isArray(p.entries)) return false;
  return Object.entries(p.entries).every(([k, e]) =>
    !!e?.summary && e.summary.rootId === k && typeof e.summary.rootText === 'string'
    && typeof e.summary.replyCount === 'number' && typeof e.hydratedReplyCount === 'number'
    && typeof e.rootResolved === 'boolean' && isSeq(e.latestSeq));
}

interface ThreadIndexWriter {
  readonly canCommit: () => boolean;
}

const permits = (writer: ThreadIndexWriter | undefined) => !writer || writer.canCommit();

const fileTurns = new Map<string, Promise<void>>();

function onFileTurn<T>(file: string, work: () => Promise<T>): Promise<T> {
  const turn = (fileTurns.get(file) ?? Promise.resolve()).then(work);
  const settled = turn.then(() => undefined, () => undefined);
  fileTurns.set(file, settled);
  void settled.then(() => { if (fileTurns.get(file) === settled) fileTurns.delete(file); });
  return turn;
}

export function createChatThreadIndexCache(endpoint: string, actorId: () => string, current: () => boolean, namespace = 'chat-thread-index') {
  const memory = new Map<string, CachedRoomThreadIndex | null>();
  const loading = new Map<string, Promise<CachedRoomThreadIndex | null>>();
  const epochs = new Map<string, number>();
  const pending = new Map<string, { raw: string; epoch: number; timer: ReturnType<typeof setTimeout> | null; writer?: ThreadIndexWriter }>();
  const inFlight = new Map<string, Promise<void>>();
  const removals = new Set<Promise<void>>();
  const lastSaved = new Map<string, string>();
  const writers = new Map<string, ThreadIndexWriter>();
  const base = endpoint.replace(/\/$/, '');
  let disposed = false;

  const epochOf = (roomId: string) => epochs.get(roomId) ?? 0;
  const targetOf = (roomId: string) => {
    const self = actorId();
    if (!self || disposed || !current()) return null;
    try {
      const dir = ownerScopedUserDataPath(namespace, sha256(`${base}\0${self}`));
      return { dir, file: path.join(dir, `${sha256(roomId)}.json`) };
    } catch { return null; }
  };
  const remember = (roomId: string, value: CachedRoomThreadIndex | null) => {
    memory.delete(roomId);
    memory.set(roomId, value);
    while (memory.size > MAX_MEMORY_ROOMS) {
      const oldest = memory.keys().next().value!;
      memory.delete(oldest);
      lastSaved.delete(oldest);
      writers.delete(oldest);
    }
  };
  const trusted = (roomId: string) => {
    if (permits(writers.get(roomId))) return true;
    writers.delete(roomId);
    memory.delete(roomId);
    return false;
  };
  const commit = (roomId: string): Promise<void> => {
    const existing = inFlight.get(roomId);
    if (existing) return existing;
    const task = (async () => {
      while (!disposed && current()) {
        const queued = pending.get(roomId);
        if (!queued || queued.timer !== null) break;
        pending.delete(roomId);
        if (queued.epoch !== epochOf(roomId) || !permits(queued.writer)) continue;
        const target = targetOf(roomId);
        if (!target) break;
        const live = () => !disposed && current() && queued.epoch === epochOf(roomId) && permits(queued.writer);
        const proceed = await onFileTurn(target.file, async () => {
          const temp = `${target.file}.tmp.${process.pid}.${randomUUID()}`;
          try {
            await mkdir(target.dir, { recursive: true, mode: 0o700 });
            if (!live()) return false;
            await writeFile(temp, queued.raw, { encoding: 'utf8', mode: 0o600 });
            if (!live()) { await rm(temp, { force: true }).catch(() => undefined); return false; }
            await rename(temp, target.file);
            lastSaved.set(roomId, queued.raw);
          } catch { await rm(temp, { force: true }).catch(() => undefined); }
          return true;
        });
        if (!proceed) break;
      }
    })();
    inFlight.set(roomId, task);
    void task.finally(() => { if (inFlight.get(roomId) === task) inFlight.delete(roomId); });
    return task;
  };

  return {
    peek(roomId: string): CachedRoomThreadIndex | null | undefined {
      if (disposed || !current() || !memory.has(roomId) || !trusted(roomId)) return undefined;
      const value = memory.get(roomId) ?? null;
      remember(roomId, value);
      return value;
    },
    async load(roomId: string): Promise<CachedRoomThreadIndex | null> {
      if (disposed || !current()) return null;
      if (memory.has(roomId) && trusted(roomId)) return this.peek(roomId) ?? null;
      const inflight = loading.get(roomId);
      if (inflight) return inflight;
      const started = epochOf(roomId);
      const task = (async () => {
        const target = targetOf(roomId);
        if (!target) return null;
        try {
          const raw = await onFileTurn(target.file, () => readFile(target.file, 'utf8'));
          if (disposed || !current() || epochOf(roomId) !== started) return null;
          const parsed = raw && Buffer.byteLength(raw) <= MAX_BYTES ? JSON.parse(raw) : null;
          const valid = isValidIndex(parsed, roomId) ? parsed : null;
          writers.delete(roomId);
          remember(roomId, valid);
          if (valid) lastSaved.set(roomId, raw);
          return valid;
        } catch {
          if (!disposed && current() && epochOf(roomId) === started) remember(roomId, null);
          return null;
        }
      })();
      loading.set(roomId, task);
      void task.finally(() => { if (loading.get(roomId) === task) loading.delete(roomId); });
      return task;
    },
    save(roomId: string, index: CachedRoomThreadIndex, canCommit?: () => boolean): void {
      if (disposed || !current() || (!canCommit && !trusted(roomId))) return;
      const writer = canCommit ? { canCommit } : writers.get(roomId);
      if (writer) writers.set(roomId, writer);
      else writers.delete(roomId);
      remember(roomId, index);
      const raw = JSON.stringify(index);
      if (Buffer.byteLength(raw) > MAX_BYTES || (lastSaved.get(roomId) === raw && !pending.has(roomId))) return;
      const prev = pending.get(roomId);
      if (prev?.timer) clearTimeout(prev.timer);
      const entry = { raw, epoch: epochOf(roomId), timer: null as ReturnType<typeof setTimeout> | null, writer };
      entry.timer = setTimeout(() => { entry.timer = null; void commit(roomId); }, WRITE_DELAY_MS);
      entry.timer.unref?.();
      pending.set(roomId, entry);
    },
    forget(roomId: string): void {
      epochs.set(roomId, epochOf(roomId) + 1);
      const prev = pending.get(roomId);
      if (prev?.timer) clearTimeout(prev.timer);
      pending.delete(roomId);
      lastSaved.delete(roomId);
      writers.delete(roomId);
      memory.set(roomId, null);
      const target = targetOf(roomId);
      if (target) {
        const removal = onFileTurn(target.file, () => rm(target.file, { force: true }).catch(() => undefined));
        removals.add(removal);
        void removal.finally(() => removals.delete(removal));
      }
    },
    async flush(): Promise<void> {
      const rooms = [...pending.keys()];
      for (const roomId of rooms) {
        const entry = pending.get(roomId);
        if (entry?.timer) { clearTimeout(entry.timer); entry.timer = null; }
      }
      await Promise.all(rooms.map(commit));
      await Promise.all([...inFlight.values(), ...removals]);
    },
    dispose(): void {
      disposed = true;
      for (const entry of pending.values()) if (entry.timer) clearTimeout(entry.timer);
      pending.clear(); loading.clear(); memory.clear(); lastSaved.clear(); writers.clear();
    },
  };
}
