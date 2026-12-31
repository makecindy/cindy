import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { USAGE_TODAY_SPEND_CHANGED } from '../../desktop/src/main/usageBroadcasterCore.ts';
import { createHostClient, startHostEventBridge } from '../../desktop/src/main/host-delegation.ts';
import { requiresNativeOwnerEvent } from './assembly/native-owner-events.ts';
import { createEventHub } from './events.mjs';
import { createHostServer } from './server.mjs';
import { createWebAuth } from './web-auth.mjs';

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

test('automation events reach only connections of their own account, live and on replay', { timeout: 10_000 }, async t => {
  const events = createEventHub();
  const ownerA = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const ownerB = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
  let current = ownerA;
  const token = 'fixture-bearer';
  const instanceId = 'fixture-host';
  const server = createHostServer({ token, instanceId, events, requiresNativeOwnerEvent, readSessionOwnerStamp: () => current });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const changed = (ownerStamp, scheduleId) => events.publish({ type: 'schedule_event', event: { type: 'changed', scheduleId }, ownerStamp });
  const received = async owner => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/events?since=0', {
      headers: { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId,
        'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) },
      signal: AbortSignal.timeout(8_000),
    });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!buffer.includes('"channel":"fixture:public"')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    await reader.cancel();
    return buffer.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
      .filter(event => event.type === 'schedule_event').map(event => event.event.scheduleId);
  };
  changed(ownerA, 'schedule-a');
  current = ownerB;
  changed(ownerB, 'schedule-b');
  events.publish({ type: 'plugin_push', channel: 'fixture:public' });
  assert.deepEqual(await received(ownerB), ['schedule-b']);
  assert.deepEqual(await received(ownerA), []);
});

test('the Host shares one native owner filter for GitHub and window terminal events', { timeout: 5000 }, async t => {
  const events = createEventHub();
  const ownerStamp = { dataOwnerId: 'fixture-owner', ownerGeneration: 3 };
  const token = 'fixture-bearer';
  const instanceId = 'fixture-host';
  const server = createHostServer({
    token, instanceId, events, requiresNativeOwnerEvent,
    readSessionOwnerStamp: () => ownerStamp,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const privateEvents = [
    { type: 'plugin_push', channel: 'git-context:github-connected' },
    { type: 'plugin_push', channel: 'binding:changed' },
    { type: 'terminal_data', id: 'fixture-tab', chunk: 'fixture-output' },
    { type: 'terminal_exit', id: 'fixture-tab', exit: { code: 1, signal: null } },
  ];
  const published = privateEvents.map(event => events.publish({ ...event, ownerStamp }));
  const fence = events.publish({ type: 'plugin_push', channel: 'fixture:public' });
  const nativeHeaders = {
    'x-cindy-host-instance': instanceId,
    'x-cindy-host-owner': ownerStamp.dataOwnerId,
    'x-cindy-host-owner-generation': String(ownerStamp.ownerGeneration),
  };
  async function readEvents(headers) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/events?since=0', {
      headers: { authorization: 'Bearer ' + token, ...headers }, signal: AbortSignal.timeout(4000),
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (!buffer.includes('"channel":"fixture:public"')) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      return buffer.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    } finally {
      await reader.cancel();
    }
  }
  assert.deepEqual(await readEvents(nativeHeaders), [...published, fence]);
  const hidden = [...published.map(({ seq }) => ({ type: 'host_event_hidden', seq })), fence];
  assert.deepEqual(await readEvents({}), hidden);
  assert.deepEqual(await readEvents({ ...nativeHeaders, 'x-cindy-host-owner-generation': '2' }), hidden);
});

