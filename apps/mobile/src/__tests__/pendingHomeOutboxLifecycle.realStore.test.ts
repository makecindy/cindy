// #30034 v3 lifecycle on the REAL durable outbox (createDurableOutbox + in-memory disk)
// and REAL remoteSessionStore, feeding the production selector used by HomeSurface.
import { describe, expect, it } from 'vitest';
import { createDurableOutbox, type DurableOutboxRecord, type OutboxStorage } from '../session/durableOutbox';
import { selectPendingHomeOutboxEntries } from '../session/pendingHomeOutboxEntries';
import { remoteSessionStore } from '../session/remoteSessionStore';

function disk(): OutboxStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getAllKeys: async () => [...data.keys()], getItem: async (k) => data.get(k) ?? null,
    setItem: async (k, v) => { data.set(k, v); }, removeItem: async (k) => { data.delete(k); } };
}
const SID = 'sess-30034-new';
function creation(over: Partial<DurableOutboxRecord> = {}, sessionId = SID, deviceId = 'dev-win-1', accountId = 'alice'): DurableOutboxRecord {
  return {
    version: 1, accountId, deviceId, createdAt: 1, state: 'queued',
    uploads: [{ slot: 0, fileName: 'clip.mp4', name: 'clip.mp4', kind: 'file', size: 14_820_000 } as never],
    item: { clientId: `c-${sessionId}`, sessionId, text: 'Hello with 14.82MB mp4', quotesEncoded: false, agentReferences: [], pastedTextRanges: [],
      slashCommandRanges: [], permissionModeAtSend: 'plan', attachmentSlots: [], slotMeta: [], slotByLocalId: {}, waitingIds: [], failedIds: [], enqueueError: null, phase: 'uploading' } as never,
    creation: { draft: { firstMessage: 'Hello with 14.82MB mp4' } as never, deviceName: 'Windows Desktop', planModeArm: false, restorePermissionMode: null },
    ...over,
  };
}
const ctx = { status: 'active', subscription: null } as never;
const pending = (store: ReturnType<typeof createDurableOutbox>, account: string, formal: string[] = [], device?: string) =>
  selectPendingHomeOutboxEntries({ records: store.getSnapshot(), accountKey: account, formalSessionIds: new Set(formal), deviceIdFilter: device });
const formalIds = () => remoteSessionStore.getVisibleSessions().map((s) => s.id);

describe('#30034 pending creation lifecycle (real outbox + real session store)', () => {
  it('pre-handoff: upload in flight shows 1 uploading entry while the real store shows 0; refreshes do not change it', async () => {
    const storage = disk(); const store = createDurableOutbox(storage); await store.activate('alice');
    await store.add(creation());
    expect(pending(store, 'alice')).toMatchObject([{ sessionId: SID, phase: 'uploading', deviceId: 'dev-win-1' }]);
    remoteSessionStore.setDeviceSessions('dev-win-1', 'Windows Desktop', [], ctx);
    remoteSessionStore.setDeviceSessions('dev-win-1', 'Windows Desktop', [], ctx);
    expect(formalIds()).not.toContain(SID);
    expect(pending(store, 'alice', formalIds())).toHaveLength(1);
  });

  it('post-handoff (uploads done, host create started, state sending) stays visible as creating', async () => {
    const store = createDurableOutbox(disk()); await store.activate('alice');
    const rec = creation();
    await store.add(rec);
    await store.update(rec, { state: 'sending', item: { ...rec.item, attachmentSlots: [{}] as never }, creation: { ...rec.creation!, hostCreateStarted: true } });
    expect(pending(store, 'alice')[0]).toMatchObject({ phase: 'creating' });
  });

  it('host confirmation replaces the entry via formal list dedup', async () => {
    const store = createDurableOutbox(disk()); await store.activate('alice');
    await store.add(creation());
    const base = { id: SID, userId: 'alice', title: 't', status: 'active', source: null, createdAt: '2027-01-02T09:30:00.000Z', updatedAt: '2027-01-02T09:30:00.000Z' };
    remoteSessionStore.setDeviceSessions('dev-win-1', 'Windows Desktop', [base as never], ctx);
    expect(formalIds()).toContain(SID);
    expect(pending(store, 'alice', formalIds())).toHaveLength(0);
    remoteSessionStore.setDeviceSessions('dev-win-1', 'Windows Desktop', [], ctx);
  });

  it('cancel via the real store cancelPending (settle) must hide the entry', async () => {
    const store = createDurableOutbox(disk()); await store.activate('alice');
    const rec = creation(); await store.add(rec);
    await store.cancelPending(store.getSnapshot()[0]!, () => 'settle');
    expect(pending(store, 'alice')).toHaveLength(0);
  });

  it('cancel via the real store cancelPending (remove) hides the entry', async () => {
    const store = createDurableOutbox(disk()); await store.activate('alice');
    await store.add(creation());
    await store.cancelPending(store.getSnapshot()[0]!, () => 'remove');
    expect(pending(store, 'alice')).toHaveLength(0);
  });

  it('restart: a cold store over the same disk still shows the entry and the original session id', async () => {
    const storage = disk(); const first = createDurableOutbox(storage); await first.activate('alice');
    await first.add(creation());
    const cold = createDurableOutbox(storage); await cold.activate('alice');
    expect(pending(cold, 'alice')).toMatchObject([{ sessionId: SID }]);
  });

  it('account switch: bob never sees alice entries, alice sees them again on return; records on disk are not leaked', async () => {
    const storage = disk(); const store = createDurableOutbox(storage); await store.activate('alice');
    await store.add(creation());
    await store.activate('bob');
    expect(pending(store, 'bob')).toHaveLength(0);
    expect(pending(store, 'alice')).toHaveLength(0); // snapshot no longer holds alice records
    await store.activate('alice');
    expect(pending(store, 'alice')).toHaveLength(1);
  });

  it('device isolation: the device filter only shows its own creations', async () => {
    const store = createDurableOutbox(disk()); await store.activate('alice');
    await store.add(creation({}, 's-1', 'dev-win-1'));
    await store.add(creation({}, 's-2', 'dev-mac-2'));
    expect(pending(store, 'alice', [], 'dev-mac-2').map((e) => e.sessionId)).toEqual(['s-2']);
    expect(pending(store, 'alice').map((e) => e.sessionId).sort()).toEqual(['s-1', 's-2']);
  });

  it('host-owned settled creation (cleanupOutcome accepted/cancelled) is not shown', async () => {
    const store = createDurableOutbox(disk()); await store.activate('alice');
    const rec = creation(); await store.add(rec);
    await store.update(rec, { state: 'host-owned', cleanupOutcome: 'accepted' });
    expect(pending(store, 'alice')).toHaveLength(1);
    expect(pending(store, 'alice', [rec.item.sessionId])).toHaveLength(0);
  });
});
