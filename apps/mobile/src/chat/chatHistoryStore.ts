import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { ChatHistoryState, ChatHistoryStore } from '@cindy/maker-shared/chat-history';
import { registerBackgroundCacheFlusher } from '@/session/backgroundCacheFlushRegistry';
import type { HistoryDiskIO } from '@/session/historyDiskStore';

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
  rollback: () => void;
  onFlushFailure?: () => void;
}

const writes = new Map<string, Promise<unknown>>();
const committed = new Map<string, CommittedMeta>();
const pendingWrites = new Map<string, PendingWrite>();
let io: Promise<HistoryDiskIO> | undefined;
let epoch = 0;
let clearing: Promise<void> | undefined;
const disk = () => io ??= import('@/session/historyDiskStoreExpo')
  .then(({ createHistoryDiskIO }) => createHistoryDiskIO('chat-history-v1', { storage: 'cache', skipIdenticalWrites: false }))
  .catch(error => { io = undefined; throw error; });
export function prefetchChatHistoryDisk(): void {
  void disk().catch(() => undefined);
}
let crypto: Promise<typeof import('expo-crypto')> | undefined;
async function digestStateJson(stateJson: string): Promise<string | null> {
  try {
    const { CryptoDigestAlgorithm, digestStringAsync } = await (crypto ??= import('expo-crypto'));
    return await digestStringAsync(CryptoDigestAlgorithm.SHA256, stateJson);
  } catch {
    crypto = undefined;
    return null;
  }
}
const payloadOf = (version: number, stateJson: string) => `{"version":${version},"state":${stateJson}}`;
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

function rollbackPendingWrite(key: string, pending: PendingWrite): void {
  if (pendingWrites.get(key) === pending) {
    pendingWrites.delete(key);
  }
  clearTimeout(pending.timer);
  invalidateCommittedIfMatching(key, pending.version, pending.generation);
  pending.rollback();
}

function notifyPendingWriteFailure(pending: PendingWrite): void {
  if (!pending.isCurrent()) return;
  try {
    pending.onFlushFailure?.();
  } catch {
    return;
  }
}

async function flushPendingWriteLocked(files: HistoryDiskIO, key: string): Promise<void> {
  const pending = pendingWrites.get(key);
  if (!pending) return;
  pendingWrites.delete(key);
  clearTimeout(pending.timer);
  if (!pending.isCurrent()) {
    rollbackPendingWrite(key, pending);
    return;
  }
  try {
    await persist(() => files.write(key, pending.payload));
  } catch (error) {
    rollbackPendingWrite(key, pending);
    notifyPendingWriteFailure(pending);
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
      rollbackPendingWrite(key, latest);
      return;
    }
    let files: HistoryDiskIO;
    try {
      files = await disk();
    } catch (error) {
      rollbackPendingWrite(key, latest);
      notifyPendingWriteFailure(latest);
      throw error;
    }
    await flushPendingWriteLocked(files, key);
  });
  const tracked = run.finally(() => { if (writes.get(key) === tracked) writes.delete(key); });
  writes.set(key, tracked);
  return tracked;
}

export function createMobileChatHistoryStore(
  owner: string,
  realm: string,
  endpoint: string,
  human: string,
  current: () => boolean,
  onDeferredWriteError?: (room: string) => void,
): ChatHistoryStore {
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
  const readSaved = async (files: HistoryDiskIO, key: string) => {
    const text = await files.read(key);
    const value = decode(text);
    if (!text || !value) return { value: null, stateDigest: null };
    const prefix = payloadOf(value.version, '').slice(0, -1);
    const stateJson = text.startsWith(prefix) ? text.slice(prefix.length, -1) : JSON.stringify(value.state);
    return { value, stateDigest: await digestStateJson(stateJson) };
  };
  return {
    read: room => serial(room, async (files, key) => {
      await flushPendingWriteLocked(files, key).catch(() => undefined);
      const { value, stateDigest } = await readSaved(files, key);
      versions.set(room, value?.version ?? null);
      generations.set(room, value?.state.generation ?? null);
      committed.set(key, { version: value?.version ?? null, generation: value?.state.generation ?? null, stateDigest });
      return value?.state;
    }),
    write: (room, state) => serial(room, async (files, key) => {
      const pendingBefore = pendingWrites.get(key);
      if (pendingBefore && !pendingBefore.isCurrent()) {
        rollbackPendingWrite(key, pendingBefore);
      }
      let old = versions.has(room) || pendingWrites.has(key) ? committed.get(key) : undefined;
      if (!old) {
        const { value, stateDigest } = await readSaved(files, key);
        old = { version: value?.version ?? null, generation: value?.state.generation ?? null, stateDigest };
        committed.set(key, old);
      }
      if (old.version !== (versions.get(room) ?? null)
        || old.generation !== (generations.get(room) ?? null)) throw new Error('CHAT_CACHE_CONFLICT');
      assertCurrent();
      if (!state) {
        const pending = pendingWrites.get(key);
        if (pending) {
          rollbackPendingWrite(key, pending);
        }
        await persist(() => files.remove(key));
        versions.set(room, null); generations.set(room, null);
        committed.set(key, { version: null, generation: null, stateDigest: null });
        return;
      }
      const stateJson = JSON.stringify(state);
      const stateDigest = await digestStateJson(stateJson);
      assertCurrent();
      if (old.version !== null && old.generation === state.generation
        && stateDigest !== null && old.stateDigest === stateDigest) {
        return;
      }
      const hadVersion = versions.has(room);
      const prevVersion = versions.get(room) ?? null;
      const hadGeneration = generations.has(room);
      const prevGeneration = generations.get(room) ?? null;
      const version = (old.version ?? 0) + 1;
      const payload = payloadOf(version, stateJson);
      versions.set(room, version); generations.set(room, state.generation);
      committed.set(key, { version, generation: state.generation, stateDigest });
      const existing = pendingWrites.get(key);
      if (existing) {
        existing.version = version;
        existing.generation = state.generation;
        existing.payload = payload;
        existing.isCurrent = isCurrent;
        existing.onFlushFailure = onDeferredWriteError ? () => onDeferredWriteError(room) : undefined;
      } else {
        const timer = setTimeout(() => {
          void flushPendingWrite(key).catch(() => undefined);
        }, WRITE_DEBOUNCE_MS);
        const entry: PendingWrite = {
          version,
          generation: state.generation,
          payload,
          isCurrent,
          timer,
          rollback: () => {
            if (versions.get(room) !== entry.version || generations.get(room) !== entry.generation) return;
            if (hadVersion) versions.set(room, prevVersion);
            else versions.delete(room);
            if (hadGeneration) generations.set(room, prevGeneration);
            else generations.delete(room);
          },
          onFlushFailure: onDeferredWriteError ? () => onDeferredWriteError(room) : undefined,
        };
        pendingWrites.set(key, entry);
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
