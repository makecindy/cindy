export interface ConversationListState { conversationId: string; hidden: boolean; revision: number }
type Request = <T>(path: string, method?: 'GET' | 'POST', body?: unknown) => Promise<T>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function state(value: unknown): ConversationListState {
  const row = value as ConversationListState | null;
  if (!row || !uuid.test(row.conversationId) || typeof row.hidden !== 'boolean'
    || !Number.isSafeInteger(row.revision) || row.revision < 1) throw new Error('INVALID_CHAT_LIST_STATE');
  return row;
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
      const result = state(await request(`/conversations/${id}/list-state`, 'POST', {
        operationId, hidden, expectedRevision: rows.get(id)?.revision ?? 0,
      }));
      if (result.conversationId !== id || result.hidden !== hidden) throw new Error('INVALID_CHAT_LIST_STATE');
      merge(result);
      if (rows.get(id)?.hidden !== hidden) throw new Error('REVISION_CONFLICT');
    },
  };
}
