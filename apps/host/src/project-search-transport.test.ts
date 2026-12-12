import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { SearchEvent } from '@cindy/file-browser-core';
import { HOST_PROJECT_SEARCH } from '@cindy/maker-shared/host-channel-contract';
import { createHostClient, startHostEventBridge } from '../../desktop/src/main/host-delegation.ts';
import { registerHostProjectSearch } from '../../desktop/src/main/file-browser/search/hostProjectSearch.ts';
import { createEventHub } from './events.mjs';
import { createHostServer } from './server.mjs';

type SearchRegistration = Parameters<typeof registerHostProjectSearch>[0];
type SearchInvokeEvent = Parameters<SearchRegistration['assertTrusted']>[0];
type SearchWindow = Parameters<SearchRegistration['trusted']>[0];

const stamp = { dataOwnerId: 'user', ownerGeneration: 1 };
class WindowSender extends EventEmitter {
  trusted = true;
  readonly events: SearchEvent[] = [];
  send(channel: string, event: SearchEvent) {
    assert.equal(channel, 'maker:search:event');
    this.events.push(event);
    this.emit('delivered');
  }
}
function handlers() {
  const listeners = new Map<string, (event: SearchInvokeEvent, args: unknown) => Promise<unknown>>();
  const ipc = { handle: listeners.set.bind(listeners), removeHandler: listeners.delete.bind(listeners) } as unknown as SearchRegistration['ipc'];
  const invoke = (sender: WindowSender, action: keyof typeof HOST_PROJECT_SEARCH, args: unknown) => {
    const cb = listeners.get(HOST_PROJECT_SEARCH[action].desktopChannel);
    assert.ok(cb);
    return cb({ sender } as unknown as SearchInvokeEvent, args);
  };
  return { ipc, invoke };
}
function trusted(window: SearchWindow) { return (window as unknown as WindowSender).trusted; }
function assertTrusted(event: SearchInvokeEvent) { assert.ok(trusted(event.sender), 'untrusted sender'); }
const end = (searchId: string): SearchEvent => ({ type: 'end', searchId, totalFiles: 0, totalMatches: 0, truncated: false });
test('Desktop binds start, result and cancellation to the initiating document and account', async () => {
  const h = handlers();
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const client = { request: async (url: string, raw?: unknown) => {
    requests.push({ url, body: raw as Record<string, unknown> }); return { ok: true };
  } };
  let owner = { ...stamp };
  const api = registerHostProjectSearch({ ipc: h.ipc, assertTrusted, trusted, owner: () => owner, reconnect() {} });
  const s = { id: 'stream', owner: stamp, signal: new AbortController().signal, client };
  api.update(s);
  const a = new WindowSender(), b = new WindowSender();
  const start = () => h.invoke(a, 'start', { clientSearchId: 'ui' });
  await start();
  let id = String(requests.at(-1)!.body.searchId);
  await h.invoke(b, 'cancel', { searchId: 'ui' });
  assert.equal(requests.length, 1);
  api.forward('wrong-stream', { searchId: id, events: [end(id)] });
  owner = { ...stamp, dataOwnerId: 'other' };
  api.forward(s.id, { searchId: id, events: [end(id)] });
  owner = { ...stamp, ownerGeneration: 2 };
  api.forward(s.id, { searchId: id, events: [end(id)] });
  assert.deepEqual(a.events, []);
  owner = { ...stamp };
  api.forward(s.id, { searchId: id, events: [end('wrong-id')] });
  assert.deepEqual(a.events, []);
  api.forward(s.id, { searchId: id, events: [end(id)] });
  assert.deepEqual(a.events, [end('ui')]);
  assert.deepEqual(b.events, []);
  b.trusted = false;
  await assert.rejects(h.invoke(b, 'start', {}), /untrusted sender/);
  await assert.rejects(h.invoke(b, 'cancel', {}), /untrusted sender/);
  assert.equal(requests.length, 1);
  for (const signal of ['destroyed', 'render-process-gone', 'did-start-navigation']) {
    const sender = new WindowSender();
    await h.invoke(sender, 'start', { clientSearchId: 'ui' });
    const started = requests.at(-1)!;
    id = String(started.body.searchId);
    sender.emit(signal, {}, 'app://fixture', false, true);
    const stopped = requests.at(-1)!;
    assert.equal(stopped.url, HOST_PROJECT_SEARCH.cancel.path);
    assert.equal(stopped.body.windowId, started.body.windowId);
    assert.ok(Number(stopped.body.generation) > Number(started.body.generation));
    api.forward(s.id, { searchId: id, events: [end(id)] });
    assert.deepEqual(sender.events, []);
  }
  const count = requests.length;
  assert.deepEqual(await h.invoke(a, 'start', { remoteHostId: 'ssh' }), {
    ok: false, code: 'UNSUPPORTED_CAPABILITY', message: 'SSH project search is unavailable',
  });
  assert.equal(requests.length, count);
});
test('native HTTP and SSE deliver search results only to the initiating Desktop stream', { timeout: 10000 }, async t => {
  const sessions = new Map<string, (batch: { searchId: string; events: SearchEvent[] }) => boolean>();
  const token = 'fixture-token', instanceId = 'fixture-instance';
  const events = createEventHub();
  const server = createHostServer({ events, token, instanceId, probe: () => ({}), readSessionOwnerStamp: () => stamp,
    connectProjectSearch(id: string, owner: typeof stamp, send: (batch: { searchId: string; events: SearchEvent[] }) => boolean) {
      assert.deepEqual(owner, stamp);
      sessions.set(id, send);
      return () => sessions.delete(id);
    },
    projectSearch: { invoke(action: string, body: { streamId: string; searchId: string }) {
      assert.equal(action, 'start');
      assert.equal(sessions.get(body.streamId)?.({ searchId: body.searchId, events: [end(body.searchId)] }), true);
      return { ok: true, searchId: body.searchId };
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const config = { baseUrl, token, instanceId };
  const otherEvents: unknown[] = [];
  const open = async (receive: (id: string, batch: { searchId: string; events: SearchEvent[] }) => void,
    update?: ReturnType<typeof registerHostProjectSearch>['update']) => {
    let ready!: () => void;
    const connected = new Promise<void>(resolve => { ready = resolve; });
    const stop = startHostEventBridge({ ...config, instanceId: update ? undefined : instanceId, owner: () => stamp, broadcast() {},
      onProjectSearch: receive, onGitWatchStream: stream => { update?.(stream); if (stream) ready(); },
    });
    t.after(stop);
    await connected;
  };
  const h = handlers();
  const bridge = registerHostProjectSearch({ ipc: h.ipc, assertTrusted, trusted, owner: () => stamp, reconnect() {} });
  await open((_id, batch) => otherEvents.push(batch));
  await open(bridge.forward, bridge.update);
  assert.equal(sessions.size, 2);
  const browser = await fetch(baseUrl + HOST_PROJECT_SEARCH.start.path, { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(browser.status, 403);
  const a = new WindowSender();
  const delivered = new Promise<void>(resolve => a.once('delivered', resolve));
  assert.deepEqual(await h.invoke(a, 'start', { clientSearchId: 'ui-id' }), { ok: true, searchId: 'ui-id' });
  await delivered;
  assert.deepEqual(a.events, [end('ui-id')]);
  assert.deepEqual(otherEvents, []);
});

test('search start and cancel use the newly confirmed Host instance after reconnect', { timeout: 10000 }, async t => {
  let instanceId = 'first-instance';
  const requests: { path: string; instanceId: string | undefined }[] = [];
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === '/control/attachment') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ protocol: 1, instanceId }));
    } else if (req.url?.startsWith('/events?')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
    } else {
      requests.push({ path: req.url!, instanceId: req.headers['x-cindy-host-instance'] as string | undefined });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const h = handlers();
  const api = registerHostProjectSearch({ ipc: h.ipc, owner: () => stamp, trusted, assertTrusted, reconnect() {} });
  const connected = new EventEmitter();
  const nextConnection = () => new Promise<void>(resolve => connected.once('connected', resolve));
  let ready = nextConnection();
  const stop = startHostEventBridge({ baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, token: 'fixture',
    owner: () => stamp, broadcast() {}, onProjectSearch: api.forward,
    onGitWatchStream: stream => { api.update(stream); if (stream) connected.emit('connected'); },
  });
  t.after(stop);
  const sender = new WindowSender();
  for (const expected of ['first-instance', 'second-instance']) {
    await ready;
    assert.deepEqual(await h.invoke(sender, 'start', { clientSearchId: 'ui' }), { ok: true, searchId: 'ui' });
    await h.invoke(sender, 'cancel', { searchId: 'ui' });
    assert.deepEqual(requests.splice(0), [
      { path: HOST_PROJECT_SEARCH.start.path, instanceId: expected },
      { path: HOST_PROJECT_SEARCH.cancel.path, instanceId: expected },
    ]);
    if (expected === 'first-instance') {
      instanceId = 'second-instance';
      ready = nextConnection();
      stop.reconnect();
    }
  }
});

test('an unsupported search endpoint returns a capability error without cancel or shared reconnect', async t => {
  const paths: string[] = [];
  let status = 404;
  let responseBody = '';
  const server = createServer((req, res) => {
    paths.push(req.url!);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(responseBody);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const h = handlers();
  let reconnects = 0;
  const client = createHostClient({ baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, token: 'fixture' });
  const api = registerHostProjectSearch({ ipc: h.ipc, owner: () => stamp, trusted, assertTrusted, reconnect() { reconnects++; } });
  api.update({ id: 'stream', owner: stamp, signal: new AbortController().signal, client });
  const sender = new WindowSender();
  for (const reply of [{ status: 404, body: '' }, { status: 404, body: '{"error":"not_found"}' },
    { status: 501, body: '' }, { status: 400, body: '{"error":"UNSUPPORTED_CAPABILITY"}' }]) {
    status = reply.status;
    responseBody = reply.body;
    paths.length = 0;
    const result = await h.invoke(sender, 'start', { clientSearchId: 'ui' }).catch(error => error);
    await h.invoke(sender, 'cancel', { searchId: 'ui' });
    assert.deepEqual(paths, [HOST_PROJECT_SEARCH.start.path]);
    assert.equal(reconnects, 0);
    assert.ok(result && typeof result === 'object' && 'ok' in result && 'code' in result);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'UNSUPPORTED_CAPABILITY');
  }
});
