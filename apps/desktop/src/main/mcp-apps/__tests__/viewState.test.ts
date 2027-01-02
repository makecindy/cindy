import { createViewStateStorage, reconcileDeletedTaskViewState } from '../viewStateStore.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { afterEach, expect, it, vi } from 'vitest';
import { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge';
import type { AppConnection } from '../connection.js';
import { McpAppsHost, appServerRevision } from '../host.js';
import { viewStateSnapshot, viewStateError, type ViewStateSnapshot } from '../viewState.js';

const hosts: McpAppsHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.reset()));
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function deferred() {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function fixture(resourceSessionId?: string | null, caller = 'device:test') {
  const sessionId = resourceSessionId === undefined ? 'task' : resourceSessionId;
  vi.useFakeTimers();
  vi.spyOn(AppBridge.prototype, 'teardownResource').mockResolvedValue({});
  let owner = {};
  const config = { id: 'fixture', url: 'https://example.invalid', transport: 'http' as const };
  const tool = { name: 'form', inputSchema: { type: 'object' as const }, _meta: { ui: { resourceUri: 'ui://form' } } };
  const record = { version: 1 as const, serverId: config.id, serverRevision: appServerRevision(config),
    resourceUri: 'ui://form', tool, arguments: {}, result: { content: [] } };
  const connection = { getClient: async () => ({ getServerCapabilities: () => ({}) }), tools: async () => [tool],
    config,
    resource: async () => ({ result: { contents: [{ uri: 'ui://form', mimeType: 'text/html;profile=mcp-app', text: '' }] } }),
    listen: () => () => {}, close: async () => {},
  } as unknown as AppConnection;
  let state: unknown = { version: 1, draft: 'private-draft' };
  const read = vi.fn(async () => state);
  const save = vi.fn(async (value: ViewStateSnapshot) => { state = value.json === null ? null : JSON.parse(value.json); });
  const viewState = vi.fn(() => ({ read, save }));
  const disposeDocument = vi.fn();
  const host = new McpAppsHost({
    localPluginEnvironment: () => undefined,
    owner: () => owner, config: () => config, connection: () => connection,
    readCard: async () => record, writeCard: async () => {}, authorizeTool: vi.fn(), sendMessage: vi.fn(),
    disposeDocument,
    viewState,
  });
  hosts.push(host);
  const context = { 'cindy/view-state': { forged: true }, viewState: 'forged' };
  const open = () => resourceSessionId === undefined
    ? host.open(caller, 'task', 'card', context)
    : host.openResource(caller, sessionId, { id: 'resource', title: 'Resource', serverId: config.id,
      serverRevision: record.serverRevision, resourceUri: record.resourceUri, assertCurrent() {} }, context);
  const doc = await open();
  const dispatch = (viewId: string, id: number, method: string, params?: unknown) => host.dispatch(caller, sessionId, viewId,
    { jsonrpc: '2.0', id, method, params });
  const reply = async (viewId: string, id: number) => {
    await vi.advanceTimersByTimeAsync(0);
    const events = await host.poll(caller, sessionId, viewId, 0);
    return events.map(e => e.message).find(m => m && 'id' in m && m.id === id) as
      { result?: Record<string, any>; error?: { code: number; data?: { code: string } } };
  };
  const initialize = async (viewId = doc.viewId, id = 1) => {
    await dispatch(viewId, id, 'ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'fixture', version: '1' }, appCapabilities: {} });
    const result = await reply(viewId, id);
    await host.dispatch(caller, sessionId, viewId, { jsonrpc: '2.0', method: 'ui/notifications/initialized' });
    await vi.advanceTimersByTimeAsync(0);
    return result;
  };
  const set = (id: number, value: unknown, viewId = doc.viewId) => dispatch(viewId, id, 'cindy/view-state/set', { state: value });
  return { host, doc, open, initialize, dispatch, reply, set, read, save, viewState, config, disposeDocument,
    changeOwner() { owner = {}; }, connection, getState: () => state };
}
it.each([null, 'task'])('does not offer card state to an independent resource (session %s)', async sessionId => {
  const f = await fixture(sessionId);
  const init = await f.initialize();
  expect(init.result?.protocolVersion).toBe('2026-01-26');
  expect(init.result?.hostCapabilities.experimental?.['cindy/view-state']).toBeUndefined();
  expect(init.result?.hostContext['cindy/view-state']).toBeUndefined();
  expect(init.result?.hostContext.viewState).toBeUndefined();
  await f.set(2, { draft: 'not a card' });
  expect((await f.reply(f.doc.viewId, 2)).error?.code).toBe(-32601);
  expect(f.viewState).not.toHaveBeenCalled();
  expect(f.read).not.toHaveBeenCalled();
  expect(f.save).not.toHaveBeenCalled();
});
it('restores only at initialize, persists only after set, and clears with null', async () => {
  const f = await fixture();
  const init = await f.initialize();
  expect(init.result?.hostCapabilities.experimental['cindy/view-state']).toMatchObject({ maxBytes: 65536 });
  expect(init.result?.hostContext['cindy/view-state']).toEqual({ version: 1, draft: 'private-draft' });
  expect(init.result?.hostContext.viewState).toBeUndefined();
  expect(f.read).toHaveBeenCalledTimes(1);
  expect(f.save).not.toHaveBeenCalled();
  await f.set(2, { version: 1, page: 3 });
  expect((await f.reply(f.doc.viewId, 2)).result).toEqual({});
  f.host.context('device:test', 'task', f.doc.viewId, { theme: 'dark', 'cindy/view-state': { forged: true } });
  const notifications = (await f.host.poll('device:test', 'task', f.doc.viewId, 0)).filter(e => e.message && 'method' in e.message);
  expect(JSON.stringify(notifications)).not.toContain('private-draft');
  expect(JSON.stringify(notifications)).not.toContain('cindy/view-state');
  await f.host.teardown('device:test', 'task', f.doc.viewId);
  const next = await f.open();
  expect((await f.initialize(next.viewId, 3)).result?.hostContext['cindy/view-state']).toEqual({ version: 1, page: 3 });
  await f.dispatch(next.viewId, 4, 'cindy/view-state/set', { state: null });
  expect((await f.reply(next.viewId, 4)).result).toEqual({});
  const again = await f.open();
  expect((await f.initialize(again.viewId, 5)).result?.hostContext['cindy/view-state']).toBeNull();
});
it.each(['failure', 'timeout'])('omits capability and forged data on read %s', async mode => {
  const f = await fixture();
  if (mode === 'failure') f.read.mockRejectedValue(new Error('storage failed'));
  else f.read.mockImplementation(() => new Promise(() => {}));
  const pending = f.initialize();
  if (mode === 'timeout') await vi.advanceTimersByTimeAsync(2000);
  const init = await pending;
  expect(init.result?.hostCapabilities.experimental?.['cindy/view-state']).toBeUndefined();
  expect(init.result?.hostContext['cindy/view-state']).toBeUndefined();
  expect(init.result?.hostContext.viewState).toBeUndefined();
  await f.set(2, { draft: 'do not overwrite' });
  expect((await f.reply(f.doc.viewId, 2)).error?.code).toBe(-32603);
  expect(f.save).not.toHaveBeenCalled();
});
it('merges B/C only behind A and reports the same failed commit to both callers', async () => {
  const f = await fixture(); await f.initialize();
  const a = deferred(), c = deferred();
  f.save.mockImplementationOnce(() => a.promise).mockImplementationOnce(() => c.promise);
  await f.set(2, { page: 1 }); await f.set(3, { page: 2 }); await f.set(4, { page: 3 });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.save).toHaveBeenCalledTimes(1);
  expect(await f.reply(f.doc.viewId, 2)).toBeUndefined();
  a.resolve(); await vi.advanceTimersByTimeAsync(0);
  expect((await f.reply(f.doc.viewId, 2)).result).toEqual({});
  expect(await f.reply(f.doc.viewId, 3)).toBeUndefined();
  expect(f.save.mock.calls[1][0].json).toBe('{"page":3}');
  c.reject(viewStateError('CINDY_VIEW_STATE_STORAGE_UNAVAILABLE'));
  expect((await f.reply(f.doc.viewId, 3)).error?.code).toBe(-32603);
  expect((await f.reply(f.doc.viewId, 4)).error?.code).toBe(-32603);
});
it('restores the successful pending batch after the old in-flight batch fails', async () => {
  const f = await fixture(); await f.initialize();
  const a = deferred(), b = deferred();
  const persist = f.save.getMockImplementation()!;
  f.save.mockImplementationOnce(() => a.promise).mockImplementationOnce(async value => {
    await b.promise; await persist(value);
  });
  await f.set(2, { page: 2 }); await f.set(3, { version: 1, page: 3 });
  await vi.advanceTimersByTimeAsync(0);
  await f.host.teardown('device:test', 'task', f.doc.viewId);
  const next = await f.open();
  const initializing = f.initialize(next.viewId, 4);
  await vi.advanceTimersByTimeAsync(0);
  a.reject(viewStateError('CINDY_VIEW_STATE_STORAGE_UNAVAILABLE'));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.read).toHaveBeenCalledTimes(1);
  expect(f.save).toHaveBeenCalledTimes(2);
  b.resolve();
  const init = await initializing;
  expect(f.read).toHaveBeenCalledTimes(2);
  expect(init.result?.hostContext['cindy/view-state']).toEqual({ version: 1, page: 3 });
  expect(init.result?.hostCapabilities.experimental['cindy/view-state']).toMatchObject({ maxBytes: 65536 });
});
it('bounds unacknowledged requests and does not replace the latest valid pending value on rejection', async () => {
  const f = await fixture(); await f.initialize(); const gate = deferred();
  f.save.mockImplementationOnce(() => gate.promise);
  for (let i = 0; i < 33; i++) await f.set(i + 2, { page: i });
  expect((await f.reply(f.doc.viewId, 34)).error?.data?.code).toBe('CINDY_VIEW_STATE_BUSY');
  gate.resolve(); await vi.advanceTimersByTimeAsync(0);
  expect(f.save).toHaveBeenCalledTimes(2);
  expect(f.save.mock.calls[1][0].json).toBe('{"page":31}');
  for (let id = 2; id < 34; id++) expect((await f.reply(f.doc.viewId, id)).result).toEqual({});
});
it('rejects invalid JSON and local references without persisting, including UTF-8 overflow', async () => {
  const f = await fixture(); await f.initialize();
  let id = 2;
  for (const value of [[], 1, { draft: '汉'.repeat(22000) }, { type: 'resource_link', uri: 'LiBrArY:test' }]) {
    await f.set(id, value);
    expect((await f.reply(f.doc.viewId, id++)).error?.code).toBe(-32602);
  }
  expect(f.save).not.toHaveBeenCalled();
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  for (const value of [undefined, { x: undefined }, { x: NaN }, { x: 1n }, cyclic, { x: new Date() },
    { x: Array.from({ length: 8200 }, () => 1) }]) expect(() => viewStateSnapshot(value)).toThrow();
  let deep: object = {}; for (let i = 0; i < 16; i++) deep = { deep };
  expect(() => viewStateSnapshot(deep)).toThrow();
});
it('a replacement waits only for already accepted writes without issuing a flush', async () => {
  const f = await fixture(); await f.initialize(); const gate = deferred();
  f.save.mockImplementationOnce(() => gate.promise);
  await f.set(2, { page: 2 }); await vi.advanceTimersByTimeAsync(0);
  await f.host.teardown('device:test', 'task', f.doc.viewId);
  const next = await f.open(); const initializing = f.initialize(next.viewId, 3);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.read).toHaveBeenCalledTimes(1);
  gate.resolve(); await initializing;
  expect(f.read).toHaveBeenCalledTimes(2);
  expect(f.save).toHaveBeenCalledTimes(1);
});

