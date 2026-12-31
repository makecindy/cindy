export interface ConversationListState { conversationId: string; hidden: boolean; revision: number }
export interface HiddenChatGroup { id: string; name: string; revision: number; dissolvedAt?: string | null }
export type HiddenChatGroupsAction = { type: 'list' } | { type: 'restore'; id: string; revision: number };

type HiddenRoom = { id: string; name: string; state: string; kind: string; archived: boolean; dissolved_at?: string | null; list_hidden: boolean; list_revision: number };
type Request = <T>(path: string, method?: 'GET' | 'POST', body?: unknown) => Promise<T>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export class InvalidConversationListReceipt extends Error {
  constructor() { super('INVALID_CHAT_LIST_STATE'); }
}

function parseState(value: unknown): ConversationListState | null {
  const row = value as ConversationListState | null;
  if (!row || !uuid.test(row.conversationId) || typeof row.hidden !== 'boolean'
    || !Number.isSafeInteger(row.revision) || row.revision < 1) return null;
  return row;
}

function state(value: unknown): ConversationListState {
  const row = parseState(value);
  if (!row) throw new Error('INVALID_CHAT_LIST_STATE');
  return row;
}

async function* recoveryRooms(request: Request) {
  let after: string | undefined;
  do {
    const path = '/conversations?limit=100&includeHidden=true' + (after ? '&after=' + after : '');
    const page = await request<HiddenRoom[]>(path);
    if (!Array.isArray(page)) throw new Error('INVALID_CHAT_LIST');
    for (const room of page) {
      if (!room || !uuid.test(room.id) || (after && room.id <= after)) throw new Error('INVALID_CHAT_PAGE');
      after = room.id;
      if (room.state !== 'joined' || room.kind !== 'group' || (room.archived && !room.dissolved_at)) continue;
      if (typeof room.name !== 'string' || typeof room.list_hidden !== 'boolean'
        || !Number.isSafeInteger(room.list_revision) || room.list_revision < (room.list_hidden ? 1 : 0)) {
        throw new Error('INVALID_CHAT_LIST_STATE');
      }
      yield room;
    }
    if (page.length < 100) return;
  } while (after);
}

export function createConversationListState() {
  const rows = new Map<string, ConversationListState>();
  const listeners = new Set<(row: ConversationListState) => void>();
  let generation = 0;
  let synced = false;
  let syncing: Promise<void> | null = null;
  const merge = (value: unknown) => {
    const row = state(value);
    if ((rows.get(row.conversationId)?.revision ?? 0) >= row.revision) return;
    rows.set(row.conversationId, row);
    for (const notify of listeners) notify(row);
  };
  const sync = (request: Request, force = true): Promise<void> => {
    if (!force && synced) return Promise.resolve();
    if (syncing) return syncing;
    const epoch = generation;
    syncing = (async () => {
      try {
        let after: string | undefined;
        do {
          const page = await request<unknown[]>(`/conversation-list-state?limit=100${after ? `&after=${after}` : ''}`);
          if (epoch !== generation) throw new Error('CHAT_READ_INTERRUPTED');
          if (!Array.isArray(page)) throw new Error('INVALID_CHAT_LIST_STATE');
          for (const value of page) merge(value);
          const next = page.length === 100 ? state(page.at(-1)).conversationId : undefined;
          if (next && after && next <= after) throw new Error('INVALID_CHAT_PAGE');
          after = next;
        } while (after);
        synced = true;
      } catch (error) {
        if (generation === epoch) synced = false;
        throw error;
      }
    })().finally(() => { if (generation === epoch) syncing = null; });
    return syncing;
  };
  const observeRoom = (room: HiddenRoom) => {
    if (room.list_revision > 0) merge({ conversationId: room.id, hidden: room.list_hidden, revision: room.list_revision });
    return rows.get(room.id);
  };
  const canRestore = (room: HiddenRoom, row: ConversationListState | undefined): row is ConversationListState & { hidden: true } =>
    row?.hidden === true && (room.list_hidden || row.revision > room.list_revision);
  const writeHidden = async (request: Request, id: string, hidden: boolean, operationId: string, expectedRevision: number) => {
    const result = parseState(await request('/conversations/' + id + '/list-state', 'POST', { operationId, hidden, expectedRevision }));
    if (!result || result.conversationId !== id || result.hidden !== hidden || result.revision <= expectedRevision) {
      throw new InvalidConversationListReceipt();
    }
    merge(result);
    if (rows.get(id)?.hidden !== hidden) throw new Error('REVISION_CONFLICT');
  };
  return {
    merge,
    interruptPendingSync() {
      if (syncing) { generation++; syncing = null; }
    },
    hidden: (id: string) => rows.get(id)?.hidden === true,
    get: (id: string) => rows.get(id),
    revision: (id: string) => rows.get(id)?.revision ?? 0,
    ids: () => [...rows.keys()],
    subscribe(notify: (row: ConversationListState) => void) { listeners.add(notify); return () => { listeners.delete(notify); }; },
    sync,
    ensureSynced: (request: Request) => sync(request, false),
    async resync(request: Request) { if (syncing) await syncing; await sync(request); },
    async setHidden(request: Request, id: string, hidden: boolean, operationId: string) {
      if (!uuid.test(id)) throw new Error('INVALID_CHAT_ID');
      await this.sync(request);
      if ((rows.get(id)?.hidden ?? false) === hidden) return;
      await writeHidden(request, id, hidden, operationId, rows.get(id)?.revision ?? 0);
    },
    async listHiddenGroups(request: Request): Promise<HiddenChatGroup[]> {
      const groups: HiddenChatGroup[] = [];
      for await (const room of recoveryRooms(request)) {
        const row = observeRoom(room);
        if (canRestore(room, row)) {
          groups.push({
            id: room.id,
            name: room.name,
            revision: row.revision,
            ...(room.dissolved_at ? { dissolvedAt: room.dissolved_at } : {}),
          });
        }
      }
      return groups.filter(group => rows.get(group.id)?.revision === group.revision);
    },
    async restoreHiddenGroup(request: Request, id: string, revision: number, operationId: string) {
      if (!uuid.test(id)) throw new Error('INVALID_CHAT_ID');
      if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('INVALID_CHAT_LIST_STATE');
      for await (const room of recoveryRooms(request)) {
        if (room.id !== id) continue;
        const row = observeRoom(room);
        if (!room.list_hidden && !row?.hidden) return;
        if (!canRestore(room, row) || row.revision !== revision) {
          throw new Error('REVISION_CONFLICT');
        }
        await writeHidden(request, id, false, operationId, revision);
        return;
      }
      throw new Error('CONVERSATION_NOT_FOUND');
    },
  };
}
