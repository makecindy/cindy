import { createHash } from 'node:crypto';
import type { DbClient } from '../localDb/client/DbClient.js';
import { runAsBackgroundDbRpc } from '../localDb/client/rpcAdmission.js';
import type {
  ChatCacheMessageEntry,
  ChatCacheProtectedRoom,
} from '../localDb/worker/opHandlers/chatCacheTx.js';
import type { ChatHistoryStore } from '@cindy/maker-shared/chat-history';

export const DEFAULT_CHAT_CACHE_MAX_ROOMS = 64;
export const DEFAULT_CHAT_CACHE_MAX_MESSAGES = 15_000;
export const DEFAULT_CHAT_CACHE_STALE_NAMESPACE_TTL_MS = 24 * 60 * 60 * 1000;
const PRUNE_BATCH_MAX_DELETE_ROWS = 500;
const PRUNE_MAX_BATCHES = 200;

export function chatCacheNamespace(endpoint: string, humanActorId: string, readerActorId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([endpoint.replace(/\/$/, ''), humanActorId, readerActorId]))
    .digest('hex');
}

export interface PruneChatHistoryCacheInput {
  endpoint: string;
  humanActorId: string;
  activeReaderIds: readonly string[];
  protectedRooms?: ReadonlyArray<{ readerActorId: string; roomId: string }>;
  current: () => boolean;
  now?: () => number;
  maxRooms?: number;
  maxMessages?: number;
  staleNamespaceTtlMs?: number;
  maxDeleteRowsPerBatch?: number;
  maxBatches?: number;
}

export interface PruneChatHistoryCacheOutcome {
  evictedRooms: number;
  deletedMessages: number;
  batches: number;
  completed: boolean;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

export async function pruneSqliteChatHistoryCache(
  db: DbClient,
  input: PruneChatHistoryCacheInput,
): Promise<PruneChatHistoryCacheOutcome> {
  if (!input.current()) {
    return { evictedRooms: 0, deletedMessages: 0, batches: 0, completed: false };
  }
  const keepNamespaces = [...new Set(input.activeReaderIds)].map(readerId =>
    chatCacheNamespace(input.endpoint, input.humanActorId, readerId),
  );
  const protectedRooms: ChatCacheProtectedRoom[] = (input.protectedRooms ?? []).map(entry => ({
    namespace: chatCacheNamespace(input.endpoint, input.humanActorId, entry.readerActorId),
    room: entry.roomId,
  }));
  const maxRooms = input.maxRooms ?? DEFAULT_CHAT_CACHE_MAX_ROOMS;
  const maxMessages = input.maxMessages ?? DEFAULT_CHAT_CACHE_MAX_MESSAGES;
  const staleNamespaceBeforeMs = (input.now ?? Date.now)() - (input.staleNamespaceTtlMs ?? DEFAULT_CHAT_CACHE_STALE_NAMESPACE_TTL_MS);
  const maxDeleteRows = input.maxDeleteRowsPerBatch ?? PRUNE_BATCH_MAX_DELETE_ROWS;
  const maxBatches = Math.max(1, Math.floor(input.maxBatches ?? PRUNE_MAX_BATCHES));

  let evictedRooms = 0;
  let deletedMessages = 0;
  let batches = 0;

  return runAsBackgroundDbRpc(async () => {
    for (let batch = 0; batch < maxBatches; batch += 1) {
      if (!input.current()) {
        return { evictedRooms, deletedMessages, batches, completed: false };
      }
      if (batch > 0) {
        await yieldToEventLoop();
        if (!input.current()) {
          return { evictedRooms, deletedMessages, batches, completed: false };
        }
      }
      const result = await db.tx('chatCache.execute', {
        action: 'prune',
        keepNamespaces,
        protectedRooms,
        maxRooms,
        maxMessages,
        staleNamespaceBeforeMs,
        maxDeleteRows,
      });
      batches += 1;
      evictedRooms += result.evictedRooms ?? 0;
      deletedMessages += result.deletedMessages ?? 0;
      if (!result.hasMore) {
        return { evictedRooms, deletedMessages, batches, completed: true };
      }
    }
    return { evictedRooms, deletedMessages, batches, completed: false };
  });
}

export function createSqliteChatHistoryStore(
  db: DbClient,
  endpoint: string,
  humanActorId: string,
  readerActorId: string,
  current: () => boolean,
  now: () => number = Date.now,
): ChatHistoryStore {
  const namespace = chatCacheNamespace(endpoint, humanActorId, readerActorId);
  const versions = new Map<string, number | null>();
  const generations = new Map<string, string | null>();
  const assertCurrent = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  return {
    async read(room) {
      assertCurrent();
      const result = await db.tx('chatCache.execute', { action: 'read', namespace, room });
      assertCurrent();
      versions.set(room, result.version);
      generations.set(room, result.state?.generation ?? null);
      return result.state;
    },
    async prepareClear(room) {
      assertCurrent();
      const result = await db.tx('chatCache.execute', { action: 'readVersion', namespace, room });
      assertCurrent();
      versions.set(room, result.version);
      generations.set(room, result.generation ?? null);
      return result.version !== null;
    },
    async write(room, state, delta) {
      assertCurrent();
      const prevVersion = versions.get(room) ?? null;
      const prevGeneration = generations.get(room) ?? null;
      const canUseDelta = state !== null
        && delta !== undefined
        && !delta.fullReplace
        && prevVersion !== null
        && prevGeneration !== null
        && prevGeneration === state.generation;
      let result;
      if (canUseDelta) {
        const { messages, ...roomState } = state;
        const upserted: ChatCacheMessageEntry[] = [];
        for (const id of delta.upsertedIds) {
          const message = messages[id];
          if (message) upserted.push({ id, message });
        }
        result = await db.tx('chatCache.execute', {
          action: 'writeDelta',
          namespace,
          room,
          version: prevVersion,
          generation: prevGeneration,
          state: roomState,
          upserted,
          removed: delta.removedIds,
          now: now(),
        });
      } else {
        result = await db.tx('chatCache.execute', {
          action: 'write',
          namespace,
          room,
          state,
          version: prevVersion,
          generation: prevGeneration,
          now: now(),
        });
      }
      assertCurrent();
      if (result.conflict) {
        versions.delete(room);
        generations.delete(room);
        throw new Error('CHAT_CACHE_CONFLICT');
      }
      versions.set(room, result.version);
      generations.set(room, state?.generation ?? null);
    },
  };
}
