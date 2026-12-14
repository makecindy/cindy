import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { ChatHistoryState, ChatHistoryStore } from '@cindy/maker-shared/chat-history';
import { registerBackgroundCacheFlusher } from '@/session/backgroundCacheFlushRegistry';
import { measureAndDigestUtf8, type HistoryDiskIO } from '@/session/historyDiskStore';

const WRITE_DEBOUNCE_MS = 1_000;

interface CommittedMeta {
  version: number | null;
  generation: string | null;
  stateDigest: string | null;
}

interface PendingWrite {
  version: number;
  generation: string;
  payload: string;
  isCurrent: () => boolean;
  timer: ReturnType<typeof setTimeout>;
}

const writes = new Map<string, Promise<unknown>>();
const committed = new Map<string, CommittedMeta>();
const pendingWrites = new Map<string, PendingWrite>();
let io: Promise<HistoryDiskIO> | undefined;
let epoch = 0;
let clearing: Promise<void> | undefined;
const disk = () => io ??= import('@/session/historyDiskStoreExpo')
  .then(({ createHistoryDiskIO }) => createHistoryDiskIO('chat-history-v1', { storage: 'cache' }))
  .catch(error => { io = undefined; throw error; });
const digestStateJson = (stateJson: string) => measureAndDigestUtf8(stateJson).digest;
async function persist(operation: () => Promise<void>) {
  try { await operation(); }
  catch (error) {
    void import('@/session/cacheWriteNotice').then(module => module.notifyCacheWriteFailure()).catch(() => undefined);
    throw error;
  }
}

function invalidateCommittedIfMatching(key: string, version: number, generation: string): void {
  const currentCommitted = committed.get(key);
  if (currentCommitted?.version === version && currentCommitted?.generation === generation) {
    committed.delete(key);
  }
}

async function flushPendingWriteLocked(files: HistoryDiskIO, key: string): Promise<void> {
  const pending = pendingWrites.get(key);
  if (!pending) return;
  pendingWrites.delete(key);
  clearTimeout(pending.timer);
  if (!pending.isCurrent()) {
    invalidateCommittedIfMatching(key, pending.version, pending.generation);
    return;
  }
  try {
    await persist(() => files.write(key, pending.payload));
  } catch (error) {
    invalidateCommittedIfMatching(key, pending.version, pending.generation);
    throw error;
  }
  if (!pending.isCurrent()) {
    invalidateCommittedIfMatching(key, pending.version, pending.generation);
    throw new Error('OWNER_CHANGED');
  }
}

function flushPendingWrite(key: string): Promise<void> {
  if (!pendingWrites.has(key)) return Promise.resolve();
  const run = (writes.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const latest = pendingWrites.get(key);
    if (!latest) return;
    if (!latest.isCurrent()) {
      pendingWrites.delete(key);
      clearTimeout(latest.timer);
      invalidateCommittedIfMatching(key, latest.version, latest.generation);
      return;
    }
    const files = await disk();
    await flushPendingWriteLocked(files, key);
  });
  const tracked = run.finally(() => { if (writes.get(key) === tracked) writes.delete(key); });
  writes.set(key, tracked);
  return tracked;
}

