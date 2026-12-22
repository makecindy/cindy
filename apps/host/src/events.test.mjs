import assert from 'node:assert/strict';
import test from 'node:test';

import { createEventHub } from './events.mjs';
import { createHostServer } from './server.mjs';

const TOKEN = 'test-token-value';

test('createEventHub assigns monotonic sequence IDs and supports getEventsSince', () => {
  const hub = createEventHub();
  assert.equal(hub.currentSeq(), 0);

  const e1 = hub.publish({ type: 'session_changed', sessionId: 's1', status: 'active' });
  const e2 = hub.publish({ type: 'message_created', sessionId: 's1', messageId: 'm1' });
  const e3 = hub.publish({ type: 'settings_changed', domain: 'appearance', value: { theme: 'dark' } });

  assert.equal(e1.seq, 1);
  assert.equal(e2.seq, 2);
  assert.equal(e3.seq, 3);
  assert.equal(hub.currentSeq(), 3);

  const since1 = hub.getEventsSince(1);
  assert.equal(since1.length, 2);
  assert.equal(since1[0].seq, 2);
  assert.equal(since1[1].seq, 3);

  const sinceAll = hub.getEventsSince(0);
  assert.equal(sinceAll.length, 3);

  const sinceFuture = hub.getEventsSince(10);
  assert.equal(sinceFuture.length, 0);
});

test('versioned replay distinguishes complete history, restart, overflow and bad cursors', () => {
  const hub = createEventHub();
  const initial = hub.replay({});
  assert.equal(initial.reason, 'initial');
  for (let n = 0; n < 1002; n++) hub.publish({ type: 'test' });
  const runtime = initial.runtime;
  assert.equal(hub.replay({ runtime, since: '1' }).reason, 'history-lost');
  assert.equal(hub.replay({ runtime, since: '2' }).events.length, 1000);
  assert.equal(hub.replay({ runtime, since: '1001' }).events[0].seq, 1002);
  for (const since of ['-1', '1.5', 'no', '1003', '9007199254740993']) {
    assert.equal(hub.replay({ runtime, since }).reason, 'invalid-cursor');
  }
  const restarted = createEventHub();
  for (let n = 0; n < 1003; n++) restarted.publish({ type: 'test' });
  assert.equal(restarted.replay({ runtime, since: '1002' }).reason, 'restarted');
  hub.clear();
  assert.equal(hub.replay({ runtime, since: '1001' }).reason, 'history-lost');
  assert.deepEqual(hub.replay({ runtime, since: '1002' }).events, []);
});

test('versioned HTTP replay brackets events and keeps legacy subscribers unchanged', { timeout: 5000 }, async t => {
  const hub = createEventHub();
  hub.publish({ type: 'message_created', sessionId: 's1' });
  const { runtime } = hub.replay({});
  const server = createHostServer({ token: TOKEN, events: hub });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  for (const [query, expected] of [
    ['?protocol=2', ['start', 'ready']],
    [`?protocol=2&since=0&runtime=${runtime}`, ['start', 'message_created', 'ready']],
    ['?protocol=2&since=1&runtime=old-process', ['start', 'ready']],
    ['?since=0', ['message_created']],
  ]) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/events${query}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const reader = response.body.getReader();
    let data = '';
    let frames = [];
    while (frames.length < expected.length) {
      const { value, done } = await reader.read();
      if (done) break;
      data += new TextDecoder().decode(value);
      frames = data.split('\n\n').filter(f => f.startsWith('data:') || f.includes('\ndata:'))
        .map(f => JSON.parse(f.split('\n').find(line => line.startsWith('data:')).slice(5)));
    }
    assert.deepEqual(frames.map(f => f.phase ?? f.type), expected);
    assert.equal(response.headers.get('x-cindy-event-protocol'), query.includes('protocol=2') ? '2' : null);
    await reader.cancel();
  }
});