it('isolates captured account clients and runs deleted-task cleanup once per client lifecycle', async () => {
  const binding = { sessionId: 'same-task', clientId: 'same-card', serverId: 'fixture', serverRevision: 'revision',
    resourceUri: 'ui://form', toolName: 'form', pluginInstance: null };
  const content = JSON.stringify({ mcpApp: { version: 1, serverId: 'fixture', serverRevision: 'revision', resourceUri: 'ui://form',
    tool: { name: 'form', inputSchema: { type: 'object' } }, arguments: {} } });
  const clients = ['first-owner', 'second-owner'].map(draft => ({
    queryOne: vi.fn(async () => ({ id: 'same-message', content, meta: JSON.stringify({ mcpApp: true }), remoteHostId: null,
      stateJson: JSON.stringify({ draft }), serverId: 'fixture', serverRevision: 'revision', pluginInstance: null })),
    tx: vi.fn(async () => {}), exec: vi.fn(async () => ({ changes: 0, lastInsertRowid: 0 })),
  }));
  let owner = 0;
  const stores = clients.map((client, index) => createViewStateStorage(client as unknown as DbClient, binding, () => {
    if (owner !== index) throw Object.assign(new Error('MCP_APP_CARD_UNAVAILABLE'), { code: 'MCP_APP_CARD_UNAVAILABLE' });
  }));
  expect(await stores[0].read()).toEqual({ draft: 'first-owner' });
  owner = 1;
  expect(await stores[1].read()).toEqual({ draft: 'second-owner' });
  await expect(stores[0].save(viewStateSnapshot({ draft: 'late' }))).rejects.toThrow('MCP_APP_CARD_UNAVAILABLE');
  expect(clients[0].tx).not.toHaveBeenCalled(); expect(clients[1].tx).not.toHaveBeenCalled();
  await reconcileDeletedTaskViewState(clients[0] as unknown as DbClient, () => owner === 0);
  expect(clients[0].exec).not.toHaveBeenCalled();
  await reconcileDeletedTaskViewState(clients[1] as unknown as DbClient, () => owner === 1);
  await reconcileDeletedTaskViewState(clients[1] as unknown as DbClient, () => owner === 1);
  expect(clients[1].exec).toHaveBeenCalledTimes(1);
});

