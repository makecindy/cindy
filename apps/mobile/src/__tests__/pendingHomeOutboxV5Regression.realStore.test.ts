// #30034 v5 regression: real createDurableOutbox + real remoteSessionStore + v5 selector.
// Each case asserts the DESIRED behavior. Cases named GAP fail on v5 unless the selector keeps host-created
// records visible until the same-device formal row arrives.
import { afterEach, describe, expect, it } from 'vitest';
import { createDurableOutbox, type DurableOutboxRecord, type OutboxStorage } from '../session/durableOutbox';
import { deletedSessionCreationDraft } from '../session/cancelledCreationDraft';
import { selectPendingHomeOutboxEntries } from '../session/pendingHomeOutboxEntries';
import { remoteSessionStore } from '../session/remoteSessionStore';

const ctx = { status: 'active', subscription: null } as never;
const ISO = '2027-01-02T09:30:00.000Z';
function disk(): OutboxStorage { const d = new Map<string, string>();
  return { getAllKeys: async () => [...d.keys()], getItem: async (k) => d.get(k) ?? null, setItem: async (k, v) => { d.set(k, v); }, removeItem: async (k) => { d.delete(k); } }; }
function rec(over: Partial<DurableOutboxRecord> = {}, sessionId = 'sess-1', deviceId = 'dev-win', accountId = 'alice'): DurableOutboxRecord {
  return { version: 1, accountId, deviceId, createdAt: 1, state: 'queued', uploads: [],
    item: { clientId: `c-${accountId}-${deviceId}-${sessionId}`, sessionId, text: 'Hello', quotesEncoded: false, agentReferences: [], pastedTextRanges: [], slashCommandRanges: [],
      permissionModeAtSend: 'plan', attachmentSlots: [], slotMeta: [], slotByLocalId: {}, waitingIds: [], failedIds: [], enqueueError: null, phase: 'uploading' } as never,
    creation: { draft: { firstMessage: 'Hello' } as never, deviceName: 'PC', planModeArm: false, restorePermissionMode: null }, ...over };
}
const open = async (storage = disk(), owner = 'alice') => { const s = createDurableOutbox(storage); await s.activate(owner); return { s, storage }; };
const formalKeys = () => new Set(remoteSessionStore.getVisibleSessions().map((x) => `${(x as { deviceLinkDeviceId?: string }).deviceLinkDeviceId}:${x.id}`));
const pick = (s: ReturnType<typeof createDurableOutbox>, account = 'alice', device?: string) =>
  selectPendingHomeOutboxEntries({ records: s.getSnapshot(), accountKey: account, formalSessionKeys: formalKeys(), deviceIdFilter: device });
const row = (id: string, userId = 'alice') => ({ id, userId, title: 't', status: 'active', source: null, createdAt: ISO, updatedAt: ISO }) as never;

afterEach(() => { for (const d of ['dev-win', 'dev-mac']) remoteSessionStore.setDeviceSessions(d, d, [], ctx); });

describe('v5 device / account identity collisions', () => {
  it('same session id on another device does not hide this device entry', async () => {
    const { s } = await open(); await s.add(rec({}, 'same', 'dev-win'));
    remoteSessionStore.setDeviceSessions('dev-mac', 'Mac', [row('same')], ctx);
    expect(pick(s).map((e) => `${e.deviceId}:${e.sessionId}`)).toEqual(['dev-win:same']);
  });
  it('same session id on two devices yields two entries', async () => {
    const { s } = await open(); await s.add(rec({}, 'same', 'dev-win')); await s.add(rec({}, 'same', 'dev-mac'));
    expect(pick(s)).toHaveLength(2);
  });
  it('same ids under another account are never shown, and switching back restores them', async () => {
    const { s, storage } = await open(); await s.add(rec({}, 'same', 'dev-win', 'alice'));
    const bob = await open(storage, 'bob'); await bob.s.add(rec({}, 'same', 'dev-win', 'bob'));
    expect(pick(bob.s, 'bob').map((e) => e.sessionId)).toEqual(['same']);
    expect(pick(bob.s, 'alice')).toHaveLength(0);
    const back = await open(storage, 'alice');
    expect(pick(back.s, 'alice')).toHaveLength(1);
  });
});

describe('v5 accepted / hostCreated -> list arrival window (delivery-shaped records)', () => {
  // Shape copied from durableOutboxDelivery atomic accepted update: state host-owned, retrySafe, hostCreated.
  const acceptedPatch = (r: DurableOutboxRecord): Partial<DurableOutboxRecord> => ({ state: 'host-owned', retrySafe: true, enqueueStarted: true, creation: { ...r.creation!, hostCreated: true } });
  it('GAP: after delivery accepted (hostCreated) and before the list row arrives the task must stay visible', async () => {
    const { s } = await open(); const r = rec(); await s.add(r); await s.update(r, acceptedPatch(r));
    expect(pick(s)).toHaveLength(1);                               // list not yet refreshed
    await new Promise((res) => setTimeout(res, 25));                // real delay before the list arrives
    remoteSessionStore.setDeviceSessions('dev-win', 'PC', [row('sess-1')], ctx);
    expect(pick(s)).toHaveLength(0);                               // exactly one owner after arrival
  });
  it('GAP: after restart the accepted record is still visible until the list row arrives', async () => {
    const { s, storage } = await open(); const r = rec(); await s.add(r); await s.update(r, acceptedPatch(r));
    const cold = await open(storage);
    expect(pick(cold.s)).toHaveLength(1);
  });
  it('finish(accepted) (cleanupOutcome accepted) keeps an entry until the list row arrives', async () => {
    const { s } = await open(); const r = rec(); await s.add(r); await s.update(r, { state: 'host-owned', cleanupOutcome: 'accepted' });
    expect(pick(s)).toHaveLength(1);
  });
});

describe('v5 cancel / delete / restart ghosts', () => {
  it('cancelPending(settle) never resurrects after restart', async () => {
    const { s, storage } = await open(); await s.add(rec());
    await s.cancelPending(s.getSnapshot()[0]!, () => 'settle');
    expect(pick(s)).toHaveLength(0);
    expect(pick((await open(storage)).s)).toHaveLength(0);
  });
  it('deleted-session draft (editReady) never resurrects after restart', async () => {
    const { s, storage } = await open(); const r = rec(); await s.add(r); await s.update(r, deletedSessionCreationDraft(r) as never);
    expect(pick(s)).toHaveLength(0);
    expect(pick((await open(storage)).s)).toHaveLength(0);
  });
  it('late formal row after removal leaves no ghost', async () => {
    const { s } = await open(); const r = rec(); await s.add(r); await s.remove(s.getSnapshot()[0]!);
    remoteSessionStore.setDeviceSessions('dev-win', 'PC', [row('sess-1')], ctx);
    expect(pick(s)).toHaveLength(0);
  });
});
