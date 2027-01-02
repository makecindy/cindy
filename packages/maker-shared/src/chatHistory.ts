export interface ChatHistoryReaction {
  emoji: string;
  count: number;
  me: boolean;
}
export interface ChatHistorySnapshotReaction extends ChatHistoryReaction {
  message_id: string;
}
export interface ChatHistoryMessage {
  id: string; seq: string; revision?: number; deleted?: boolean; threadRootId?: string | null; origin?: string; replyCount?: number;
  reactions?: ChatHistoryReaction[];
}
export interface ChatHistoryRead {
  thread_key: string; read_seq: string; following?: boolean; muted?: boolean; marked_unread?: boolean;
  notification_scope?: 'all' | 'mentions' | null;
}
export interface ChatHistorySnapshot {
  room: { id: string; kind?: string }; cursor: string; messages: ChatHistoryMessage[]; reads?: ChatHistoryRead[];
  members?: Array<{ id: string; state: string }>;
  reactions?: ChatHistorySnapshotReaction[];
  historicalMutationCursor?: string;
  historicalTailCursor?: string;
  deletedRootIds?: string[];
}
export interface ChatHistoryState {
  generation: string;
  snapshot: ChatHistorySnapshot;
  cursor: string;
  messages: Record<string, ChatHistoryMessage>;
  pages: Record<string, string[]>;
  mainPageVersion?: number;
  stalePages?: string[];
  staleAggregates?: string[];
  staleReactions?: string[];
  lookups?: string[];
  staleLookups?: string[];
  historicalMutationCursor?: string;
  historicalTailCursor?: string;
  deletedRootIds?: string[];
  metadataDirty: boolean;
}
export interface ChatHistoryWriteDelta {
  fullReplace: boolean;
  upsertedIds: string[];
  removedIds: string[];
}
export interface ChatHistoryStore {
  read: (room: string) => Promise<ChatHistoryState | undefined>;
  prepareClear?: (room: string) => Promise<boolean>;
  write: (room: string, state: ChatHistoryState | null, delta?: ChatHistoryWriteDelta) => Promise<void>;
}
export interface ChatHistoryChange {
  type: string; entityId?: string; data?: { message?: ChatHistoryMessage; threadRootId?: string | null };
}
export interface ChatHistoryBatch { cursor: string; changes: ChatHistoryChange[]; hasMore?: boolean }
type Api = <T>(route: string) => Promise<T>;
type ReadAdvanceResult = 'advanced' | 'inserted' | 'unchanged' | false;
const isCursor = (value: unknown): value is string => typeof value === 'string' && /^\d+$/.test(value);

const MAIN_PAGE_VERSION = 1;
export const DEFAULT_CHAT_HISTORY_MAX_PAGES = 20;
const MAX_SINGLE_REACTION_REFRESHES = 2;

const ROOM_LOST = ['FORBIDDEN', 'NOT_MEMBER', 'NOT_A_MEMBER', 'CONVERSATION_NOT_FOUND', 'ACTOR_NOT_FOUND', 'ACCOUNT_UNAVAILABLE'];
const errorCode = (error: unknown) => error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
  ? error.code : error instanceof Error ? error.message : '';

function hydrateSnapshotReactions<S extends ChatHistorySnapshot>(snapshot: S): S {
  if (!Array.isArray(snapshot.reactions) || !Array.isArray(snapshot.messages)) return snapshot;
  const byMessage = new Map<string, ChatHistoryReaction[]>();
  for (const row of snapshot.reactions) {
    if (!row || typeof row.message_id !== 'string' || typeof row.emoji !== 'string'
      || typeof row.count !== 'number' || !Number.isFinite(row.count) || row.count <= 0) continue;
    const entry: ChatHistoryReaction = { emoji: row.emoji, count: row.count, me: Boolean(row.me) };
    const existing = byMessage.get(row.message_id);
    if (existing) existing.push(entry);
    else byMessage.set(row.message_id, [entry]);
  }
  return {
    ...snapshot,
    messages: snapshot.messages.map(message => ({
      ...message,
      reactions: byMessage.get(message.id) ?? [],
    })),
  };
}