it('retained input survives five-second expiry close and reopen via Host state restoration', async () => {
  const f = await fixture(undefined, 'renderer:1'); await f.initialize();
  const teardown = vi.mocked(AppBridge.prototype.teardownResource);
  const order: string[] = [];
  const persist = f.save.getMockImplementation()!;
  f.save.mockImplementation(async snapshot => { order.push('save'); await persist(snapshot); });
  teardown.mockImplementation(async () => { order.push('teardown'); return {}; });
  await f.host.setSuspended('renderer:1', 'task', f.doc.viewId, true);
  await f.set(2, { version: 1, draft: 'first' });
  await f.dispatch(f.doc.viewId, 3, 'tools/list', {});
  await f.set(4, { version: 1, draft: 'latest' });
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.save).not.toHaveBeenCalled();
  const tools = vi.spyOn(f.connection, 'tools');
  const before = Date.now();
  await f.host.teardown('renderer:1', 'task', f.doc.viewId);
  expect(Date.now() - before).toBeLessThanOrEqual(1000);
  expect(order).toEqual(['save', 'teardown']);
  expect(f.save).toHaveBeenCalledOnce();
  expect(tools).not.toHaveBeenCalled();
  const next = await f.open();
  expect((await f.initialize(next.viewId, 5)).result?.hostContext['cindy/view-state']).toEqual({ version: 1, draft: 'latest' });
});