export function createMobileChatHistoryStore(owner: string, realm: string, endpoint: string, human: string, current: () => boolean): ChatHistoryStore {
  const generation = epoch;
  const versions = new Map<string, number | null>();
  const generations = new Map<string, string | null>();
  const isCurrent = () => !!owner && current() && generation === epoch && !clearing;
  const assertCurrent = () => { if (!isCurrent()) throw new Error('OWNER_CHANGED'); };
  function serial<T>(room: string, action: (files: HistoryDiskIO, key: string) => Promise<T>): Promise<T> {
    const key = `${bytesToHex(sha256(JSON.stringify([owner, realm, endpoint, human, room])))}.json`;
    const run = (writes.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      assertCurrent();
      const files = await disk(); assertCurrent();
      const result = await action(files, key);
      assertCurrent();
      return result;
    });
    const tracked = run.finally(() => { if (writes.get(key) === tracked) writes.delete(key); });
    writes.set(key, tracked);
    return tracked;
  }
  const decode = (text: string | null): { version: number; state: ChatHistoryState } | null => {
    if (!text) return null;
    try { const value = JSON.parse(text); return value?.state?.snapshot && value?.state?.generation && Number.isSafeInteger(value.version) ? value : null; }
    catch { return null; }
  };
  return {
    read: room => serial(room, async (files, key) => {
      await flushPendingWriteLocked(files, key).catch(() => undefined);
      const value = decode(await files.read(key));
      const stateDigest = value ? digestStateJson(JSON.stringify(value.state)) : null;
      versions.set(room, value?.version ?? null);
      generations.set(room, value?.state.generation ?? null);
      committed.set(key, { version: value?.version ?? null, generation: value?.state.generation ?? null, stateDigest });
      return value?.state;
    }),
    write: (room, state) => serial(room, async (files, key) => {
      const pendingBefore = pendingWrites.get(key);
      if (pendingBefore && !pendingBefore.isCurrent()) {
        pendingWrites.delete(key);
        clearTimeout(pendingBefore.timer);
        invalidateCommittedIfMatching(key, pendingBefore.version, pendingBefore.generation);
      }
      let old = versions.has(room) || pendingWrites.has(key) ? committed.get(key) : undefined;
      if (!old) {
        const value = decode(await files.read(key));
        const stateDigest = value ? digestStateJson(JSON.stringify(value.state)) : null;
        old = { version: value?.version ?? null, generation: value?.state.generation ?? null, stateDigest };
        committed.set(key, old);
      }
      if (old.version !== (versions.get(room) ?? null)
        || old.generation !== (generations.get(room) ?? null)) throw new Error('CHAT_CACHE_CONFLICT');
      assertCurrent();
      if (!state) {
        const pending = pendingWrites.get(key);
        if (pending) {
          pendingWrites.delete(key);
          clearTimeout(pending.timer);
        }
        await persist(() => files.remove(key));
        versions.set(room, null); generations.set(room, null);
        committed.set(key, { version: null, generation: null, stateDigest: null });
        return;
      }
      const stateJson = JSON.stringify(state);
      const stateDigest = digestStateJson(stateJson);
      if (old.version !== null && old.generation === state.generation && old.stateDigest === stateDigest) {
        return;
      }
      const version = (old.version ?? 0) + 1;
      const payload = `{"version":${version},"state":${stateJson}}`;
      versions.set(room, version); generations.set(room, state.generation);
      committed.set(key, { version, generation: state.generation, stateDigest });
      const existing = pendingWrites.get(key);
      if (existing) {
        existing.version = version;
        existing.generation = state.generation;
        existing.payload = payload;
        existing.isCurrent = isCurrent;
      } else {
        const timer = setTimeout(() => {
          void flushPendingWrite(key).catch(() => undefined);
        }, WRITE_DEBOUNCE_MS);
        pendingWrites.set(key, { version, generation: state.generation, payload, isCurrent, timer });
      }
    }),
  };
}

export const mobileChatHistoryStoreEpoch = () => epoch;

export async function flushMobileChatHistoryStore(): Promise<void> {
  while (pendingWrites.size > 0 || writes.size > 0) {
    const tasks: Array<Promise<unknown>> = [...writes.values()];
    for (const key of [...pendingWrites.keys()]) {
      tasks.push(flushPendingWrite(key));
    }
    if (tasks.length === 0) break;
    await Promise.allSettled(tasks);
  }
}

registerBackgroundCacheFlusher('chat-history', flushMobileChatHistoryStore);

export function clearMobileChatHistoryStore(): Promise<void> {
  if (clearing) return clearing;
  epoch++; committed.clear();
  for (const pending of pendingWrites.values()) clearTimeout(pending.timer);
  pendingWrites.clear();
  const pending = [...writes.values()];
  clearing = (async () => {
    await Promise.allSettled(pending);
    await persist(async () => {
      const files = await disk();
      const results = await Promise.allSettled((await files.files()).map(name => files.remove(name)));
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, 'Chat cache cleanup failed');
    });
  })().finally(() => { clearing = undefined; });
  return clearing;
}