test('new_maker_worktree_branch_changed is hidden from web, non-document, and mismatched-owner SSE clients', { timeout: 5000 }, async t => {
  const events = createEventHub();
  const webAuth = createWebAuth();
  const ownerStamp = { dataOwnerId: 'fixture-owner', ownerGeneration: 3 };
  const token = 'fixture-bearer';
  const instanceId = 'fixture-host';
  const server = createHostServer({
    token, instanceId, events, webAuth,
    readSessionOwnerStamp: () => ownerStamp,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const branchEvent = events.publish({
    type: 'new_maker_worktree_branch_changed',
    snapshot: { baseRepo: '/repo', sourceBranch: 'release/v2', revision: 2 },
    ownerStamp,
  });
  const unstampedEvent = events.publish({
    type: 'new_maker_worktree_branch_changed',
    snapshot: { baseRepo: '/repo', sourceBranch: 'unstamped', revision: 3 },
  });
  const fence = events.publish({ type: 'plugin_push', channel: 'fixture:branch-fence' });
  const webHeaders = { cookie: 'cindy_host_web=' + webAuth.exchange(webAuth.pair()) };
  const nativeHeaders = {
    authorization: 'Bearer ' + token,
    'x-cindy-host-instance': instanceId,
    'x-cindy-host-owner': ownerStamp.dataOwnerId,
    'x-cindy-host-owner-generation': String(ownerStamp.ownerGeneration),
  };
  async function readEvents(headers) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/events?since=0', {
      headers, signal: AbortSignal.timeout(4000),
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (!buffer.includes('"channel":"fixture:branch-fence"')) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      return buffer.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    } finally {
      await reader.cancel();
    }
  }
  const hiddenBoth = [
    { type: 'host_event_hidden', seq: branchEvent.seq },
    { type: 'host_event_hidden', seq: unstampedEvent.seq },
    fence,
  ];
  assert.deepEqual(await readEvents(nativeHeaders), [
    branchEvent,
    { type: 'host_event_hidden', seq: unstampedEvent.seq },
    fence,
  ]);
  assert.deepEqual(await readEvents(webHeaders), hiddenBoth);
  assert.deepEqual(await readEvents({ authorization: 'Bearer ' + token }), hiddenBoth);
  assert.deepEqual(await readEvents({ ...nativeHeaders, cookie: webHeaders.cookie }), hiddenBoth);
  assert.deepEqual(await readEvents({ ...nativeHeaders, 'x-cindy-host-owner-generation': '2' }), hiddenBoth);
  assert.deepEqual(await readEvents({ ...nativeHeaders, 'x-cindy-host-owner': 'other-owner' }), hiddenBoth);
});