it.each(['failure', 'timeout'])('retained final save %s does not extend the one-second close deadline', async reason => {
  const f = await fixture(undefined, 'renderer:1'); await f.initialize();
  const gate = deferred();
  f.save.mockImplementation(() => reason === 'failure' ? Promise.reject(new Error('write failed')) : gate.promise);
  await f.host.setSuspended('renderer:1', 'task', f.doc.viewId, true);
  await f.set(2, { draft: 'last' });
  let closed = false;
  const closing = f.host.teardown('renderer:1', 'task', f.doc.viewId).then(() => { closed = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.save).toHaveBeenCalledOnce();
  if (reason === 'timeout') {
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
  }
  await closing;
  expect(closed).toBe(true);
  await expect(f.host.poll('renderer:1', 'task', f.doc.viewId, 0)).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  gate.resolve();
});

it('disabled plugin drops retained state and tools without saving', async () => {
  const reason = 'disabled';
  await retainedInvalidation(reason);
});

it.each(['account', 'disabled', 'permission', 'revision'])('discards retained snapshots on %s invalidation', async reason => {
  await retainedInvalidation(reason as 'account' | 'disabled' | 'permission' | 'revision');
});

async function retainedInvalidation(reason: 'account' | 'disabled' | 'permission' | 'revision') {
  const f = await fixture(undefined, 'renderer:1'); await f.initialize();
  await f.host.setSuspended('renderer:1', 'task', f.doc.viewId, true);
  await f.set(2, { draft: 'must not write' });
  await f.dispatch(f.doc.viewId, 3, 'tools/list', {});
  const tools = vi.spyOn(f.connection, 'tools');
  if (reason === 'account') { f.changeOwner(); await f.host.reset(); }
  else {
    if (reason === 'revision') f.config.url += '/changed';
    await f.host.revokePluginServers(new Set([f.config.id]));
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(f.save).not.toHaveBeenCalled();
  expect(tools).not.toHaveBeenCalled();
  await expect(f.host.setSuspended('renderer:1', 'task', f.doc.viewId, false)).rejects.toThrow();
}

it('retained close writes the last valid state when a later queued state is oversized', async () => {
  const f = await fixture(undefined, 'renderer:1');
  await f.initialize();
  await f.host.setSuspended('renderer:1', 'task', f.doc.viewId, true);
  await f.set(2, { version: 1, draft: 'valid' });
  await f.set(3, { version: 1, draft: 'x'.repeat(70_000) });
  await f.host.teardown('renderer:1', 'task', f.doc.viewId, true);
  expect(f.save).toHaveBeenCalledOnce();
  expect(f.save.mock.calls[0][0].json).toBe(JSON.stringify({ version: 1, draft: 'valid' }));
});

it('releaseCaller flushes only the latest valid suspended cindy save once while detaching synchronously', async () => {
  const f = await fixture(undefined, 'renderer:1');
  await f.initialize();
  await f.host.setSuspended('renderer:1', 'task', f.doc.viewId, true);
  await f.set(2, { version: 1, draft: 'first' });
  await f.dispatch(f.doc.viewId, 3, 'tools/list', {});
  await f.set(0, null);
  await f.dispatch(f.doc.viewId, 4, 'ui/set-view-state', { state: { draft: 'wrong-method' } });
  await f.dispatch(f.doc.viewId, 5, 'cindy/view-state/set', { state: { draft: 'extra-key' }, extra: true });
  await f.set(6, { version: 1, draft: 'x'.repeat(70_000) });
  const tools = vi.spyOn(f.connection, 'tools');
  const closeConnection = vi.spyOn(f.connection, 'close');
  const releasing = f.host.releaseCaller('renderer:1');
  expect(f.disposeDocument).toHaveBeenCalledExactlyOnceWith(f.doc.viewId);
  expect(() => f.host.context('renderer:1', 'task', f.doc.viewId, {})).toThrow('MCP_APP_VIEW_UNAVAILABLE');
  await releasing;
  expect(closeConnection).toHaveBeenCalledOnce();
  expect(f.save).toHaveBeenCalledOnce();
  expect(f.save.mock.calls[0][0]).toEqual({ json: null, bytes: 0 });
  expect(tools).not.toHaveBeenCalled();
  const next = await f.open();
  expect((await f.initialize(next.viewId, 7)).result?.hostContext['cindy/view-state']).toBeNull();
});

it.each(['timeout', 'failure'] as const)('releaseCaller bounds suspended save %s at 1000ms and releases peer views', async mode => {
  const f = await fixture(undefined, 'renderer:1');
  const peer = await f.open();
  const active = await f.open();
  await f.initialize(f.doc.viewId, 1);
  await f.initialize(peer.viewId, 2);
  await f.initialize(active.viewId, 3);
  const gate = deferred();
  const persist = f.save.getMockImplementation()!;
  let call = 0;
  f.save.mockImplementation(snapshot => {
    if (++call === 1) return mode === 'failure' ? Promise.reject(new Error('write failed')) : gate.promise;
    return persist(snapshot);
  });
  await f.host.setSuspended('renderer:1', 'task', f.doc.viewId, true);
  await f.host.setSuspended('renderer:1', 'task', peer.viewId, true);
  await f.set(4, { draft: 'stuck' }, f.doc.viewId);
  await f.set(5, { draft: 'peer-saved' }, peer.viewId);
  let done = false;
  const releasing = f.host.releaseCaller('renderer:1').then(() => { done = true; });
  try {
    expect(f.disposeDocument).toHaveBeenCalledTimes(3);
    for (const id of [f.doc.viewId, peer.viewId, active.viewId])
      expect(() => f.host.context('renderer:1', 'task', id, {})).toThrow('MCP_APP_VIEW_UNAVAILABLE');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.save).toHaveBeenCalledTimes(2);
    if (mode === 'timeout') {
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
    }
    await releasing;
    expect(done).toBe(true);
    expect(f.getState()).toEqual({ draft: 'peer-saved' });
  } finally {
    gate.resolve();
    await Promise.allSettled([releasing]);
  }
});

it('releaseCaller isolates a revoked view failure from a healthy peer view on the same caller', async () => {
  vi.useFakeTimers();
  vi.spyOn(AppBridge.prototype, 'teardownResource').mockResolvedValue({});
  const owner = {};
  const configs: Record<string, { id: string; url: string; transport: 'http' }> = {
    bad: { id: 'bad', url: 'https://bad.invalid', transport: 'http' },
    good: { id: 'good', url: 'https://good.invalid', transport: 'http' },
  };
  const tool = { name: 'form', inputSchema: { type: 'object' as const }, _meta: { ui: { resourceUri: 'ui://form' } } };
  const makeRecord = (serverId: string) => ({
    version: 1 as const, serverId, serverRevision: appServerRevision(configs[serverId]),
    resourceUri: 'ui://form', tool, arguments: {}, result: { content: [] },
  });
  const records: Record<string, ReturnType<typeof makeRecord>> = {
    cardBad: makeRecord('bad'),
    cardGood: makeRecord('good'),
  };
  const makeConn = (serverId: string) => ({
    getClient: async () => ({ getServerCapabilities: () => ({}) }),
    tools: async () => [tool],
    config: configs[serverId],
    resource: async () => ({ result: { contents: [{ uri: 'ui://form', mimeType: 'text/html;profile=mcp-app', text: '' }] } }),
    listen: () => () => {},
    close: async () => {},
  }) as unknown as AppConnection;
  const saved: Array<{ clientId: string; json: string | null }> = [];
  const disposeDocument = vi.fn();
  const host = new McpAppsHost({
    localPluginEnvironment: () => undefined,
    owner: () => owner,
    config: id => configs[id],
    connection: cfg => makeConn(cfg.id),
    readCard: async (_sessionId, clientId) => records[clientId],
    writeCard: async () => {},
    authorizeTool: vi.fn(),
    sendMessage: vi.fn(),
    disposeDocument,
    viewState: (_owner, _sessionId, clientId) => ({
      read: async () => null,
      save: async snapshot => { saved.push({ clientId, json: snapshot.json }); },
    }),
  });
  hosts.push(host);
  const bad = await host.open('renderer:1', 'task', 'cardBad', {});
  const good = await host.open('renderer:1', 'task', 'cardGood', {});
  for (const [index, view] of [bad, good].entries()) {
    await host.dispatch('renderer:1', 'task', view.viewId, {
      jsonrpc: '2.0', id: index + 1, method: 'ui/initialize',
      params: { protocolVersion: '2026-01-26', appInfo: { name: 'fixture', version: '1' }, appCapabilities: {} },
    });
    await vi.advanceTimersByTimeAsync(0);
    await host.dispatch('renderer:1', 'task', view.viewId, { jsonrpc: '2.0', method: 'ui/notifications/initialized' });
    await vi.advanceTimersByTimeAsync(0);
    await host.setSuspended('renderer:1', 'task', view.viewId, true);
    await host.dispatch('renderer:1', 'task', view.viewId, {
      jsonrpc: '2.0', id: index + 10, method: 'cindy/view-state/set', params: { state: { card: index } },
    });
  }
  configs.bad.url += '/changed';
  const releasing = host.releaseCaller('renderer:1');
  expect(disposeDocument).toHaveBeenCalledTimes(2);
  await releasing;
  expect(saved).toEqual([{ clientId: 'cardGood', json: '{"card":1}' }]);
});

it.each([500, 1500, 2500])('reopening the same view during releaseCaller never lets a %dms old save overwrite newer state', async delayMs => {
  const f = await fixture(undefined, 'renderer:1');
  await f.initialize();
  const gate = deferred();
  const persist = f.save.getMockImplementation()!;
  f.save.mockImplementationOnce(async snapshot => { await gate.promise; await persist(snapshot); });
  await f.host.setSuspended('renderer:1', 'task', f.doc.viewId, true);
  await f.set(2, { version: 1, draft: 'old-draft' });
  const releasing = f.host.releaseCaller('renderer:1');
  const reopened = await f.open();
  const initializing = f.initialize(reopened.viewId, 3);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(f.save).toHaveBeenCalledOnce();
    expect(f.read).toHaveBeenCalledTimes(1);
    if (delayMs > 1000) {
      await vi.advanceTimersByTimeAsync(1000);
      await releasing;
    }
    if (delayMs <= 2000) {
      await vi.advanceTimersByTimeAsync(delayMs > 1000 ? delayMs - 1000 : delayMs);
      expect(f.read).toHaveBeenCalledTimes(1);
      gate.resolve();
      await releasing;
      const init = await initializing;
      expect(init.result?.hostContext['cindy/view-state']).toEqual({ version: 1, draft: 'old-draft' });
      await f.set(4, { version: 1, draft: 'new-draft' }, reopened.viewId);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.getState()).toEqual({ version: 1, draft: 'new-draft' });
    } else {
      await vi.advanceTimersByTimeAsync(1000);
      const init = await initializing;
      expect(init.result?.hostCapabilities.experimental?.['cindy/view-state']).toBeUndefined();
      await f.set(4, { version: 1, draft: 'new-draft' }, reopened.viewId);
      expect((await f.reply(reopened.viewId, 4)).error?.code).toBe(-32603);
      expect(f.save).toHaveBeenCalledOnce();
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.getState()).toEqual({ version: 1, draft: 'old-draft' });
    }
  } finally {
    gate.resolve();
    await Promise.allSettled([releasing, initializing]);
  }
});

