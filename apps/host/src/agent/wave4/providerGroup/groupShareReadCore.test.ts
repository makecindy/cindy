import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { HostShareDirectory, ShareGuestAccess, ShareReadGuard } from '../../provider-share-directory.js';
import { createGroupShareRead, type GroupShareReadGuest } from './groupShareReadCore.js';
import { isRemoteShareLinkCreate, refuseApprovalWatch, refuseUntilShareCutover } from './groupCutoverGuardCore.js';

const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

function row(shareId: string): ProviderShareReceived {
  return {
    shareId, memberId: 'me', providerId: 'anthropic', providerLabel: 'Claude', hostDeviceId: 'owner-mac', deviceName: 'Mac',
    owner: { displayName: 'Owner', avatarUrl: null, region: 'global' }, status: 'active', hostOnline: true, hostCapable: true,
  };
}

function fixture() {
  const state = { key: 'owner-a' as string | null, opens: 0, failOpen: false };
  const guests: (GroupShareReadGuest & { started: number; stopped: number; fire(): void; refreshes: string[] })[] = [];
  const read = createGroupShareRead({
    scopeKey: () => state.key,
    open() {
      if (state.failOpen) throw new Error('boom');
      state.opens++;
      const listeners = new Set<(changed: boolean) => void>();
      const rows = [row('a' + state.opens)];
      const guest = {
        started: 0, stopped: 0, refreshes: [] as string[],
        start() { guest.started++; },
        stop() { guest.stopped++; },
        list: () => rows,
        accessEpoch: () => state.opens,
        state: () => 'confirmed' as const,
        removed: () => false,
        confirmedIds: () => new Set(rows.map(item => item.shareId)),
        onChanged(listener: (changed: boolean) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        requests: { refresh: async (reason: string) => { guest.refreshes.push(reason); } },
        fire() { for (const listener of [...listeners]) listener(true); },
      };
      guests.push(guest);
      return { guest, directory: { id: state.opens } as unknown as HostShareDirectory };
    },
    warn: () => {},
  });
  return { state, guests, read };
}

test('the group runtime and the reshare executor read one shared instance per owner scope and never start a second poll', async () => {
  const { state, guests, read } = fixture();
  const shares = read.ports.receivedShares();
  assert.ok(shares);
  assert.deepEqual(shares.list().map(item => item.shareId), ['a1']);
  assert.deepEqual(read.reshareReceived.list().map(item => item.shareId), ['a1']);
  assert.deepEqual([...read.reshareReceived.confirmedIds() ?? []], ['a1']);
  assert.equal(read.ports.shareDirectory(), read.directory());
  await shares.requests().refresh('remote-group');
  assert.deepEqual([state.opens, guests[0]!.started, guests[0]!.refreshes], [1, 1, ['remote-group']]);
});

test('a new owner scope stops the old instance, opens a fresh one and drops events from the old one', async () => {
  const { state, guests, read } = fixture();
  let events = 0;
  read.ports.onReceivedChanged(() => { events++; });
  const before = read.ports.receivedShares()!;
  await settle();
  events = 0;
  state.key = 'owner-b';
  assert.deepEqual(read.ports.receivedShares()!.list().map(item => item.shareId), ['a2']);
  assert.equal(guests[0]!.stopped, 1);
  assert.deepEqual(before.list(), [], 'a handle from the old scope reads nothing');
  assert.equal(before.state(), 'unavailable');
  await settle();
  events = 0;
  guests[0]!.fire();
  assert.equal(events, 0, 'the retired instance no longer reaches listeners');
  guests[1]!.fire();
  assert.equal(events, 1);
});

test('without an owner scope there are no share ports, and the group reads shared computers as unreachable', async () => {
  const { state, guests, read } = fixture();
  read.ports.receivedShares();
  state.key = null;
  assert.equal(read.ports.receivedShares(), null);
  assert.equal(read.ports.shareDirectory(), null);
  assert.equal(read.reshareReceived.confirmedIds(), null, 'the reshare executor removes nobody without a confirmed set');
  assert.deepEqual(read.reshareReceived.list(), []);
  assert.equal(guests[0]!.stopped, 1);
  state.failOpen = true;
  state.key = 'owner-c';
  assert.equal(read.ports.receivedShares(), null, 'a failed open fails closed');
});

test('shareChanged sends nothing extra, close stops the instance and later reads open nothing', () => {
  const { state, guests, read } = fixture();
  read.ports.receivedShares();
  read.ports.shareChanged('anthropic');
  read.close();
  assert.equal(guests[0]!.stopped, 1);
  assert.equal(read.ports.receivedShares(), null);
  assert.equal(state.opens, 1);
});

test('a retired share handle fails closed on accessEpoch and never triggers another refresh', async () => {
  const { state, guests, read } = fixture();
  const before = read.ports.receivedShares()!;
  const beforeRequests = before.requests();
  const activeEpoch = before.accessEpoch('a1');
  const absentEpoch = before.accessEpoch('missing');
  assert.equal(activeEpoch, 1);

  state.key = 'owner-b';
  read.ports.receivedShares();
  assert.equal(guests[0]!.stopped, 1);

  const retiredEpoch = before.accessEpoch('a1');
  assert.equal(Number.isNaN(retiredEpoch), true);
  assert.notEqual(retiredEpoch, activeEpoch, 'retired epoch never matches the prior active epoch');
  assert.notEqual(before.accessEpoch('missing'), absentEpoch, 'retired epoch never matches a prior zero epoch');
  assert.equal(before.accessEpoch('a1') === before.accessEpoch('a1'), false, 'runtimeCore === epoch comparison never passes on a retired handle');
  await before.requests().refresh('after-scope-switch');
  await beforeRequests.refresh('cached-after-scope-switch');
  assert.deepEqual(guests[0]!.refreshes, [], 'retired handle never invokes guest refresh');

  const second = read.ports.receivedShares()!;
  const secondRequests = second.requests();
  const secondEpoch = second.accessEpoch('a2');
  read.close();
  assert.equal(second.accessEpoch('a2') === secondEpoch, false);
  await second.requests().refresh('after-close');
  await secondRequests.refresh('cached-after-close');
  assert.deepEqual(guests[1]!.refreshes, [], 'closed handle never invokes guest refresh');
});

test('creating a share link on another computer is refused before any request leaves, other remote management passes', () => {
  const create = { action: 'remote-manage', deviceId: 'mac-2', request: { action: 'manage-share', command: { action: 'create-link', providerId: 'anthropic' } } };
  assert.equal(isRemoteShareLinkCreate(create), true);
  assert.throws(() => refuseUntilShareCutover(create), /UNSUPPORTED_CAPABILITY/);
  for (const allowed of [
    { action: 'remote-manage', deviceId: 'mac-2', request: { action: 'manage-share', command: { action: 'owned', range: '7d' } } },
    { action: 'remote-manage', deviceId: 'mac-2', request: { action: 'manage-share', command: { action: 'approve', requestId: 'r' } } },
    { action: 'remote-manage', deviceId: 'mac-2', request: { action: 'manage-group', command: { action: 'get', providerId: 'anthropic' } } },
    { action: 'save', providerId: 'anthropic' }, null, 'create-link',
  ]) assert.doesNotThrow(() => refuseUntilShareCutover(allowed));
  assert.throws(() => refuseApprovalWatch(), /UNSUPPORTED_CAPABILITY/);
});

test('borrowed mode never calls open, start or stop, cleans up only its own listeners, and fails closed on retired handles including reads in flight', async () => {
  const guestListeners = new Set<(changed: boolean) => void>();
  const runtimeListeners = new Set<() => void>();
  const state = {
    key: 'scope-1' as string | null,
    current: true,
    opens: 0,
    starts: 0,
    stops: 0,
    refreshes: [] as string[],
    rows: [row('s1')],
    releases: [] as Array<() => void>,
  };
  const guest: GroupShareReadGuest = {
    start() { state.starts++; },
    stop() { state.stops++; },
    list: () => state.rows,
    accessEpoch: () => 7,
    state: () => 'confirmed',
    removed: () => false,
    confirmedIds: () => new Set(state.rows.map(item => item.shareId)),
    onChanged(listener) {
      guestListeners.add(listener);
      return () => { guestListeners.delete(listener); };
    },
    requests: {
      refresh: async reason => { state.refreshes.push(reason); },
    },
  };
  async function heldRead(shareId: string, guard: ShareReadGuard) {
    guard.assertCurrent();
    guard.captured?.(directory.captureShareGuestAccess(shareId));
    await new Promise<void>(resolve => { state.releases.push(resolve); });
    return { ok: true as const, result: { providers: [] } };
  }
  const directory: HostShareDirectory = {
    captureShareGuestAccess(shareId: string): ShareGuestAccess {
      return {
        shareId,
        memberId: 'me',
        hostDeviceId: 'owner-mac',
        accessEpoch: 7,
        refusal: 0,
        revocation: { state: 'current', target: 'share:' + shareId, epoch: 1 } as unknown as ShareGuestAccess['revocation'],
        assertCurrent() {},
      };
    },
    readCatalog: (shareId, _args, guard) => heldRead(shareId, guard),
    readModelSource: (shareId, _channel, _args, guard) => heldRead(shareId, guard),
  };
  const openView = () => createGroupShareRead({
    scopeKey: () => state.key,
    open() {
      state.opens++;
      throw new Error('borrowed mode must never fall back to open()');
    },
    borrowed: {
      read: () => (state.current ? { guest, directory, current: () => state.current } : null),
      onChanged(listener) {
        runtimeListeners.add(listener);
        return () => { runtimeListeners.delete(listener); };
      },
    },
    warn: () => {},
  });

  const view1 = openView();
  const view2 = openView();
  let view1Events = 0;
  let view2Events = 0;
  view1.ports.onReceivedChanged(() => { view1Events++; });
  view2.ports.onReceivedChanged(() => { view2Events++; });
  assert.equal(guestListeners.size, 2, 'one guest listener per active borrowed view');
  assert.equal(runtimeListeners.size, 2, 'one lifecycle listener per active borrowed view');
  assert.deepEqual([state.opens, state.starts, state.stops], [0, 0, 0]);

  const shares1 = view1.ports.receivedShares()!;
  const dir1 = view1.directory()!;
  assert.equal(view1.ports.shareDirectory(), dir1);
  const captured: ShareGuestAccess[] = [];
  const guard: ShareReadGuard = {
    signal: new AbortController().signal,
    assertCurrent: () => {},
    captured(access) { captured.push(access); },
  };
  const inFlight = [
    dir1.readCatalog('s1', [{ capabilities: ['provider-group'] }], guard),
    dir1.readModelSource('s1', 'maker:get-capabilities', ['codex'], guard),
  ];
  await settle();
  assert.equal(captured.length, 2);
  view1Events = 0;
  view2Events = 0;

  view1.close();
  assert.equal(state.stops, 0, 'closing view1 never stops the borrowed guest');
  assert.equal(guestListeners.size, 1, 'closing view1 removes only its own guest listener');
  assert.equal(runtimeListeners.size, 1, 'closing view1 removes only its own lifecycle listener');
  for (const access of captured) assert.throws(() => access.assertCurrent(), /PRECONDITION_FAILED/);
  for (const release of state.releases) release();
  for (const read of inFlight) await assert.rejects(read, /PRECONDITION_FAILED/, 'a read in flight settling after close fails closed');

  assert.deepEqual(shares1.list(), []);
  assert.equal(Number.isNaN(shares1.accessEpoch('s1')), true);
  await shares1.requests().refresh('stale');
  assert.deepEqual(state.refreshes, []);

  for (const listener of [...guestListeners]) listener(true);
  assert.equal(view1Events, 0);
  assert.equal(view2Events, 1);
  assert.deepEqual(view2.ports.receivedShares()!.list().map(item => item.shareId), ['s1']);

  state.current = false;
  assert.equal(view2.ports.receivedShares(), null, 'borrowed current()=false fails closed without fallback to open()');
  assert.equal(state.opens, 0);
  for (const listener of [...runtimeListeners]) listener();
  assert.equal(guestListeners.size, 0, 'retired borrowed view unsubscribes from the old guest');
  view2.close();
  assert.equal(runtimeListeners.size, 0);
  assert.deepEqual([state.opens, state.starts, state.stops], [0, 0, 0]);
});

test('synchronous onChanged during registration does not hit TDZ or leak listeners, and post-close subscribe stays silent', async () => {
  const guestListeners = new Set<(changed: boolean) => void>();
  let warnings = 0;
  const syncGuest: GroupShareReadGuest = {
    start() {},
    stop() {},
    list: () => [row('sync-1')],
    accessEpoch: () => 1,
    state: () => 'confirmed',
    removed: () => false,
    confirmedIds: () => new Set(['sync-1']),
    onChanged(listener) {
      guestListeners.add(listener);
      listener(true);
      return () => { guestListeners.delete(listener); };
    },
    requests: { refresh: async () => {} },
  };
  const read = createGroupShareRead({
    scopeKey: () => 'scope-sync',
    borrowed: { read: () => ({ guest: syncGuest, directory: null, current: () => true }) },
    warn: () => { warnings++; },
  });
  const shares = read.ports.receivedShares();
  assert.ok(shares);
  assert.deepEqual(shares.list().map(item => item.shareId), ['sync-1']);
  assert.equal(warnings, 0);
  assert.equal(guestListeners.size, 1);

  read.close();
  let lateCalls = 0;
  const offLate = read.ports.onReceivedChanged(() => { lateCalls++; });
  await settle();
  offLate();
  assert.equal(lateCalls, 0);
  assert.equal(guestListeners.size, 0);
});
