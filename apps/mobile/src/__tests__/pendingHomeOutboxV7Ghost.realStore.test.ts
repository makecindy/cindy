// v7 permanent-ghost probes (real createDurableOutbox + real selector). Desired behaviour asserted.
import { describe, expect, it } from 'vitest';
import { createDurableOutbox, type DurableOutboxRecord, type OutboxStorage } from '../session/durableOutbox';
import { selectPendingHomeOutboxEntries } from '../session/pendingHomeOutboxEntries';

function disk(): OutboxStorage { const d = new Map<string, string>();
  return { getAllKeys: async () => [...d.keys()], getItem: async (k) => d.get(k) ?? null, setItem: async (k, v) => { d.set(k, v); }, removeItem: async (k) => { d.delete(k); } }; }
function rec(over: Partial<DurableOutboxRecord> = {}): DurableOutboxRecord {
  return { version: 1, accountId: 'alice', deviceId: 'dev-win', createdAt: 1, state: 'queued', uploads: [],
    item: { clientId: 'c1', sessionId: 'sess-1', text: 'Hello', quotesEncoded: false, agentReferences: [], pastedTextRanges: [], slashCommandRanges: [], permissionModeAtSend: 'plan',
      attachmentSlots: [], slotMeta: [], slotByLocalId: {}, waitingIds: [], failedIds: [], enqueueError: null, phase: 'uploading' } as never,
    creation: { draft: { firstMessage: 'Hello' } as never, deviceName: 'PC', planModeArm: false, restorePermissionMode: null }, ...over };
}
const pick = (s: ReturnType<typeof createDurableOutbox>) => selectPendingHomeOutboxEntries({ records: s.getSnapshot(), accountKey: 'alice', formalSessionKeys: new Set() });

describe('v7 ghost probes', () => {
  it('host archived the new session (delivery sets hostCreated + state failed): entry must not stay forever as failed', async () => {
    const s = createDurableOutbox(disk()); await s.activate('alice'); const r = rec(); await s.add(r);
    await s.update(r, { state: 'failed', error: undefined, creation: { ...r.creation!, hostCreated: true, hostArchived: true } });
    expect(pick(s)).toHaveLength(0);
  });
  it('settled accepted record (cleanup finished) is removed from the snapshot, so no ghost remains', async () => {
    const s = createDurableOutbox(disk()); await s.activate('alice'); const r = rec(); await s.add(r);
    await s.update(r, { state: 'host-owned', cleanupOutcome: 'accepted' });
    await s.remove(s.getSnapshot()[0]!);
    expect(pick(s)).toHaveLength(0);
  });
  it('offline restart keeps an accepted entry only until the formal key arrives', async () => {
    const st = disk(); const s = createDurableOutbox(st); await s.activate('alice'); const r = rec(); await s.add(r);
    await s.update(r, { state: 'host-owned', retrySafe: true, creation: { ...r.creation!, hostCreated: true } });
    const cold = createDurableOutbox(st); await cold.activate('alice');
    expect(pick(cold)).toHaveLength(1);
    expect(selectPendingHomeOutboxEntries({ records: cold.getSnapshot(), accountKey: 'alice', formalSessionKeys: new Set(['dev-win:sess-1']) })).toHaveLength(0);
  });
});