it.each(['account', 'disabled', 'revision', 'reset', 'same-tick-account', 'same-tick-revoke', 'same-tick-reset'] as const)(
  'releaseCaller discards suspended saves on %s invalidation without writing', async reason => {
  const f = await fixture(undefined, 'renderer:1');
  await f.initialize();
  await f.host.setSuspended('renderer:1', 'task', f.doc.viewId, true);
  await f.set(2, { draft: 'must-not-write' });
  let releasing: Promise<void> = Promise.resolve();
  if (reason === 'account') {
    f.changeOwner();
    releasing = f.host.releaseCaller('renderer:1');
  } else if (reason === 'disabled') {
    await f.host.revokePluginServers(new Set([f.config.id]));
    releasing = f.host.releaseCaller('renderer:1');
  } else if (reason === 'revision') {
    f.config.url += '/changed';
    releasing = f.host.releaseCaller('renderer:1');
  } else if (reason === 'reset') {
    await f.host.reset();
  } else if (reason === 'same-tick-account') {
    releasing = f.host.releaseCaller('renderer:1');
    f.changeOwner();
  } else if (reason === 'same-tick-revoke') {
    releasing = f.host.releaseCaller('renderer:1');
    await f.host.revokePluginServers(new Set([f.config.id]));
  } else {
    releasing = f.host.releaseCaller('renderer:1');
    await f.host.reset();
  }
  await releasing;
  await vi.advanceTimersByTimeAsync(0);
  expect(f.save).not.toHaveBeenCalled();
});

