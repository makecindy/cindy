import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { HostShareDirectory } from '../../provider-share-directory.js';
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