export function createChatHistory(input: {
  api: Api; store: ChatHistoryStore; current: () => boolean; newGeneration: () => string;
  readerId?: string;
  coalesceWrites?: boolean;
  maxIdleMessages?: number;
  maxPages?: number;
  maxCatchUpPages?: number;
}) {
  const maxPages = Math.max(1, Math.floor(input.maxPages ?? DEFAULT_CHAT_HISTORY_MAX_PAGES));
  const chains = new Map<string, Promise<unknown>>();
  const unsaved = new Map<string, ChatHistoryState>();
  const pendingDeltas = new Map<string, { fullReplace: boolean; upserted: Set<string>; removed: Set<string> }>();
  const afterCommit = new Map<string, Array<() => void>>();
  const states = new Map<string, ChatHistoryState>();
  const checked = new Map<string, number>();
  const metadataConnection = new Map<string, number>();
  const dirty = new Set<string>();
  const metadataDirty = new Map<string, number>();
  let nextMetadataInvalidation = 0;
  let connection = 0;
  function assertCurrent() { if (!input.current()) throw new Error('OWNER_CHANGED'); }
  function markFullReplace(room: string) {
    pendingDeltas.set(room, { fullReplace: true, upserted: new Set(), removed: new Set() });
  }
  function markUpserted(room: string, id: string) {
    let entry = pendingDeltas.get(room);
    if (entry?.fullReplace) return;
    if (!entry) {
      entry = { fullReplace: false, upserted: new Set(), removed: new Set() };
      pendingDeltas.set(room, entry);
    }
    entry.upserted.add(id);
    entry.removed.delete(id);
  }
  function markRemoved(room: string, id: string) {
    let entry = pendingDeltas.get(room);
    if (entry?.fullReplace) return;
    if (!entry) {
      entry = { fullReplace: false, upserted: new Set(), removed: new Set() };
      pendingDeltas.set(room, entry);
    }
    entry.removed.add(id);
    entry.upserted.delete(id);
  }
  function buildWriteDelta(room: string, state: ChatHistoryState): ChatHistoryWriteDelta {
    const tracked = pendingDeltas.get(room);
    if (tracked?.fullReplace) return { fullReplace: true, upsertedIds: [], removedIds: [] };
    return {
      fullReplace: false,
      upsertedIds: tracked ? [...tracked.upserted].filter(id => id in state.messages) : [],
      removedIds: tracked ? [...tracked.removed].filter(id => !(id in state.messages)) : [],
    };
  }
  async function commitWrite(room: string, state: ChatHistoryState) {
    const delta = buildWriteDelta(room, state);
    await input.store.write(room, state, delta);
    pendingDeltas.delete(room);
  }
  function serial<T>(room: string, run: () => Promise<T>, retryConflicts = true): Promise<T> {
    const pending = (chains.get(room) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      assertCurrent();
      for (let attempt = 0; ; attempt++) {
        try {
          const result = await run();
          const state = unsaved.get(room);
          if (state) {
            unsaved.delete(room);
            await commitWrite(room, state);
            assertCurrent();
            for (const done of afterCommit.get(room) ?? []) done();
          }
          afterCommit.delete(room);
          assertCurrent(); release(room);
          return result;
        }
        catch (error) {
          unsaved.delete(room); pendingDeltas.delete(room); afterCommit.delete(room);
          states.delete(room); checked.delete(room); metadataConnection.delete(room);
          if (retryConflicts && errorCode(error) === 'CHAT_CACHE_CONFLICT' && attempt < 2) continue;
          if (ROOM_LOST.includes(errorCode(error))) {
            assertCurrent();
            try { await input.store.write(room, null); }
            catch (cleanupError) {
              if (errorCode(cleanupError) !== 'CHAT_CACHE_CONFLICT') throw cleanupError;
            }
          }
          throw error;
        }
      }
    });
    chains.set(room, pending);
    void pending.finally(() => { if (chains.get(room) === pending) chains.delete(room); }).catch(() => undefined);
    return pending;
  }
  function release(used: string) {
    if (input.maxIdleMessages === undefined) return;
    const current = states.get(used);
    if (current) { states.delete(used); states.set(used, current); }
    let held = 0;
    for (const state of states.values()) held += Object.keys(state.messages).length;
    for (const [room, state] of [...states]) {
      if (held <= input.maxIdleMessages) break;
      if (room === used || chains.has(room)) continue;
      states.delete(room); pendingDeltas.delete(room); held -= Object.keys(state.messages).length;
    }
  }
  function dropMissingSystemPages(state: ChatHistoryState) {
    const systemMain = state.snapshot.messages.filter(m => !m.threadRootId && m.origin === 'system' && isCursor(m.seq));
    if (!systemMain.length) return;
    for (const [key, ids] of Object.entries(state.pages)) {
      const query = new URLSearchParams(key);
      if (query.get('threadRootId')) continue;
      const before = query.get('before');
      const after = query.get('after');
      if ((before !== null && !isCursor(before)) || (after !== null && !isCursor(after))) continue;
      const limit = Number(query.get('limit') ?? 100);
      const last = ids.at(-1);
      const lastMsg = last ? state.messages[last] : undefined;
      const lastSeq = lastMsg && isCursor(lastMsg.seq) ? BigInt(lastMsg.seq) : null;
      const present = new Set(ids);
      const missing = systemMain.some(m => {
        if (present.has(m.id)) return false;
        const seq = BigInt(m.seq);
        if (after !== null) {
          if (seq <= BigInt(after)) return false;
          return lastSeq === null || ids.length < limit || seq < lastSeq;
        }
        if (before !== null && seq >= BigInt(before)) return false;
        return lastSeq === null || ids.length < limit || seq > lastSeq;
      });
      if (missing) {
        delete state.pages[key];
        state.stalePages = state.stalePages?.filter(value => value !== key);
      }
    }
  }
  async function restore(room: string) {
    const state = await input.store.read(room);
    pendingDeltas.delete(room);
    if (state) {
      if (state.stalePages?.length || state.staleLookups?.length) delete state.staleAggregates;
      if (state.staleReactions?.length && !state.staleAggregates) state.metadataDirty = true;
      let needsSave = false;
      if (state.mainPageVersion !== MAIN_PAGE_VERSION) {
        state.mainPageVersion = MAIN_PAGE_VERSION;
        const invalid = state.snapshot.room.kind === 'direct' ? [] : Object.keys(state.pages).filter(key => {
          const query = new URLSearchParams(key);
          return !query.get('threadRootId') || query.get('all') === 'true';
        });
        for (const key of invalid) delete state.pages[key];
        if (invalid.length) needsSave = true;
      }
      for (const [key, ids] of Object.entries(state.pages)) {
        const query = new URLSearchParams(key);
        if (query.get('after') === null || query.get('before') !== null) continue;
        const seq = (id: string) => {
          const value = state.messages[id]?.seq;
          return value && isCursor(value) ? BigInt(value) : null;
        };
        if (ids.some(id => seq(id) === null)) continue;
        const ordered = [...ids].sort((a, b) => seq(a)! < seq(b)! ? -1 : seq(a)! > seq(b)! ? 1 : 0);
        if (ordered.some((id, index) => id !== ids[index])) { state.pages[key] = ordered; needsSave = true; }
      }
      if (Array.isArray(state.snapshot.reactions) && Array.isArray(state.snapshot.messages)) {
        const hydrated = hydrateSnapshotReactions(state.snapshot);
        let backfilled = false;
        for (const message of hydrated.messages) {
          const existing = state.messages[message.id];
          if (existing && existing.reactions === undefined && message.reactions !== undefined) {
            state.messages[message.id] = { ...existing, reactions: message.reactions };
            markUpserted(room, message.id);
            backfilled = true;
          }
        }
        if (backfilled) {
          state.snapshot = {
            ...state.snapshot,
            messages: state.snapshot.messages.map(m => state.messages[m.id] ?? m),
          };
          needsSave = true;
        }
      }
      if (Object.keys(state.pages).length > maxPages) needsSave = true;
      if (needsSave) await save(room, state);
    }
    return state;
  }
  async function save(room: string, state: ChatHistoryState, keepPage?: string) {
    const excess = Object.keys(state.pages).length - maxPages;
    if (excess > 0) {
      const oldest = Object.entries(state.pages).filter(([key]) => key !== keepPage)
        .map(([key, ids]) => ({ key, seq: BigInt(state.messages[ids[0] ?? '']?.seq ?? new URLSearchParams(key).get('before') ?? '0') }))
        .sort((a, b) => a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0);
      for (const page of oldest.slice(0, excess)) delete state.pages[page.key];
    }
    assertCurrent();
    if (state.snapshot.messages.some(m => state.messages[m.id] && state.messages[m.id] !== m)) {
      state.snapshot = { ...state.snapshot, messages: state.snapshot.messages.map(m => state.messages[m.id] ?? m) };
    }
    state.stalePages = state.stalePages?.filter(key => state.pages[key]);
    const retained = new Set([...state.snapshot.messages.map(m => m.id), ...Object.values(state.pages).flat(), ...(state.lookups ?? [])]);
    state.staleLookups = state.staleLookups?.filter(id => state.lookups?.includes(id));
    state.staleAggregates = state.staleAggregates?.filter(id => retained.has(id));
    if (state.staleReactions?.length) {
      const shown = new Set(state.snapshot.messages.map(m => m.id));
      state.staleReactions = state.staleReactions.filter(id => shown.has(id));
    }
    for (const id of Object.keys(state.messages)) {
      if (!retained.has(id)) {
        delete state.messages[id];
        markRemoved(room, id);
      }
    }
    if (input.coalesceWrites) { states.set(room, state); unsaved.set(room, state); return; }
    await commitWrite(room, state);
    assertCurrent(); states.set(room, state);
  }
  function committed(room: string, done: () => void) {
    if (!input.coalesceWrites) { done(); return; }
    afterCommit.set(room, [...(afterCommit.get(room) ?? []), done]);
  }
  async function remove(room: string) {
    unsaved.delete(room); pendingDeltas.delete(room); afterCommit.delete(room);
    await input.store.write(room, null); states.delete(room); checked.delete(room); metadataConnection.delete(room);
  }
  async function bootstrap(room: string) {
    dirty.delete(room);
    const invalidation = metadataDirty.get(room);
    const epoch = connection;
    const rawSnapshot = await input.api<ChatHistorySnapshot>(`/conversations/${room}/snapshot`);
    if (!isCursor(rawSnapshot.cursor) || rawSnapshot.room.id !== room || !Array.isArray(rawSnapshot.messages)) throw new Error('CHAT_RESPONSE_INVALID');
    const snapshot = hydrateSnapshotReactions(rawSnapshot);
    const state: ChatHistoryState = { generation: input.newGeneration(), snapshot, cursor: snapshot.cursor, messages: {}, pages: {}, mainPageVersion: MAIN_PAGE_VERSION, staleAggregates: [], metadataDirty: false };
    for (const message of snapshot.messages) state.messages[message.id] = message;
    markFullReplace(room);
    await save(room, state);
    committed(room, () => { if (metadataDirty.get(room) === invalidation) metadataDirty.delete(room); });
    if (epoch === connection) { checked.set(room, Date.now()); metadataConnection.set(room, epoch); }
    return state;
  }
  function merge(room: string, state: ChatHistoryState, message: ChatHistoryMessage) {
    const previous = state.messages[message.id];
    if (!previous || (message.revision ?? 0) >= (previous.revision ?? 0)) {
      const next = { ...previous, ...message };
      if (!previous || JSON.stringify(previous) !== JSON.stringify(next)) {
        state.messages[message.id] = next;
        markUpserted(room, message.id);
      }
    }
  }
  async function apply(room: string, state: ChatHistoryState, batch: ChatHistoryBatch, source: 'push' | 'catch-up'): Promise<boolean> {
    if (!isCursor(batch.cursor) || !Array.isArray(batch.changes)) throw new Error('CHAT_RESPONSE_INVALID');
    if (BigInt(batch.cursor) <= BigInt(state.cursor)) return true;
    const membership = batch.changes.filter(change => change.type === 'membership.changed');
    let joinedSnapshot: ChatHistorySnapshot | undefined;
    if (membership.length) {
      const prior = state.snapshot.members;
      const reader = prior?.find(member => member.id === input.readerId);
      if (!reader || reader.state !== 'joined' || !prior) return false;
      const targets = new Set(membership.map(change => change.entityId));
      if ([...targets].some(id => !id || id === state.snapshot.room.id || id === input.readerId)) return false;
      let fresh: ChatHistorySnapshot;
      try {
        fresh = await input.api<ChatHistorySnapshot>(`/conversations/${state.snapshot.room.id}/snapshot`);
      } catch (error) {
        if (source === 'catch-up') throw error;
        assertCurrent();
        return false;
      }
      if (fresh.room.id !== state.snapshot.room.id || !isCursor(fresh.cursor) || !Array.isArray(fresh.messages) || BigInt(fresh.cursor) < BigInt(batch.cursor)
        || JSON.stringify(fresh.members?.find(member => member.id === input.readerId)) !== JSON.stringify(reader)) return false;
      if (fresh.cursor === batch.cursor) joinedSnapshot = hydrateSnapshotReactions(fresh);
    }
    if (!state.stalePages?.length && !state.staleLookups?.length) state.staleAggregates ??= [];
    for (const change of batch.changes) {
      const message = change.data?.message;
      if (/^(message\.|reaction\.|pin\.)/.test(change.type)) {
        if (!message) return false;
        const isCreated = change.type === 'message.created' || change.type === 'message.system.created';
        if (change.type === 'reaction.changed') {
          markAggregate(state, message.id);
          if (state.snapshot.messages.some(m => m.id === message.id)) markReaction(state, message.id);
          for (const [key, ids] of Object.entries(state.pages)) if (ids.includes(message.id)) stale(state, key);
          staleLookup(state, message.id);
        }
        if (message) {
          const inSnapshotWindow = state.snapshot.messages.some(m => m.id === message.id);
          merge(room, state, message);
          if (change.type === 'message.deleted' || message.deleted) {
            state.historicalMutationCursor = batch.cursor;
            if (message.threadRootId) {
              state.historicalTailCursor = batch.cursor;
            } else {
              state.deletedRootIds = [...(state.deletedRootIds ?? []).filter(id => id !== message.id), message.id].slice(-100);
            }
          } else if (change.type === 'message.updated' && (
            !inSnapshotWindow || message.threadRootId
            || state.snapshot.messages.some(reply =>
              reply.threadRootId === message.id && !(state.messages[reply.id] ?? reply).deleted)
          )) {
            state.historicalMutationCursor = batch.cursor;
            state.historicalTailCursor = batch.cursor;
          } else if (isCreated && message.threadRootId) {
            state.historicalMutationCursor = batch.cursor;
          }
          if (isCreated && !inSnapshotWindow) {
            state.snapshot.messages.push(message);
            state.snapshot.messages.sort((a, b) => BigInt(a.seq) > BigInt(b.seq) ? -1 : BigInt(a.seq) < BigInt(b.seq) ? 1 : 0);
            state.snapshot.messages = state.snapshot.messages.slice(0, 100);
          }
          if (message.threadRootId && (isCreated || change.type === 'message.deleted')) {
            markAggregate(state, message.threadRootId);
            for (const [key, ids] of Object.entries(state.pages)) if (ids.includes(message.threadRootId)) stale(state, key);
            staleLookup(state, message.threadRootId);
          }
        }
        if (isCreated) {
          const seq = BigInt(message.seq);
          for (const key of Object.keys(state.pages)) {
            const query = new URLSearchParams(key);
            const before = query.get('before');
            if (before !== null && seq >= BigInt(before)) continue;
            if (query.get('all') !== 'true' && (query.get('threadRootId') ?? null) !== (message.threadRootId ?? null)) continue;
            const ids = state.pages[key]!;
            const after = query.get('after');
            if (after !== null) {
              if (seq <= BigInt(after)) continue;
              const limit = Number(query.get('limit') ?? 100);
              const last = ids.at(-1);
              if (last && ids.length >= limit && seq > BigInt(state.messages[last]!.seq)) continue;
              state.pages[key] = [...new Set([...ids, message.id])]
                .sort((a, b) => BigInt(state.messages[a]!.seq) < BigInt(state.messages[b]!.seq) ? -1 : 1)
                .slice(0, limit);
              continue;
            }
            const first = ids[0] && state.messages[ids[0]];
            if (before === null && first && seq > BigInt(first.seq)) {
              query.set('before', String(BigInt(first.seq) + 1n)); state.pages[query.toString()] = ids;
              if (state.stalePages?.includes(key)) stale(state, query.toString());
            }
            const limit = Number(query.get('limit') ?? 100);
            const last = ids.at(-1);
            if (last && ids.length >= limit && seq <= BigInt(state.messages[last]!.seq)) continue;
            state.pages[key] = [...new Set([message.id, ...ids])]
              .sort((a, b) => BigInt(state.messages[a]!.seq) > BigInt(state.messages[b]!.seq) ? -1 : 1)
              .slice(0, limit);
          }
        }
      } else if (!['execution.changed', 'plan.changed'].includes(change.type)) state.metadataDirty = true;
    }
    if (joinedSnapshot) {
      for (const message of joinedSnapshot.messages) merge(room, state, message);
      state.snapshot = joinedSnapshot;
      state.metadataDirty = false;
      state.staleReactions = undefined;
      dropMissingSystemPages(state);
    }
    state.snapshot.messages = state.snapshot.messages.map(m => state.messages[m.id] ?? m);
    state.cursor = batch.cursor;
    return true;
  }
  function stale(state: ChatHistoryState, key: string) {
    state.stalePages ??= [];
    if (!state.stalePages.includes(key)) state.stalePages.push(key);
  }
  function staleLookup(state: ChatHistoryState, id: string) {
    if (!state.lookups?.includes(id)) return;
    state.staleLookups ??= [];
    if (!state.staleLookups.includes(id)) state.staleLookups.push(id);
  }
  function markAggregate(state: ChatHistoryState, id: string) {
    if (state.staleAggregates && !state.staleAggregates.includes(id)) state.staleAggregates.push(id);
  }
  function markReaction(state: ChatHistoryState, id: string) {
    if (!state.staleAggregates) { state.metadataDirty = true; return; }
    if (!state.staleReactions?.includes(id)) state.staleReactions = [...(state.staleReactions ?? []), id];
  }
  function clearAggregates(state: ChatHistoryState, ids: string[]) {
    if (!state.staleAggregates) return;
    const refreshed = new Set(ids);
    state.staleReactions = state.staleReactions?.filter(id => !refreshed.has(id));
    state.staleAggregates = state.staleAggregates.filter(id => !refreshed.has(id));
    const outstanding = new Set(state.staleAggregates);
    state.stalePages = state.stalePages?.filter(key => state.pages[key]?.some(id => outstanding.has(id)));
    state.staleLookups = state.staleLookups?.filter(id => !refreshed.has(id));
  }
  async function refreshAggregates(room: string, state: ChatHistoryState, ids: string[]): Promise<ChatHistoryState> {
    const targets = new Set(ids);
    for (;;) {
      const stale = new Set(state.staleAggregates?.filter(id => targets.has(id)));
      const page = Object.entries(state.pages).map(([key, covered]) => ({ key, count: covered.filter(id => stale.has(id)).length }))
        .sort((a, b) => b.count - a.count)[0];
      if (!page || page.count < 2) break;
      const before = stale.size;
      await fetchPage(room, state, page.key);
      if (state.staleAggregates?.filter(id => targets.has(id)).length === before) break;
    }
    for (const id of [...(state.staleAggregates ?? [])]) {
      if (!targets.has(id) || !state.staleAggregates?.includes(id)) continue;
      const known = state.messages[id];
      if (!known) continue;
      if (!isCursor(known.seq)) return bootstrap(room);
      const query = new URLSearchParams({ limit: '1', before: String(BigInt(known.seq) + 1n) });
      if (known.threadRootId) query.set('threadRootId', known.threadRootId);
      const rows = await input.api<ChatHistoryMessage[]>(`/conversations/${room}/messages?${query}`);
      if (!Array.isArray(rows)) throw new Error('CHAT_RESPONSE_INVALID');
      if (rows[0]?.id !== id) return bootstrap(room);
      merge(room, state, rows[0]);
      clearAggregates(state, [id]);
    }
    await save(room, state);
    return state;
  }
  async function fetchPage<M extends ChatHistoryMessage>(room: string, state: ChatHistoryState, key: string) {
    const messages = await input.api<M[]>(`/conversations/${room}/messages?${key}`);
    if (!Array.isArray(messages)) throw new Error('CHAT_RESPONSE_INVALID');
    for (const message of messages) merge(room, state, message);
    const query = new URLSearchParams(key);
    const ordered = query.get('after') !== null && query.get('before') === null && messages.every(m => isCursor(m.seq))
      ? [...messages].sort((a, b) => BigInt(a.seq) < BigInt(b.seq) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : 0)
      : messages;
    const ids = ordered.map(m => m.id); state.pages[key] = ids;
    state.stalePages = state.stalePages?.filter(value => value !== key);
    clearAggregates(state, ids);
    await save(room, state, key);
    return ids;
  }
  async function ensure(room: string, force = false, knownHead?: string): Promise<ChatHistoryState> {
    let state = states.get(room) ?? await restore(room);
    assertCurrent();
    if (!state) return bootstrap(room);
    states.set(room, state);
    if (connection > 0 && metadataConnection.get(room) !== connection) state.metadataDirty = true;
    const invalidation = metadataDirty.get(room);
    if (invalidation !== undefined) state.metadataDirty = true;
    if (!force && !state.metadataDirty && !dirty.has(room)
      && (knownHead === state.cursor || Date.now() - (checked.get(room) ?? 0) < 30_000)) return state;
    const epoch = connection;
    dirty.delete(room);
    try {
      if (state.metadataDirty && knownHead !== undefined && isCursor(knownHead) && BigInt(knownHead) <= BigInt(state.cursor)) {
        const rawSnapshot = await input.api<ChatHistorySnapshot>(`/conversations/${room}/snapshot`);
        if (!isCursor(rawSnapshot.cursor) || rawSnapshot.room.id !== room || !Array.isArray(rawSnapshot.messages)) throw new Error('CHAT_RESPONSE_INVALID');
        if (BigInt(rawSnapshot.cursor) < BigInt(state.cursor)) return bootstrap(room);
        if (BigInt(rawSnapshot.cursor) === BigInt(state.cursor)) {
          const snapshot = hydrateSnapshotReactions(rawSnapshot);
          for (const message of snapshot.messages) merge(room, state, message);
          state.snapshot = { ...snapshot, cursor: state.cursor, messages: snapshot.messages.map(m => state!.messages[m.id]!) };
          state.metadataDirty = false;
          state.staleReactions = undefined;
          await save(room, state);
          committed(room, () => { if (metadataDirty.get(room) === invalidation) metadataDirty.delete(room); });
          if (epoch === connection) { checked.set(room, Date.now()); metadataConnection.set(room, epoch); }
          return state;
        }
      }
      const catchUpLimit = Math.max(1, input.maxCatchUpPages ?? 20);
      for (let page = 0; page < catchUpLimit; page++) {
        const batch = await input.api<ChatHistoryBatch>(`/changes?scope=conversation:${room}&after=${state.cursor}&limit=100`);
        if (batch.hasMore && batch.cursor === state.cursor) throw new Error('CHAT_SYNC_STALLED');
        const moved = batch.cursor !== state.cursor;
        if (!await apply(room, state, batch, 'catch-up')) return bootstrap(room);
        if (moved || !input.coalesceWrites) await save(room, state);
        if (!batch.hasMore) {
          if (state.metadataDirty) {
            const rawSnapshot = await input.api<ChatHistorySnapshot>(`/conversations/${room}/snapshot`);
            if (!Array.isArray(rawSnapshot.messages)) throw new Error('CHAT_RESPONSE_INVALID');
            const snapshot = hydrateSnapshotReactions(rawSnapshot);
            for (const message of snapshot.messages) merge(room, state, message);
            state.snapshot = { ...snapshot, cursor: state.cursor, messages: snapshot.messages.map(m => state!.messages[m.id]!) };
            state.metadataDirty = false;
            state.staleReactions = undefined;
            await save(room, state);
            committed(room, () => { if (metadataDirty.get(room) === invalidation) metadataDirty.delete(room); });
          }
          if (epoch === connection) { checked.set(room, Date.now()); metadataConnection.set(room, epoch); }
          return state;
        }
      }
      return bootstrap(room);
    } catch (error) {
      if (['RESET_REQUIRED', 'CURSOR_AHEAD'].includes(errorCode(error))) return bootstrap(room);
      throw error;
    }
  }
  function coveredLatestThreadPage(state: ChatHistoryState, threadRootId: string, limit: number): string[] | undefined {
    for (const [key, ids] of Object.entries(state.pages)) {
      if (state.stalePages?.includes(key)) continue;
      const other = new URLSearchParams(key);
      if (other.get('threadRootId') !== threadRootId || other.get('before') !== null || other.get('after') !== null || other.get('all') === 'true') continue;
      const otherLimit = Number(other.get('limit') ?? 100);
      if (ids.length < otherLimit || otherLimit >= limit) {
        if (state.staleAggregates?.some(id => ids.includes(id))) continue;
        return ids.slice(0, limit);
      }
    }
    if (state.metadataDirty || state.staleAggregates === undefined) return undefined;
    const root = state.messages[threadRootId];
    if (!root || typeof root.replyCount !== 'number' || !isCursor(root.seq)) return undefined;
    if (state.staleAggregates.includes(threadRootId) || state.staleLookups?.includes(threadRootId)) return undefined;
    if (!state.snapshot.messages.some(message => message.id === threadRootId)) return undefined;
    const replies = state.snapshot.messages
      .map(message => state.messages[message.id] ?? message)
      .filter(message => message.threadRootId === threadRootId)
      .sort((a, b) => BigInt(a.seq) > BigInt(b.seq) ? -1 : BigInt(a.seq) < BigInt(b.seq) ? 1 : 0);
    if (replies.length >= limit) return undefined;
    const liveCount = replies.filter(message => !message.deleted).length;
    if (liveCount < root.replyCount) return undefined;
    if (state.staleAggregates.some(id => replies.some(reply => reply.id === id))) return undefined;
    return replies.map(message => message.id);
  }
  function needsMessageFetch(state: ChatHistoryState, id: string): boolean {
    if (!state.messages[id] || state.staleLookups?.includes(id)) return true;
    return state.staleAggregates === undefined && Boolean(state.stalePages?.length) && !state.lookups?.includes(id);
  }
  function snapshotView<S extends ChatHistorySnapshot>(state: ChatHistoryState): S & { cacheGeneration: string } {
    return {
      ...state.snapshot,
      cursor: state.cursor,
      cacheGeneration: state.generation,
      ...(state.historicalMutationCursor ? { historicalMutationCursor: state.historicalMutationCursor } : {}),
      ...(state.historicalTailCursor ? { historicalTailCursor: state.historicalTailCursor } : {}),
      ...(state.deletedRootIds?.length ? { deletedRootIds: state.deletedRootIds } : {}),
    } as S & { cacheGeneration: string };
  }
  function coveredPage(state: ChatHistoryState, query: URLSearchParams): string[] | undefined {
    const before = query.get('before');
    if (!before) {
      const threadRootId = query.get('threadRootId');
      if (threadRootId && query.get('after') === null && query.get('all') !== 'true') {
        return coveredLatestThreadPage(state, threadRootId, Number(query.get('limit') ?? 100));
      }
      return undefined;
    }
    const limit = Number(query.get('limit') ?? 100);
    let position = BigInt(before);
    const found = new Map<string, ChatHistoryMessage>();
    const candidates = Object.entries(state.pages).filter(([key]) => !state.stalePages?.includes(key)
      && ['threadRootId', 'all', 'after'].every(field => new URLSearchParams(key).get(field) === query.get(field)));
    while (candidates.length) {
      const covering = candidates.find(([key, ids]) => {
        const upper = new URLSearchParams(key).get('before');
        if (upper && BigInt(upper) < position) return false;
        const last = ids.at(-1);
        return !last || BigInt(state.messages[last]!.seq) < position;
      });
      if (!covering) return undefined;
      const [key, ids] = covering;
      for (const id of ids) {
        const message = state.messages[id]!;
        if (BigInt(message.seq) < position && BigInt(message.seq) < BigInt(before)) found.set(id, message);
      }
      const sorted = [...found.values()].sort((a, b) => BigInt(a.seq) > BigInt(b.seq) ? -1 : BigInt(a.seq) < BigInt(b.seq) ? 1 : 0);
      if (sorted.length >= limit || ids.length < Number(new URLSearchParams(key).get('limit') ?? 100)) return sorted.slice(0, limit).map(m => m.id);
      position = BigInt(state.messages[ids.at(-1)!]!.seq);
      candidates.splice(candidates.indexOf(covering), 1);
    }
    return undefined;
  }
  function readState(room: string, value: unknown, sequenceOnly?: boolean, advanceOnly?: false): Promise<boolean>;
  function readState(room: string, value: unknown, sequenceOnly: boolean, advanceOnly: true): Promise<ReadAdvanceResult>;
  function readState(room: string, value: unknown, sequenceOnly = false, advanceOnly = false): Promise<true | ReadAdvanceResult> {
    return serial(room, async () => {
      const values = Array.isArray(value) ? value : [value];
      if (!values.length || values.some(item => !item || typeof item !== 'object')) return false;
      const reads = values as Record<string, unknown>[];
      if (reads.some(read =>
        !isCursor(read.readSeq) || !Object.hasOwn(read, 'threadRootId')
        || (read.threadRootId !== null && (typeof read.threadRootId !== 'string' || !read.threadRootId))
        || typeof read.following !== 'boolean' || typeof read.muted !== 'boolean'
        || (read.markedUnread !== undefined && typeof read.markedUnread !== 'boolean'))) return false;
      const state = states.get(room) ?? (advanceOnly ? await restore(room) : undefined);
      if (!state?.snapshot.reads) return false;
      if (advanceOnly && !states.has(room)) states.set(room, state);
      let changed = false;
      let inserted = false;
      for (const read of reads as Array<{ threadRootId?: string | null; readSeq: string; following: boolean; muted: boolean; markedUnread?: boolean; notificationScope?: ChatHistoryRead['notification_scope'] }>) {
        const key = typeof read.threadRootId === 'string' ? read.threadRootId : 'main';
        const previous: ChatHistoryRead | undefined = state.snapshot.reads.find(item => item.thread_key === key);
        if (advanceOnly && previous && BigInt(previous.read_seq) >= BigInt(read.readSeq)) continue;
        const next: ChatHistoryRead = { thread_key: key,
          read_seq: previous && BigInt(previous.read_seq) > BigInt(read.readSeq) ? previous.read_seq : read.readSeq,
          ...(sequenceOnly && previous ? { following: previous.following, muted: previous.muted, notification_scope: previous.notification_scope, marked_unread: previous.marked_unread }
            : { following: read.following, muted: read.muted, notification_scope: read.notificationScope, ...(typeof read.markedUnread === 'boolean' ? { marked_unread: read.markedUnread } : {}) }) };
        if (previous && (Object.keys(next) as Array<keyof ChatHistoryRead>).every(field => previous[field] === next[field])
          && Object.keys(previous).length === Object.keys(next).length) continue;
        changed = true;
        if (!previous) inserted = true;
        state.snapshot.reads = previous ? state.snapshot.reads.map(item => item.thread_key === key ? next : item) : [...state.snapshot.reads, next];
      }
      if (changed) await save(room, state);
      if (!advanceOnly) return true;
      if (!changed) return 'unchanged';
      return inserted ? 'inserted' : 'advanced';
    });
  }
  return {
    async waitForIdle(room: string, timeoutMs: number): Promise<boolean> {
      assertCurrent();
      if (!chains.has(room)) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
      try {
        for (let pending = chains.get(room); pending; pending = chains.get(room)) {
          const settled = await Promise.race([pending.then(() => true, () => true), timeout]);
          assertCurrent();
          if (!settled) return false;
        }
        return true;
      } finally {
        clearTimeout(timer);
      }
    },
    hasFreshMessages(room: string) {
      assertCurrent();
      return states.has(room) && checked.has(room) && !dirty.has(room) && Date.now() - checked.get(room)! < 30_000;
    },
    metadataStale(room: string) {
      assertCurrent();
      return !!states.get(room)?.metadataDirty || metadataDirty.has(room)
        || (connection > 0 && metadataConnection.get(room) !== connection);
    },
    committedSnapshot: <S extends ChatHistorySnapshot>(room: string): (S & { cacheGeneration: string }) | undefined => {
      assertCurrent();
      const state = states.get(room);
      return state ? snapshotView<S>(state) : undefined;
    },
    cachedThread: <S extends ChatHistorySnapshot, M extends ChatHistoryMessage>(
      room: string,
      rootId: string,
      query: URLSearchParams,
    ): { snapshot: S & { cacheGeneration: string }; root: M; page: M[] } | undefined => {
      assertCurrent();
      const state = states.get(room);
      if (!state) return undefined;
      const root = state.messages[rootId];
      if (!root) return undefined;
      const key = query.toString();
      const pageIds = state.pages[key] ?? coveredPage(state, query);
      if (pageIds === undefined || pageIds.some(id => !state.messages[id])) return undefined;
      return {
        snapshot: snapshotView<S>(state),
        root: root as M,
        page: pageIds.map(id => state.messages[id] as M),
      };
    },
    message: <M extends ChatHistoryMessage>(room: string, id: string): Promise<M> => serial(room, async () => {
      let state = await ensure(room);
      if (state.staleAggregates?.includes(id)) state = await refreshAggregates(room, state, [id]);
      if (!state.lookups?.includes(id) || !state.messages[id] || state.staleLookups?.includes(id)) {
        const message = await input.api<M>(`/conversations/${room}/messages/${encodeURIComponent(id)}`);
        if (message?.id !== id || !isCursor(message.seq)) throw new Error('CHAT_RESPONSE_INVALID');
        merge(room, state, message);
        state.lookups = [...(state.lookups ?? []).filter(value => value !== id), id].slice(-100);
        state.staleLookups = state.staleLookups?.filter(value => value !== id);
        await save(room, state);
      }
      return state.messages[id] as M;
    }),
    lookup: <M extends ChatHistoryMessage>(room: string, ids: readonly string[]): Promise<Map<string, { message: M } | { error: unknown }>> => serial(room, async () => {
      let state = await ensure(room);
      const wanted = [...new Set(ids)];
      const aggregates = wanted.filter(id => state.staleAggregates?.includes(id));
      if (aggregates.length) state = await refreshAggregates(room, state, aggregates);
      const missing = wanted.filter(id => !state.lookups?.includes(id) || !state.messages[id] || state.staleLookups?.includes(id));
      const failed = new Map<string, unknown>();
      const found = new Map<string, M>();
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, missing.length) }, async () => {
        while (next < missing.length) {
          const id = missing[next++]!;
          try {
            const message = await input.api<M>(`/conversations/${room}/messages/${encodeURIComponent(id)}`);
            if (message?.id !== id || !isCursor(message.seq)) throw new Error('CHAT_RESPONSE_INVALID');
            merge(room, state, message); found.set(id, state.messages[id] as M);
            state.lookups = [...(state.lookups ?? []).filter(value => value !== id), id].slice(-100);
            state.staleLookups = state.staleLookups?.filter(value => value !== id);
          } catch (error) { failed.set(id, error); }
        }
      }));
      for (const error of failed.values()) if (ROOM_LOST.includes(errorCode(error))) throw error;
      for (const id of wanted) if (!found.has(id) && !failed.has(id) && state.messages[id]) found.set(id, state.messages[id] as M);
      if (missing.length > failed.size) await save(room, state);
      return new Map(wanted.map(id => [id, found.has(id)
        ? { message: found.get(id)! } : { error: failed.get(id) ?? new Error('CHAT_RESPONSE_INVALID') }]));
    }),
    snapshot: <S extends ChatHistorySnapshot>(room: string, knownHead?: string): Promise<S & { cacheGeneration: string }> => serial(room, async () => {
      let state = await ensure(room, false, knownHead);
      const reactions = state.staleReactions ?? [];
      if (reactions.length > MAX_SINGLE_REACTION_REFRESHES) {
        state.metadataDirty = true;
        state = await ensure(room, false, knownHead ?? state.cursor);
      } else if (reactions.length) state = await refreshAggregates(room, state, reactions);
      return snapshotView<S>(state);
    }),
    metadataSnapshot: <S extends ChatHistorySnapshot>(room: string, knownHead?: string): Promise<S & { cacheGeneration: string }> => serial(room, async () =>
      snapshotView<S>(await ensure(room, false, knownHead))),
    thread: <S extends ChatHistorySnapshot, M extends ChatHistoryMessage>(
      room: string,
      rootId: string,
      query: URLSearchParams,
      projectionIds: readonly string[] = [],
      onSnapshot?: (snapshot: S & { cacheGeneration: string }) => void,
    ): Promise<{ snapshot: S & { cacheGeneration: string }; root: M; page: M[]; projection: { generation: string; messages: M[] } }> => serial(room, async () => {
      let state = await ensure(room);
      onSnapshot?.(snapshotView<S>(state));
      const key = query.toString();
      const aggregateTargets = new Set<string>([rootId, ...projectionIds]);
      if (state.stalePages?.includes(key)) {
        for (const id of state.pages[key] ?? []) aggregateTargets.add(id);
      }
      const staleAggregateIds = (state.staleAggregates ?? []).filter(id => aggregateTargets.has(id));
      const rootInSnapshot = state.snapshot.messages.some(message => message.id === rootId);
      const cachedPageIds = (state.stalePages?.includes(key) ? undefined : state.pages[key]) ?? coveredPage(state, query);
      const rootOnlyStaleAggregate = cachedPageIds === undefined
        && !rootInSnapshot
        && staleAggregateIds.length === 1
        && staleAggregateIds[0] === rootId
        && Boolean(state.messages[rootId])
        && isCursor(state.messages[rootId]!.seq);
      if (staleAggregateIds.length && !rootOnlyStaleAggregate) {
        state = await refreshAggregates(room, state, staleAggregateIds);
      }
      const needRoot = !rootOnlyStaleAggregate && needsMessageFetch(state, rootId);
      let pageIds = rootOnlyStaleAggregate
        ? undefined
        : ((state.stalePages?.includes(key) ? undefined : state.pages[key]) ?? coveredPage(state, query));
      const needPage = pageIds === undefined;
      let dirtyState = false;
      if (needRoot || needPage || rootOnlyStaleAggregate) {
        const rootAggregateQuery = rootOnlyStaleAggregate
          ? (() => {
            const known = state.messages[rootId]!;
            const nextQuery = new URLSearchParams({ limit: '1', before: String(BigInt(known.seq) + 1n) });
            if (known.threadRootId) nextQuery.set('threadRootId', known.threadRootId);
            return nextQuery;
          })()
          : undefined;
        const [fetchedRoot, fetchedPage, fetchedRootAggregate] = await Promise.all([
          needRoot ? input.api<M>(`/conversations/${room}/messages/${encodeURIComponent(rootId)}`) : Promise.resolve(undefined),
          needPage ? input.api<M[]>(`/conversations/${room}/messages?${key}`) : Promise.resolve(undefined),
          rootAggregateQuery ? input.api<ChatHistoryMessage[]>(`/conversations/${room}/messages?${rootAggregateQuery}`) : Promise.resolve(undefined),
        ]);
        if (rootAggregateQuery) {
          if (!Array.isArray(fetchedRootAggregate)) throw new Error('CHAT_RESPONSE_INVALID');
          if (fetchedRootAggregate[0]?.id !== rootId) {
            state = await bootstrap(room);
            if (!state.messages[rootId]) {
              const recoveredRoot = await input.api<M>(`/conversations/${room}/messages/${encodeURIComponent(rootId)}`);
              if (recoveredRoot?.id !== rootId || !isCursor(recoveredRoot.seq)) throw new Error('CHAT_RESPONSE_INVALID');
              merge(room, state, recoveredRoot);
              state.lookups = [...(state.lookups ?? []).filter(value => value !== rootId), rootId].slice(-100);
              state.staleLookups = state.staleLookups?.filter(value => value !== rootId);
              dirtyState = true;
            }
          } else {
            merge(room, state, fetchedRootAggregate[0]);
            clearAggregates(state, [rootId]);
            dirtyState = true;
          }
        }
        if (needRoot) {
          if (fetchedRoot?.id !== rootId || !isCursor(fetchedRoot.seq)) throw new Error('CHAT_RESPONSE_INVALID');
          merge(room, state, fetchedRoot);
          state.lookups = [...(state.lookups ?? []).filter(value => value !== rootId), rootId].slice(-100);
          state.staleLookups = state.staleLookups?.filter(value => value !== rootId);
          dirtyState = true;
        }
        if (needPage) {
          if (!Array.isArray(fetchedPage)) throw new Error('CHAT_RESPONSE_INVALID');
          for (const message of fetchedPage) merge(room, state, message);
          pageIds = fetchedPage.map(m => m.id);
          state.pages[key] = pageIds;
          state.stalePages = state.stalePages?.filter(value => value !== key);
          clearAggregates(state, pageIds);
          dirtyState = true;
        }
      }
      if (!state.lookups?.includes(rootId) && state.messages[rootId]) {
        state.lookups = [...(state.lookups ?? []).filter(value => value !== rootId), rootId].slice(-100);
      }
      if (dirtyState) await save(room, state, needPage ? key : undefined);
      if (!state.staleAggregates && projectionIds.length) {
        const shown = new Set(projectionIds);
        for (const staleKey of state.stalePages ?? []) {
          if (state.pages[staleKey]?.some(id => shown.has(id))) {
            await fetchPage<M>(room, state, staleKey);
          }
        }
      }
      return {
        snapshot: snapshotView<S>(state),
        root: state.messages[rootId] as M,
        page: pageIds!.map(id => state.messages[id] as M),
        projection: {
          generation: state.generation,
          messages: projectionIds.flatMap(id => state.messages[id] ? [state.messages[id] as M] : []),
        },
      };
    }),
    hasCachedPage: (room: string, query: URLSearchParams): boolean => {
      assertCurrent();
      const state = states.get(room);
      if (!state) return false;
      const key = query.toString();
      if (!state.stalePages?.includes(key) && state.pages[key]) return true;
      return coveredPage(state, query) !== undefined;
    },
    page: <M extends ChatHistoryMessage>(room: string, query: URLSearchParams): Promise<M[]> => serial(room, async () => {
      let state = await ensure(room);
      const key = query.toString();
      if (state.stalePages?.includes(key) && state.staleAggregates) state = await refreshAggregates(room, state, state.pages[key] ?? []);
      const ids = (state.stalePages?.includes(key) ? undefined : state.pages[key])
        ?? coveredPage(state, query) ?? await fetchPage<M>(room, state, key);
      return ids.map(id => state.messages[id] as M);
    }),
    readState,
    reconnect() { connection++; checked.clear(); },
    invalidate(room: string, metadata = false) {
      dirty.add(room); checked.delete(room);
      if (metadata) metadataDirty.set(room, ++nextMetadataInvalidation);
    },
    cursor(room: string) { return states.get(room)?.cursor; },
    generation(room: string) { return states.get(room)?.generation; },
    cachedRooms: (): string[] => [...states.keys()],
    releaseIdle(keepRooms?: ReadonlySet<string>): number {
      let evicted = 0;
      for (const room of [...states.keys()]) {
        if (keepRooms?.has(room) || chains.has(room) || unsaved.has(room)) continue;
        states.delete(room);
        pendingDeltas.delete(room);
        evicted += 1;
      }
      return evicted;
    },
    cachedMessages: <M extends ChatHistoryMessage>(room: string): M[] => {
      assertCurrent();
      const state = states.get(room);
      return state ? Object.values(state.messages) as M[] : [];
    },
    projection: <M extends ChatHistoryMessage>(room: string, ids: string[]) => serial(room, async () => {
      let state = await ensure(room);
      if (state.staleAggregates?.some(id => ids.includes(id))) state = await refreshAggregates(room, state, ids);
      const shown = new Set(ids);
      for (const key of state.staleAggregates ? [] : state.stalePages ?? [])
        if (state.pages[key]?.some(id => shown.has(id))) await fetchPage<M>(room, state, key);
      return { generation: state.generation, messages: ids.flatMap(id => state.messages[id] ? [state.messages[id] as M] : []) };
    }),
    receive: (room: string, batch: ChatHistoryBatch, subscribedAfter: string | undefined): Promise<string | undefined> => serial(room, async () => {
      const state = states.get(room) ?? await restore(room);
      if (!state) return undefined;
      if (!subscribedAfter || BigInt(subscribedAfter) > BigInt(state.cursor)) return (await ensure(room, true)).cursor;
      if (!await apply(room, state, batch, 'push')) { await remove(room); return undefined; }
      await save(room, state);
      return state.cursor;
    }),
    mergeMessage: (room: string, message: ChatHistoryMessage): Promise<void> => serial(room, async () => {
      const state = states.get(room) ?? await restore(room);
      const existing = state?.messages[message.id];
      if (!state || !existing) return;
      if (existing.deleted && !message.deleted) return;
      merge(room, state, message);
      state.snapshot.messages = state.snapshot.messages.map(m => state.messages[m.id] ?? m);
      await save(room, state);
    }),
    clear: (room: string, canClear?: () => boolean) => serial(room, async () => {
      if (canClear && !canClear()) return;
      if (canClear && !states.has(room) && input.store.prepareClear) {
        const exists = await input.store.prepareClear(room);
        assertCurrent();
        if (!exists || !canClear()) return;
      }
      await remove(room);
    }, !canClear),
  };
}
export type ChatHistory = ReturnType<typeof createChatHistory>;