it.each(['healthy', 'revoke', 'reset'] as const)('releaseCaller handles suspended save behind an in-flight write on %s', async mode => {
  const f = await fixture(undefined, 'renderer:1');
  await f.initialize();
  const inFlightGate = deferred();
  const persist = f.save.getMockImplementation()!;
  f.save.mockImplementationOnce(async snapshot => { await inFlightGate.promise; await persist(snapshot); });
  await f.set(2, { page: 1 });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.save).toHaveBeenCalledOnce();
  await f.host.setSuspended('renderer:1', 'task', f.doc.viewId, true);
  await f.set(3, { page: 2 });
  const releasing = f.host.releaseCaller('renderer:1');
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(f.save).toHaveBeenCalledOnce();
    if (mode === 'revoke') await f.host.revokePluginServers(new Set([f.config.id]));
    if (mode === 'reset') await f.host.reset();
    inFlightGate.resolve();
    await releasing;
    await vi.advanceTimersByTimeAsync(0);
    if (mode === 'healthy') {
      expect(f.save).toHaveBeenCalledTimes(2);
      expect(f.getState()).toEqual({ page: 2 });
    } else {
      expect(f.save).toHaveBeenCalledOnce();
      expect(f.getState()).toEqual({ page: 1 });
    }
  } finally {
    inFlightGate.resolve();
    await Promise.allSettled([releasing]);
  }
});

