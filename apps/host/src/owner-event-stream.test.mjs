import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostClient, startHostEventBridge } from '../../desktop/src/main/host-delegation.ts';
import { createEventHub } from './events.mjs';
import { createHostServer } from './server.mjs';

// Loopback integration: the real Desktop decoder requires a contiguous sequence
// even when a native-only event is hidden. A synthetic account change must update
// the subscription without dropping public events or forwarding private data.
test('owner event stream synchronizes before opening, hides payloads, and reconnects on generation change', { timeout: 5000 }, async t => {
  const events = createEventHub();
  let authoritative = { dataOwnerId: 'fixture-owner', ownerGeneration: 1 };
  let owner = { dataOwnerId: null, ownerGeneration: 0 };
  const token = 'fixture-bearer';
  const instanceId = 'fixture-host';
  const server = createHostServer({
    token, instanceId, events,
    requiresNativeOwnerEvent: event => event.type === 'fixture_private',
    readSessionOwnerStamp: () => authoritative,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const observed = [];
  const result = Promise.withResolvers();
  const stop = startHostEventBridge({
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    token, instanceId, owner: () => owner,
    beforeEvents: async () => { owner = authoritative; },
    onError: error => result.reject(error),
    broadcast: event => {
      if (event.type === 'fixture_private') observed.push(event.value);
      if (event.value === 'first') {
        authoritative = { ...authoritative, ownerGeneration: 2 };
        events.publish({ type: 'fixture_private', ownerStamp: authoritative, value: 'second' });
        events.publish({ ...authoritative, type: 'auth_changed' });
        events.publish({ type: 'done' });
      }
      if (event.type === 'fixture_fence' && !observed.includes('first')) result.reject(new Error('Missing initial owner event'));
      if (event.type === 'done') result.resolve();
    },
    onAuthChanged: stamp => {
      owner = { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
      stop.refreshOwner();
    },
    onConnectionState: state => {
      if (state.status !== 'connected') return;
      if (state.connection === 1) {
        events.publish({ type: 'fixture_private', ownerStamp: { ...owner, dataOwnerId: 'other' }, value: 'hidden' });
        events.publish({ type: 'fixture_private', ownerStamp: authoritative, value: 'first' });
        events.publish({ type: 'fixture_fence' });

      }
    },
  });
  t.after(stop);
  await result.promise;
  assert.deepEqual(observed, ['first', 'second']);
});

test('rechecks the owner after subscribing and before reporting ready', { timeout: 5000 }, async t => {
  const events = createEventHub();
  let authoritative = { dataOwnerId: 'previous', ownerGeneration: 1 };
  let owner;
  const token = 'fixture-bearer';
  const instanceId = 'fixture-host';
  const server = createHostServer({ token, instanceId, events });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const result = Promise.withResolvers();
  let switched = false;
  const stop = startHostEventBridge({
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    token, instanceId, owner: () => owner,
    beforeEvents: async () => {
      owner = authoritative;
      if (!switched) {
        switched = true;
        authoritative = { dataOwnerId: 'next', ownerGeneration: 2 };
        events.publish({ ...authoritative, type: 'auth_changed' });
      }
    },
    broadcast: () => {},
    onError: error => result.reject(error),
    onConnectionState: state => { if (state.status === 'connected') result.resolve(state.connection); },
  });
  t.after(stop);
  assert.equal(await result.promise, 2);
  assert.deepEqual(owner, authoritative);
});

test('reports authorization required when the owner preflight returns 401', { timeout: 5000 }, async t => {
  const server = createHostServer({ token: 'fixture-bearer', instanceId: 'fixture-host', events: createEventHub() });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const config = { baseUrl: 'http://127.0.0.1:' + server.address().port, token: 'rejected', instanceId: 'fixture-host' };
  const client = createHostClient(config);
  const result = Promise.withResolvers();
  const stop = startHostEventBridge({
    ...config,
    owner: () => ({ dataOwnerId: null, ownerGeneration: 0 }),
    beforeEvents: async signal => { await client.request('/api/auth/state', null, signal); },
    broadcast: () => {},
    onError: error => result.reject(error),
    onConnectionState: state => { if (state.status === 'authorization-required') result.resolve(state.connection); },
  });
  t.after(stop);
  assert.equal(await result.promise, 1);
});
