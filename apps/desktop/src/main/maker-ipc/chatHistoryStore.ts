import { createHash } from 'node:crypto';
import type { DbClient } from '../localDb/client/DbClient.js';
import type { ChatCacheMessageEntry } from '../localDb/worker/opHandlers/chatCacheTx.js';
import type { ChatHistoryStore } from '@cindy/maker-shared/chat-history';

export function chatCacheNamespace(endpoint: string, humanActorId: string, readerActorId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([endpoint.replace(/\/$/, ''), humanActorId, readerActorId]))
    .digest('hex');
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