it.each(['uninitialized', 'read-failed', 'resource', 'busy-32'] as const)(
  'releaseCaller skips suspended flush when preconditions fail (%s)', async mode => {
  const f = await fixture(mode === 'resource' ? 'task' : undefined, 'renderer:1');
  const gate = deferred();
  if (mode === 'read-failed') f.read.mockRejectedValue(new Error('storage failed'));
  if (mode === 'uninitialized') {
    await f.dispatch(f.doc.viewId, 1, 'ui/initialize', {
      protocolVersion: '2026-01-26', appInfo: { name: 'fixture', version: '1' }, appCapabilities: {},
    });
    await vi.advanceTimersByTimeAsync(0);
  } else {
    await f.initialize();
  }
  if (mode === 'busy-32') {
    f.save.mockImplementationOnce(() => gate.promise);
    for (let i = 0; i < 32; i++) await f.set(i + 2, { page: i });
    await vi.advanceTimersByTimeAsync(0);
  }
  await f.host.setSuspended('renderer:1', 'task', f.doc.viewId, true);
  await f.set(50, { draft: 'blocked' });
  const releasing = f.host.releaseCaller('renderer:1');
  try {
    await releasing;
    await vi.advanceTimersByTimeAsync(0);
    if (mode === 'busy-32') {
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.save).toHaveBeenCalledTimes(2);
      expect(f.save.mock.calls[1][0].json).toBe('{"page":31}');
    } else {
      expect(f.save).not.toHaveBeenCalled();
    }
  } finally {
    gate.resolve();
    await Promise.allSettled([releasing]);
  }
});

