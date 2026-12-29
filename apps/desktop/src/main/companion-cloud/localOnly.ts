import { createHash } from 'node:crypto';
import type { CompanionCloudState } from './state.js';
import { readPreferences, type CompanionRow, type CompanionStore } from './store.js';
import { chatRejection, withCompanionRequestGuard, type CompanionApi } from './types.js';
import { readRoomPage } from './room.js';
import { TOMBSTONE_HASH } from './uploader.js';

export const COMPANION_ROOM_CLEAR_BUDGET = 100;

const operation = (prefix: string, ...parts: Array<string | number>) =>
  `${prefix}:${createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 48)}`;

const guardApi = (api: CompanionApi, assertCurrent?: () => void): CompanionApi =>
  !assertCurrent
    ? api
    : <T>(route: string, method?: string, data?: unknown, targetActorId?: string) =>
      withCompanionRequestGuard(assertCurrent, () => api<T>(route, method, data, targetActorId));

export async function clearCompanionValues(input: {
  api: CompanionApi;
  state: CompanionCloudState;
  store?: CompanionStore;
  botId: string;
  actorId: string;
  keep: ReadonlySet<string>;
  assertCurrent?: () => void;
  onPreferencesRead?: (rows: CompanionRow[]) => void;
  onRevisionConflict?: () => Promise<void>;
  onStoreRevisionsRead?: () => Promise<void>;
  onValuesMutated?: () => void;
}): Promise<void> {
  const { api, state, botId, actorId, assertCurrent, onPreferencesRead, onRevisionConflict, onStoreRevisionsRead, onValuesMutated } = input;
  const guardedApi = guardApi(api, assertCurrent);
  const rememberTombstone = (kind: 'prefs' | 'stored', key: string, revision: number) => {
    const entry = state.bot(botId);
    const known = entry?.actorId === actorId ? entry[kind]?.[key] : undefined;
    if (known?.hash === TOMBSTONE_HASH && known.revision === revision) return;
    state.update(botId, actorId, next => {
      (next[kind] ??= {})[key] = { hash: TOMBSTONE_HASH, revision };
    });
  };
  const rows = await readPreferences(guardedApi, actorId);
  onPreferencesRead?.(rows);
  assertCurrent?.();
  for (const row of rows) {
    assertCurrent?.();
    if (input.keep.has(row.key) || row.value === undefined) continue;
    if (row.value === null) {
      rememberTombstone('prefs', row.key, row.revision);
      continue;
    }
    let revision = row.revision;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await guardedApi<{ revision?: number }>('/preferences', 'POST',
          { operationId: operation('cclear', actorId, row.key, revision), key: row.key, expectedRevision: revision, value: null }, actorId);
        onValuesMutated?.();
        revision = typeof result?.revision === 'number' ? result.revision : revision + 1;
        break;
      } catch (error) {
        const conflict = chatRejection(error, 409, 'REVISION_CONFLICT');
        if (
          !conflict
          || typeof conflict.revision !== 'number'
          || !Number.isSafeInteger(conflict.revision)
          || conflict.revision < 0
          || attempt > 0
        ) {
          throw error;
        }
        await onRevisionConflict?.();
        assertCurrent?.();
        revision = conflict.revision;
      }
    }
    assertCurrent?.();
    rememberTombstone('prefs', row.key, revision);
  }
  assertCurrent?.();
  const store = input.store;
  if (!store?.active()) {
    const entry = state.bot(botId);
    if (store?.supported() || (entry?.actorId === actorId && Object.entries(entry.stored ?? {}).some(
      ([key, value]) => !input.keep.has(key) && value.hash !== TOMBSTONE_HASH,
    ))) throw new Error('COMPANION_STORE_UNAVAILABLE');
    return;
  }
  const revisions = await store.revisions(actorId, guardedApi);
  await onStoreRevisionsRead?.();
  assertCurrent?.();
  for (const [key, entry] of revisions) {
    assertCurrent?.();
    if (input.keep.has(key)) continue;
    let revision = entry.revision;
    if (entry.hash !== TOMBSTONE_HASH) {
      revision = await store.write(actorId, key, null, entry.revision, 0, guardedApi);
      onValuesMutated?.();
    }
    assertCurrent?.();
    rememberTombstone('stored', key, revision);
  }
}

export async function clearCompanionRoom(input: {
  api: CompanionApi;
  state: CompanionCloudState;
  botId: string;
  actorId: string;
  roomId: string;
  budget?: number;
  assertCurrent?: () => void;
  onPageRead?: () => Promise<void>;
}): Promise<boolean> {
  const { api, state, botId, actorId, roomId, assertCurrent, onPageRead } = input;
  const guardedApi = guardApi(api, assertCurrent);
  let budget = input.budget ?? COMPANION_ROOM_CLEAR_BUDGET;
  let before = state.bot(botId)?.cloudClear?.before;
  for (;;) {
    let page;
    try { page = await readRoomPage(guardedApi, roomId, before); } catch (error) {
      if ((error as { status?: unknown })?.status === 404) return true;
      throw error;
    }
    assertCurrent?.();
    const ordered = [...page].sort((left, right) => (BigInt(right.seq) > BigInt(left.seq) ? 1 : BigInt(right.seq) < BigInt(left.seq) ? -1 : 0));
    if (budget > 0 && ordered.some(message => !message.deleted)) {
      await onPageRead?.();
      assertCurrent?.();
    }
    for (const message of ordered) {
      assertCurrent?.();
      if (!message.deleted) {
        if (budget <= 0) return false;
        try {
          await guardedApi(`/conversations/${roomId}/messages/${message.id}`, 'DELETE', { operationId: operation('cclear-message', roomId, message.id) });
        } catch (error) {
          if ((error as { status?: unknown })?.status !== 404) throw error;
        }
        budget -= 1;
      }
      before = message.seq;
      state.update(botId, actorId, entry => { if (entry.cloudClear?.stage === 'room') entry.cloudClear = { ...entry.cloudClear, before: message.seq }; });
      assertCurrent?.();
    }
    if (page.length < 100) return true;
  }
}