test('/events SSE endpoint streams events with seq and replays on reconnect', { timeout: 5000 }, async (t) => {
  const hub = createEventHub();
  const server = createHostServer({
    token: TOKEN,
    events: hub,
    probe: () => ({ status: 'ok' }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();

  hub.publish({ type: 'session_changed', sessionId: 's1', patch: { title: 'First Task' }, status: 'active' });
  hub.publish({ type: 'message_created', sessionId: 's1', messageId: 'm1' });

  const response = await fetch(`http://127.0.0.1:${port}/events?since=1`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (!buffer.includes('message_created')) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
  }

  assert.match(buffer, /id: 2/);
  assert.match(buffer, /message_created/);

  hub.publish({ type: 'settings_changed', domain: 'layout', value: { sidebar: true } });

  while (!buffer.includes('settings_changed')) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
  }

  assert.match(buffer, /id: 3/);
  assert.match(buffer, /settings_changed/);

  await reader.cancel();
});

test('native terminal SSE only replays and streams the requested owner', { timeout: 5000 }, async t => {
  const events = createEventHub();
  const instanceId = 'fixture-host-terminal-events';
  const server = createHostServer({
    token: TOKEN, instanceId, events, probe: () => ({}),
    requiresNativeOwnerEvent: event => event.type === 'terminal_data',
    readSessionOwnerStamp: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 3 }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    'x-cindy-host-instance': instanceId,
    'x-cindy-host-owner': 'owner-a',
    'x-cindy-host-owner-generation': '3',
  };
  const failure = events.publish({ type: 'message_created', sessionAction: true, ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 3 }, sessionId: 'shared-task', messageId: 'private-failure' });
  const old = events.publish({ type: 'terminal_data', id: 'tab', chunk: 'old', ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 3 } });
  const current = events.publish({ type: 'terminal_data', id: 'tab', chunk: 'current', ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 3 } });
  const response = await fetch(`${base}/events?since=0`, { headers });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder(); let text = '';
  while (!text.includes('current')) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    text += decoder.decode(value, { stream: true });
  }
  assert.ok(!text.includes('private-failure') && text.includes(`id: ${failure.seq}\ndata: {"type":"host_event_hidden","seq":${failure.seq}}`));
  assert.equal(text.includes('"chunk":"old"'), false);
  assert.equal(text.includes('"chunk":"current"'), true);
  assert.ok(text.includes(`id: ${old.seq}\ndata: {"type":"host_event_hidden","seq":${old.seq}}`));
  assert.equal(text.includes(`id: ${current.seq}`), true);
  events.publish({ type: 'terminal_data', id: 'tab', chunk: 'live-old', ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 3 } });
  const liveCurrent = events.publish({ type: 'terminal_data', id: 'tab', chunk: 'live-current', ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 3 } });
  while (!text.includes('live-current')) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    text += decoder.decode(value, { stream: true });
  }
  assert.equal(text.includes('"chunk":"live-old"'), false);
  assert.equal(text.includes('"chunk":"live-current"'), true);
  assert.equal(text.includes(`id: ${liveCurrent.seq}`), true);
  await reader.cancel();
});

test('a native stream on a stale owner generation still gets broadcasts and is ended only by an owner-private event', { timeout: 5000 }, async t => {
  const events = createEventHub();
  const instanceId = 'fixture-host-stale-generation';
  const server = createHostServer({
    token: TOKEN, instanceId, events, probe: () => ({}),
    requiresNativeOwnerEvent: event => event.type === 'terminal_data',
    readSessionOwnerStamp: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 3 }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const open = async generation => {
    const response = await fetch(`${base}/events?protocol=2`, { headers: {
      authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': instanceId,
      'x-cindy-host-owner': 'owner-a', 'x-cindy-host-owner-generation': String(generation),
    } });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const stream = { text: '', ended: false, reader, async until(predicate) {
      while (!predicate(stream.text)) {
        const { value, done } = await reader.read();
        if (done) { stream.ended = true; return; }
        stream.text += decoder.decode(value, { stream: true });
      }
    } };
    return stream;
  };
  const current = await open(3);
  const stale = await open(4);
  await Promise.all([current, stale].map(stream => stream.until(text => text.includes('"phase":"ready"'))));
  events.publish({ type: 'message_created', sessionId: 's1', messageId: 'm1', message: { id: 'm1', role: 'assistant' } });
  await Promise.all([current, stale].map(stream => stream.until(text => text.includes('"message_created"'))));
  assert.deepEqual([current.ended, stale.ended], [false, false]);
  assert.equal(stale.text.includes('"messageId":"m1"'), true);
  events.publish({ type: 'terminal_data', id: 'tab', chunk: 'private-current', ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 3 } });
  await stale.until(() => false);
  await current.until(text => text.includes('private-current'));
  assert.equal(stale.ended, true);
  assert.equal(stale.text.includes('private-current'), false);
  assert.equal(current.ended, false);
  await current.reader.cancel();
});