it('releaseCaller flushes queued save during resuming but does not replay a message already shifted into dispatchActive', async () => {
  const f = await fixture(undefined, 'renderer:1');
  await f.initialize();
  await f.host.setSuspended('renderer:1', 'task', f.doc.viewId, true);
  await f.set(2, { version: 1, draft: 'queued-while-resuming' });
  const view = f.host['views'].get(f.doc.viewId)!;
  const resumeGate = deferred();
  const origReady = view.documentReady;
  const resuming = f.host.setSuspended('renderer:1', 'task', f.doc.viewId, false);
  const releasing = f.host.releaseCaller('renderer:1');
  await Promise.allSettled([resuming, releasing]);
  expect(f.save).toHaveBeenCalledOnce();
  expect(f.getState()).toEqual({ version: 1, draft: 'queued-while-resuming' });

  const second = await f.open();
  await f.initialize(second.viewId, 3);
  await f.host.setSuspended('renderer:1', 'task', second.viewId, true);
  await f.set(4, { version: 1, draft: 'already-shifted' }, second.viewId);
  const secondView = f.host['views'].get(second.viewId)!;
  secondView.documentReady = origReady.then(() => resumeGate.promise);
  const resumingSecond = f.host.setSuspended('renderer:1', 'task', second.viewId, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(secondView.suspendedMessages).toHaveLength(0);
  const releasingSecond = f.host.releaseCaller('renderer:1');
  resumeGate.resolve();
  await Promise.allSettled([resumingSecond, releasingSecond]);
  expect(f.save).toHaveBeenCalledOnce();
  expect(f.getState()).toEqual({ version: 1, draft: 'queued-while-resuming' });
});

it.each([
  'reset-before-release',
  'release-before-reset',
  'revoke-before-release',
  'release-before-revoke',
  'healthy-release',
] as const)('during resuming after first message shifts, %s enforces pre-reset and pre-revoke epochs without blocking retired-connection flush', async mode => {
  const f = await fixture(undefined, 'renderer:1');
  await f.initialize();
  const id = f.doc.viewId;
  const closeConnection = vi.spyOn(f.connection, 'close');
  await f.host.setSuspended('renderer:1', 'task', id, true);
  await f.dispatch(id, 2, 'ping', {});
  await f.set(3, { version: 1, draft: mode === 'healthy-release' ? 'keep-during-resume' : 'discard' });
  const view = f.host['views'].get(id)!;
  const resuming = f.host.setSuspended('renderer:1', 'task', id, false);
  for (let i = 0; i < 20 && view.suspendedMessages.length > 1; i++) await Promise.resolve();
  expect(view.resuming).toBe(true);
  expect(view.suspended).toBe(false);
  expect(view.suspendedMessages).toHaveLength(1);
  const actions: Promise<unknown>[] = [resuming];
  if (mode === 'reset-before-release') {
    actions.push(f.host.reset(), f.host.releaseCaller('renderer:1'));
  } else if (mode === 'release-before-reset') {
    actions.push(f.host.releaseCaller('renderer:1'), f.host.reset());
  } else if (mode === 'revoke-before-release') {
    actions.push(f.host.revokePluginServers(new Set([f.config.id])), f.host.releaseCaller('renderer:1'));
  } else if (mode === 'release-before-revoke') {
    actions.push(f.host.releaseCaller('renderer:1'), f.host.revokePluginServers(new Set([f.config.id])));
  } else {
    actions.push(f.host.releaseCaller('renderer:1'));
  }
  await Promise.allSettled(actions);
  await vi.advanceTimersByTimeAsync(0);
  if (mode === 'healthy-release') {
    expect(closeConnection).toHaveBeenCalledOnce();
    expect(f.save).toHaveBeenCalledOnce();
    expect(f.getState()).toEqual({ version: 1, draft: 'keep-during-resume' });
  } else {
    expect(f.save).not.toHaveBeenCalled();
  }
});