test("today's spend reaches only desktop connections of its own account, live and on replay", { timeout: 10_000 }, async t => {
  const events = createEventHub();
  const ownerA = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const ownerB = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
  let current = ownerA;
  const token = 'fixture-bearer';
  const instanceId = 'fixture-host';
  const server = createHostServer({
    token, instanceId, events, requiresNativeOwnerEvent, readSessionOwnerStamp: () => current,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const desktop = owner => ({
    'x-cindy-host-instance': instanceId,
    'x-cindy-host-owner': owner.dataOwnerId,
    'x-cindy-host-owner-generation': String(owner.ownerGeneration),
  });
  const spend = (ownerStamp, amount) => events.publish({
    type: 'plugin_push', channel: USAGE_TODAY_SPEND_CHANGED, payload: { money: { amount, currency: 'USD' } }, ownerStamp,
  });
  const fence = () => events.publish({ type: 'plugin_push', channel: 'fixture:public' });
  const hide = ({ seq }) => ({ type: 'host_event_hidden', seq });
  async function open(headers, query = '') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/events' + query, {
      headers: { authorization: 'Bearer ' + token, ...headers }, signal: AbortSignal.timeout(8_000),
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    t.after(() => reader.cancel().catch(() => {}));
    const decoder = new TextDecoder();
    let buffer = '';
    return async last => {
      const frames = [];
      while (frames.at(-1)?.seq !== last.seq) {
        const end = buffer.indexOf('\n\n');
        if (end < 0) {
          const chunk = await reader.read();
          assert.equal(chunk.done, false, 'the stream closed before the expected event');
          buffer += decoder.decode(chunk.value, { stream: true });
          continue;
        }
        const data = buffer.slice(0, end).split('\n').find(line => line.startsWith('data: '));
        buffer = buffer.slice(end + 2);
        if (data) frames.push(JSON.parse(data.slice(6)));
      }
      return frames;
    };
  }

  const connections = {
    matching: await open(desktop(ownerA)),
    web: await open({}),
    otherAccount: await open(desktop(ownerB)),
    otherGeneration: await open(desktop({ ...ownerA, ownerGeneration: 2 })),
  };
  const first = spend(ownerA, 1);
  const firstFence = fence();
  assert.deepEqual(await connections.matching(firstFence), [first, firstFence]);
  for (const name of ['web', 'otherAccount', 'otherGeneration']) {
    assert.deepEqual(await connections[name](firstFence), [hide(first), firstFence], name);
  }

  current = ownerB;
  const late = spend(ownerA, 2);
  const second = spend(ownerB, 3);
  const secondFence = fence();
  assert.deepEqual(await connections.otherAccount(secondFence), [hide(late), second, secondFence]);
  for (const name of ['matching', 'web', 'otherGeneration']) {
    assert.deepEqual(await connections[name](secondFence), [hide(late), hide(second), secondFence], name);
  }

  const replay = async headers => (await open(headers, '?since=0'))(secondFence);
  assert.deepEqual(await replay(desktop(ownerB)), [hide(first), firstFence, hide(late), second, secondFence]);
  const allHidden = [hide(first), firstFence, hide(late), hide(second), secondFence];
  assert.deepEqual(await replay(desktop(ownerA)), allHidden);
  assert.deepEqual(await replay({}), allHidden);
});

test('native Skill progress is fenced to the subscribed owner and generation at the Host exit', { timeout: 5000 }, async t => {
  const events = createEventHub();
  let authoritative = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  let ownerReads = 0;
  const token = 'fixture-bearer';
  const instanceId = 'fixture-host';
  const server = createHostServer({
    token, instanceId, events,
    readSessionOwnerStamp: () => { ownerReads++; return { ...authoritative }; },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const headers = {
    authorization: 'Bearer ' + token,
    'x-cindy-host-instance': instanceId,
    'x-cindy-host-owner': 'owner-a',
    'x-cindy-host-owner-generation': '1',
  };
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/events?protocol=2&nativeSkillProgress=1',
    { headers, signal: AbortSignal.timeout(4_000) });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  let buffer = '';
  const through = async (predicate) => {
    for (;;) {
      const boundary = buffer.indexOf('\n\n');
      if (boundary < 0) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false, 'SSE closed before the expected frame');
        buffer += decoder.decode(chunk.value, { stream: true });
        continue;
      }
      const lines = buffer.slice(0, boundary).split('\n');
      buffer = buffer.slice(boundary + 2);
      const data = lines.find(line => line.startsWith('data: '));
      if (!data) continue;
      const frame = JSON.parse(data.slice(6));
      frames.push(frame);
      if (predicate(frame)) return frame;
    }
  };
  t.after(() => reader.cancel());
  await through(frame => frame.type === 'host_stream' && frame.phase === 'ready');

  const progress = (owner, phase) => events.publishNativeProgress({
    document: 'window-a', ownerStamp: owner, progress: { phase, name: 'fixture-skill' },
  });
  const firstOwner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  progress(firstOwner, 'downloading');
  progress(firstOwner, 'registering');
  progress(firstOwner, 'done');
  await through(frame => frame.type === 'host_skill_progress' && frame.progress?.phase === 'done');
  const delivered = frames.filter(frame => frame.type === 'host_skill_progress');
  assert.deepEqual(delivered.map(frame => frame.progress.phase), ['downloading', 'registering', 'done']);
  assert.ok(ownerReads >= 3, 'the Host must read the authoritative account for every progress frame');

  const readsBeforeSwitch = ownerReads;
  authoritative = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
  progress(firstOwner, 'late-old-owner');
  progress(authoritative, 'new-owner-on-old-subscription');
  progress({ dataOwnerId: 'owner-a', ownerGeneration: 3 }, 'stale-generation');
  events.publish({ type: 'fixture_fence' });
  await through(frame => frame.type === 'fixture_fence');
  const leaked = frames.filter(frame => ['late-old-owner', 'new-owner-on-old-subscription', 'stale-generation']
    .includes(frame.progress?.phase));
  assert.deepEqual(leaked, []);
  assert.ok(ownerReads - readsBeforeSwitch >= 3, 'the Host must re-check every frame it drops');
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

for (const type of ['input_projection', 'message_created', 'error']) {
test('Desktop fences stamped ' + type + ' to its owner and subscription', { timeout: 5000 }, async t => {
  let owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  let stream;
  let seq = 0;
  const server = createServer((_request, response) => {
    stream = response;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.flushHeaders();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const send = event => stream.write('data: ' + JSON.stringify({ ...event, seq: ++seq }) + '\n\n');
  const project = (label, ownerStamp) => send({ type, label, projection: { label }, ownerStamp });
  const observed = [];
  const done = Promise.withResolvers();
  const stop = startHostEventBridge({
    baseUrl: 'http://127.0.0.1:' + server.address().port, token: 'fixture-only', instanceId: 'fixture-host',
    owner: () => owner,
    onError: done.reject,
    broadcast: event => {
      if (event.type === 'fixture_fence') done.resolve();
      if (event.type === 'error') deliver(event);
    },
    onConnectionState: state => {
      if (state.status === 'connected') project('current', owner);
    },
    onInputProjection: deliver,
    onMessageCreated: deliver,
  });
  function deliver(projection) {
      observed.push(projection.label);
      if (projection.label !== 'current') return;
      const previous = owner;
      owner = { ...owner, ownerGeneration: 2 };
      project('stale-owner-generation', previous);
      project('current-owner-on-stale-subscription', owner);
      send({ type: 'fixture_fence' });
  }
  t.after(stop);
  await done.promise;
  assert.deepEqual(observed, ['current']);
});
}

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

test('the Host fences workbench, inbox, project import, and saved team pushes to the matching native owner', { timeout: 5000 }, async t => {
  const events = createEventHub();
  const ownerStamp = { dataOwnerId: 'fixture-owner', ownerGeneration: 3 };
  const token = 'fixture-bearer';
  const instanceId = 'fixture-host';
  const server = createHostServer({
    token, instanceId, events, requiresNativeOwnerEvent,
    readSessionOwnerStamp: () => ownerStamp,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const privateEvents = [
    { type: 'plugin_push', channel: 'maker:bot-workbench:changed', payload: { botId: 'bot-fixture' } },
    { type: 'plugin_push', channel: 'maker:peer-inbox:changed', payload: null },
    { type: 'plugin_push', channel: 'maker:provider-use:changed', payload: {} },
    { type: 'plugin_push', channel: 'sidebar-settings:project-imports-changed', payload: { jobs: [] } },
    { type: 'plugin_push', channel: 'maker:orca-saved-teams:changed', payload: 2 },
  ];
  const published = privateEvents.map(event => events.publish({ ...event, ownerStamp }));
  const fence = events.publish({ type: 'plugin_push', channel: 'fixture:public' });
  const nativeHeaders = {
    'x-cindy-host-instance': instanceId,
    'x-cindy-host-owner': ownerStamp.dataOwnerId,
    'x-cindy-host-owner-generation': String(ownerStamp.ownerGeneration),
  };
  async function readEvents(headers) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/events?since=0', {
      headers: { authorization: 'Bearer ' + token, ...headers }, signal: AbortSignal.timeout(4000),
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (!buffer.includes('"channel":"fixture:public"')) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      return buffer.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    } finally {
      await reader.cancel();
    }
  }
  assert.deepEqual(await readEvents(nativeHeaders), [...published, fence]);
  const hidden = [...published.map(({ seq }) => ({ type: 'host_event_hidden', seq })), fence];
  assert.deepEqual(await readEvents({}), hidden);
  assert.deepEqual(await readEvents({ ...nativeHeaders, 'x-cindy-host-owner': 'other-owner' }), hidden);
  assert.deepEqual(await readEvents({ ...nativeHeaders, 'x-cindy-host-owner-generation': '2' }), hidden);
});
