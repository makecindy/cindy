import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { LocationsSnapshot } from '../../../desktop/src/main/maker-ipc/controlledModelCatalog.ts';
import { createHostSharedModelList } from './shared-model-list.ts';

const share = (shareId: string, status: ProviderShareReceived['status'] = 'active'): ProviderShareReceived => ({
  shareId, memberId: 'member-' + shareId, providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: 'mac-' + shareId,
  deviceName: 'Mac', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' }, status, hostOnline: true, hostCapable: true,
});
const ids = (answer: LocationsSnapshot) => answer.locations.map(location => location.agentDeviceId);

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const state = {
    key: 'connection-1', shares: [] as ProviderShareReceived[], confirmed: false, unreadable: false, blocked: false,
    refreshes: 0, slow: null as PromiseWithResolvers<void> | null, warnings: [] as string[], notices: 0,
  };
  let receivedChanged = () => {};
  const list = createHostSharedModelList({
    runtimeKey() {
      if (state.unreadable) throw new Error('unreadable');
      return state.key;
    },
    receivedShares: () => ({
      list: () => state.shares,
      state: () => state.confirmed ? 'confirmed' : 'unavailable',
      requests: () => ({ async refresh() { state.refreshes++; await state.slow?.promise; } }),
    }),
    onReceivedChanged(listener) { receivedChanged = listener; return () => { receivedChanged = () => {}; }; },
    canRunHere: row => row.status === 'active',
    blockedByPolicy: () => state.blocked,
    warn: code => { state.warnings.push(code); },
  });
  list.onChanged(() => { state.notices++; });
  t.after(list.close);
  return {
    state, locations: list.locations,
    async poll() { receivedChanged(); await nextTurn(); },
    async receive(shares: ProviderShareReceived[]) {
      Object.assign(state, { shares: [], confirmed: false });
      receivedChanged();
      Object.assign(state, { shares, confirmed: true });
      receivedChanged();
      await nextTurn();
    },
  };
}

test('a share list that is still loading delays the first answer by five seconds at most, then announces itself', async t => {
  const f = setup(t);
  f.state.slow = Promise.withResolvers<void>();
  let answered = false;
  const first = f.locations().finally(() => { answered = true; });
  t.mock.timers.tick(4_999);
  await nextTurn();
  assert.equal(answered, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await first, { status: 'degraded', locations: [] });
  await f.receive([share('a')]);
  f.state.slow.resolve();
  await nextTurn();
  assert.equal(f.state.notices, 1);
  assert.deepEqual(ids(await f.locations()), ['share:a']);
});

test('asking again answers at once and rechecks the shares in the background, at most every thirty seconds', async t => {
  const f = setup(t);
  await f.receive([share('a')]);
  f.state.slow = Promise.withResolvers<void>();
  await f.locations();
  t.mock.timers.tick(29_999);
  await f.locations();
  assert.equal(f.state.refreshes, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(ids(await f.locations()), ['share:a']);
  assert.equal(f.state.refreshes, 2);
});

test('only a change the picker would show is announced, once; an ordinary poll or a reconnect with the same shares is not', async t => {
  const f = setup(t);
  await f.receive([share('a')]);
  await f.receive([share('a'), share('b')]);
  await f.locations();
  await f.receive([share('a'), share('b')]);
  await f.receive([share('a'), share('b'), share('c', 'paused')]);
  Object.assign(f.state, { key: 'connection-2', shares: [], confirmed: false, slow: Promise.withResolvers<void>() });
  await f.poll();
  await f.receive([share('a'), share('b')]);
  f.state.slow!.resolve();
  await nextTurn();
  assert.equal(f.state.notices, 0);
  await f.receive([share('a'), share('b', 'paused')]);
  assert.equal(f.state.notices, 1);
  await f.receive([share('a'), share('b')]);
  assert.equal(f.state.notices, 2);
  Object.assign(f.state, { shares: [], confirmed: false });
  await f.poll();
  assert.equal(f.state.notices, 3);
});

test('a list that could not be loaded is announced when it arrives, even with nothing in it, and not before', async t => {
  const f = setup(t);
  assert.deepEqual(await f.locations(), { status: 'degraded', locations: [] });
  await f.poll();
  assert.equal(f.state.notices, 0);
  await f.receive([]);
  await f.poll();
  assert.equal(f.state.notices, 1);
  assert.deepEqual(await f.locations(), { status: 'complete', locations: [] });
});

test('a Host that may not use received shares offers none and never asks for them; an open picker hears when that starts and ends', async t => {
  const f = setup(t);
  f.state.blocked = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await f.locations(), { status: 'complete', locations: [] });
    t.mock.timers.tick(30_000);
  }
  assert.equal(f.state.refreshes, 0);
  f.state.blocked = false;
  await f.receive([share('a')]);
  assert.equal(f.state.notices, 1);
  assert.deepEqual(ids(await f.locations()), ['share:a']);
  f.state.blocked = true;
  await f.poll();
  assert.equal(f.state.notices, 2);
  assert.deepEqual(await f.locations(), { status: 'complete', locations: [] });
});

test('shares that cannot be read leave the answer incomplete instead of failing it, and come back on their own', async t => {
  const f = setup(t);
  await f.receive([share('a')]);
  await f.locations();
  f.state.unreadable = true;
  await f.poll();
  for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual(await f.locations(), { status: 'degraded', locations: [] });
  assert.deepEqual(f.state.warnings, ['SHARED_MODEL_LIST_FAILED']);
  f.state.unreadable = false;
  await f.poll();
  assert.equal(f.state.notices, 1);
  assert.deepEqual(ids(await f.locations()), ['share:a']);
});
