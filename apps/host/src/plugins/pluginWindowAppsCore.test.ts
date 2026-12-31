import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import type { AppConnection, AppServerConfig } from '../../../desktop/src/main/mcp-apps/connection.js';
import { appServerRevision, McpAppsHost } from '../../../desktop/src/main/mcp-apps/host.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { McpAppRecord } from '../../../desktop/src/shared/mcpApps.js';
import { createHostPluginWindowApps, type PluginAppWindow } from './pluginWindowAppsCore.js';

const appData = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-window-apps-'));
after(() => fs.rm(appData, { recursive: true, force: true }));
configureUserDataDir(appData);
commitVolatileAppSession('cloud', 'plugin-window-owner', true);

const resourceUri = 'ui://fixture/page';
const environment = { region: 'global' as const, window: { visible: true, focused: true } };

function pluginConfig(id: string): AppServerConfig {
  return {
    id, url: '', transport: 'in-process', plugin: {
      instance: id, revision: 'approved', directory: `/${id}`, packageSha256: 'approved', title: id, trust: 'unverified', domains: [],
      assertCurrent() {}, assetPage: () => undefined, browserFeatures: () => undefined,
      createTransport() { throw new Error('Fixture supplies a connection'); },
    },
  };
}

function fixture(t: TestContext, options: { retentionV2?: boolean } = {}) {
  const state = { held: false, owner: {} as object, runtime: true, draining: false, tracked: 0 };
  const configs = new Map(['plugin-a', 'plugin-b'].map(id => [id, pluginConfig(id)]));
  const tool = { name: 'open', inputSchema: { type: 'object' as const }, _meta: { ui: { resourceUri } } };
  const connect = (config: AppServerConfig) => ({
    config, tools: async () => [tool], listen: () => () => {}, close: async () => {},
    getClient: async () => ({ getServerCapabilities: () => ({ tools: {} }) }),
    resource: async () => ({ result: { contents: [{ uri: resourceUri, mimeType: 'text/html;profile=mcp-app', text: `<main>${config.id}</main>` }] } }),
  }) as unknown as AppConnection;
  const entries = new Map([...configs].map(([id, config]) => [id, { config, host: {
    views: [{ id: 'task', title: 'Task', resourceUri, scope: 'task' as const }, { id: 'page', title: 'Page', resourceUri }],
    settings: [{ key: 'color', title: 'Color', type: 'text' }], capabilities: [],
  } }]));
  const sessions = new Map([['session-a', { title: 'A', workingDir: null, model: null, clearedAt: null }],
    ['session-b', { title: 'B', workingDir: null, model: null, clearedAt: null }]]);
  const apps = createHostPluginWindowApps({
    service: () => ({ host, assertSession: async (id: string) => {
      const session = sessions.get(id);
      if (!session) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
      return { owner: state.owner, session };
    } }) as never,
    readHostUi: id => entries.get(id) as never,
    openSession: async () => { throw new Error('MCP_APP_SESSION_UNAVAILABLE'); },
    assertCurrent: () => { if (!state.runtime) throw new Error('MCP_APP_OWNER_CHANGED'); },
    assertAccepting: () => { if (state.draining) throw new Error('HOST_DRAINING'); },
    track: work => { state.tracked += 1; return work(); },
  });
  const cards = new Map<string, string>([['session-a/card-a', 'plugin-a'], ['session-b/card-b', 'plugin-b']]);
  const host: McpAppsHost = new McpAppsHost({
    ...options, paused: () => state.held,
    owner: () => state.owner, config: id => configs.get(id), connection: connect,
    localPluginEnvironment: apps.environment, downloadFile: apps.downloadFile, pluginFiles: {} as never,
    readCard: async (sessionId, clientId) => {
      const serverId = cards.get(`${sessionId}/${clientId}`);
      if (!serverId) throw new Error('MCP_APP_CARD_UNAVAILABLE');
      return { version: 1, serverId, serverRevision: appServerRevision(configs.get(serverId)!), resourceUri, tool, arguments: {}, result: { content: [] } } as McpAppRecord;
    },
    writeCard: async () => {}, sendMessage: async () => {}, authorizeTool: async () => {},
  });
  t.after(() => host.reset());

  function openWindow(sideWindow = false) {
    const abort = new AbortController();
    const sent: Array<Record<string, unknown>> = [];
    const waiting: Array<() => void> = [];
    const window: PluginAppWindow = {
      key: {}, signal: abort.signal,
      assertCurrent() { if (abort.signal.aborted) throw new Error('MCP_APP_VIEW_UNAVAILABLE'); },
      send(channel, payload) {
        assert.equal(channel, 'plugin-ui:action');
        sent.push(payload as Record<string, unknown>);
        for (const wake of waiting.splice(0)) wake();
        return true;
      },
    };
    const call = (sessionId: string | null, input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      apps.invoke(window, { action: input.op, sessionId, input, environment, sideWindow, ...extra });
    return {
      window, sent, call,
      close: () => abort.abort(),
      async action(count = 1) {
        while (sent.length < count) await new Promise<void>(resolve => waiting.push(resolve));
        return sent[count - 1]!;
      },
      openCard: async (sessionId: string, clientId: string) => await call(sessionId, { op: 'open', clientId, openId: `open-${clientId}` }) as { viewId: string; html: string; assetEntry?: string },
      async openPage(sessionId: string | null, instanceId: string) {
        const viewId = sessionId === null ? 'page' : 'task';
        const document = await call(sessionId, { op: 'open-resource', openId: `open-${instanceId}`, source: { instanceId, viewId } }) as { viewId: string };
        const message = (body: Record<string, unknown>) => call(sessionId, { op: 'message', viewId: document.viewId, message: { jsonrpc: '2.0', ...body } });
        await message({ id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'Fixture', version: '1' }, appCapabilities: {} } });
        await message({ method: 'ui/notifications/initialized' });
        async function reply(id: number): Promise<{ result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: { message: string } }> {
          let after = 0;
          for (;;) {
            const events = await call(sessionId, { op: 'poll', viewId: document.viewId, after }) as Array<{ seq: number; message?: { id?: number } }>;
            for (const event of events) {
              after = Math.max(after, event.seq);
              if (event.message?.id === id && !('method' in event.message)) return event.message as never;
            }
          }
        }
        return { viewId: document.viewId, reply,
          tool: (id: number, name: string, args: Record<string, unknown>) => message({ id, method: 'tools/call', params: { name, arguments: args } }) };
      },
    };
  }
  return { state, host, apps, openWindow, entries, sessions, configs };
}

test('a card belongs to the window document that opened it', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const b = f.openWindow();
  const { viewId, html } = await a.openCard('session-a', 'card-a');
  assert.match(html, /plugin-a/);
  const context = { op: 'context', viewId, context: {} };
  assert.deepEqual(await a.call('session-a', context), {});
  for (const input of [context, { op: 'poll', viewId }, { op: 'teardown', viewId }, { op: 'message', viewId, message: { jsonrpc: '2.0', id: 1, method: 'ping' } }, { op: 'asset-read', viewId, path: '/x' }])
    await assert.rejects(b.call('session-a', input), /MCP_APP_VIEW_UNAVAILABLE/, `another window cannot ${input.op}`);
  assert.deepEqual(await a.call('session-a', context), {}, 'the refused calls left the card alone');
});

test('a refreshed window cannot reach cards of its earlier document', async t => {
  const f = fixture(t);
  const before = f.openWindow();
  const { viewId } = await before.openCard('session-a', 'card-a');
  before.close();
  await assert.rejects(before.call('session-a', { op: 'context', viewId, context: {} }), /MCP_APP_VIEW_UNAVAILABLE/);
  const after = f.openWindow();
  await assert.rejects(after.call('session-a', { op: 'context', viewId, context: {} }), /MCP_APP_VIEW_UNAVAILABLE/);
  assert.notEqual((await after.openCard('session-a', 'card-a')).viewId, viewId);
});

test('a card cannot be reached through another session, and unknown sessions open nothing', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const { viewId } = await a.openCard('session-a', 'card-a');
  await assert.rejects(a.call('session-b', { op: 'context', viewId, context: {} }), /MCP_APP_VIEW_UNAVAILABLE/);
  await assert.rejects(a.openCard('session-b', 'card-a'), /MCP_APP_CARD_UNAVAILABLE/);
  await assert.rejects(a.openPage('session-x', 'plugin-a'), /MCP_APP_SESSION_UNAVAILABLE/);
  assert.deepEqual(await a.call('session-a', { op: 'context', viewId, context: {} }), {});
});

test('a request for a task on another computer is refused even when a task here has the same id', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const { viewId } = await a.openCard('session-a', 'card-a');
  const { tracked } = f.state;
  for (const input of [{ op: 'open', clientId: 'card-a', openId: 'remote-card' }, { op: 'context', viewId, context: {} }, { op: 'teardown', viewId },
    { op: 'open-resource', openId: 'remote-page', source: { instanceId: 'plugin-a', viewId: 'task' } }])
    await assert.rejects(a.call('session-a', { ...input, deviceId: 'device-b' }), /MCP_APP_REMOTE_DEVICE_UNSUPPORTED/, input.op);
  assert.equal(f.state.tracked, tracked, 'nothing ran');
  assert.equal((f.host as unknown as { views: Map<string, unknown> }).views.size, 1, 'nothing opened');
  assert.deepEqual(await a.call('session-a', { op: 'context', viewId, context: {} }), {}, 'the card here is untouched');
});

test('page assets are read from the plugin folder only for the window that opened the page', async t => {
  const f = fixture(t);
  const directory = path.join(await fs.realpath(appData), 'plugin-assets');
  await fs.mkdir(path.join(directory, 'ui', 'css'), { recursive: true });
  await fs.writeFile(path.join(directory, 'ui', 'css', 'a b.css'), 'body{}');
  await fs.writeFile(path.join(directory, 'secret.json'), '{}');
  Object.assign(f.configs.get('plugin-a')!.plugin!, { directory, assetPage: () => ({ assetRoot: 'ui', file: 'ui/index.html' }) });
  const a = f.openWindow();
  const b = f.openWindow();
  const document = await a.openCard('session-a', 'card-a');
  assert.equal(document.assetEntry, '/__cindy/assets/index.html');
  const read = (path: string) => ({ op: 'asset-read', viewId: document.viewId, path });
  assert.deepEqual(await a.call('session-a', read('css/a%20b.css')), { data: Buffer.from('body{}').toString('base64') });
  await assert.rejects(b.call('session-a', read('css/a%20b.css')), /MCP_APP_VIEW_UNAVAILABLE/);
  await assert.rejects(a.call('session-b', read('css/a%20b.css')), /MCP_APP_VIEW_UNAVAILABLE/);
  for (const outside of ['../secret.json', '%2e%2e/secret.json', 'missing.css', '/__cindy/assets/css/a%20b.css'])
    await assert.rejects(a.call('session-a', read(outside)), /MCP_APP_ASSET_UNAVAILABLE/, outside);
});

test('a page can only open views of its own plugin', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const page = await a.openPage('session-a', 'plugin-a');
  f.entries.get('plugin-b')!.host.views.push({ id: 'private', title: 'Private', resourceUri });
  await page.tool(5, 'cindy.ui.open', { viewId: 'private' });
  assert.match(JSON.stringify(await page.reply(5)), /MCP_APP_SOURCE_UNAVAILABLE/);
  assert.deepEqual(a.sent, [], 'nothing reached the window');
  await page.tool(6, 'cindy.ui.open', { viewId: 'page', instanceId: 'plugin-b' });
  assert.equal((await a.action()).instanceId, 'plugin-a');
});

test('an account change voids open cards and pages', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const { viewId } = await a.openCard('session-a', 'card-a');
  f.state.owner = {};
  await assert.rejects(a.call('session-a', { op: 'context', viewId, context: {} }), /MCP_APP_/);
  f.state.runtime = false;
  await assert.rejects(a.openCard('session-a', 'card-a'), /MCP_APP_OWNER_CHANGED/);
});

test('while the Host drains, reads finish untracked and writes are refused', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const { viewId } = await a.openCard('session-a', 'card-a');
  assert.equal(f.state.tracked, 1);
  await a.call('session-a', { op: 'context', viewId, context: {} });
  assert.equal(f.state.tracked, 1, 'a read does not hold the Host open');
  f.state.draining = true;
  assert.deepEqual(await a.call('session-a', { op: 'context', viewId, context: {} }), {});
  for (const input of [{ op: 'open', clientId: 'card-a' }, { op: 'message', viewId, message: { jsonrpc: '2.0', id: 1, method: 'ping' } }, { op: 'teardown', viewId }, { op: 'resume', viewId }])
    await assert.rejects(a.call('session-a', input), /MCP_APP_HOST_BUSY/, input.op);
  await assert.rejects(a.call('session-a', { op: 'open', clientId: 'card-a' }, { action: 'poll' }), /MCP_APP_INVALID_REQUEST/, 'a write cannot be labelled as a read');
  assert.equal(f.state.tracked, 1);
});

test('only the window a page asked can answer, and closing it cancels the request', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const b = f.openWindow();
  await b.call(null, { op: 'window-state' });
  const page = await a.openPage('session-a', 'plugin-a');
  await page.tool(5, 'cindy.ui.open', { viewId: 'page', input: { from: 'card' } });
  const asked = await a.action();
  assert.deepEqual({ kind: asked.kind, instanceId: asked.instanceId, viewId: asked.viewId, sessionId: asked.sessionId, input: asked.input },
    { kind: 'open', instanceId: 'plugin-a', viewId: 'page', sessionId: null, input: { from: 'card' } });
  const answer = { op: 'host-result', requestId: asked.requestId, result: { opened: true } };
  await assert.rejects(b.call(null, answer), /MCP_APP_ACTION_UNAVAILABLE/);
  assert.deepEqual(await a.call(null, answer), {});
  assert.deepEqual((await page.reply(5)).result?.content?.map(item => JSON.parse(item.text)), [{ opened: true }]);
  await assert.rejects(a.call(null, answer), /MCP_APP_ACTION_UNAVAILABLE/, 'an answer counts once');
  assert.deepEqual(b.sent, []);

  await page.tool(6, 'cindy.ui.open', { viewId: 'page' });
  const second = await a.action(2);
  a.close();
  await assert.rejects(a.call(null, { op: 'host-result', requestId: second.requestId, result: {} }), /MCP_APP_VIEW_UNAVAILABLE/);
  await assert.rejects(b.call(null, { op: 'host-result', requestId: second.requestId, result: {} }), /MCP_APP_ACTION_UNAVAILABLE/);
});

test('page settings report that they are unavailable instead of hanging', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const page = await a.openPage('session-a', 'plugin-a');
  await page.tool(5, 'cindy.ui.settings', { operation: 'get' });
  assert.match(JSON.stringify(await page.reply(5)), /MCP_APP_UNSUPPORTED/);
});

test('a download is written only to the path chosen in the asking window', async t => {
  const f = fixture(t);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-window-save-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const a = f.openWindow();
  const b = f.openWindow();
  await a.call(null, { op: 'window-state' });
  await b.call(null, { op: 'window-state' });
  const save = (caller = 'window:1') => f.apps.downloadFile({ caller, signal: new AbortController().signal, assertCurrent: async () => {},
    readGranted: async () => assert.fail('inline content needs no file read'),
    content: { type: 'resource', resource: { uri: 'file:///folder/report.txt', text: 'saved text' } } });

  const saving = save();
  const asked = await a.action();
  assert.deepEqual({ kind: asked.kind, name: asked.name }, { kind: 'save-file', name: 'report.txt' });
  await assert.rejects(save(), /MCP_APP_DOWNLOAD_BUSY/);
  const elsewhere = save('window:2');
  await b.call(null, { op: 'save-result', requestId: (await b.action()).requestId, path: null });
  assert.deepEqual(await elsewhere, { isError: true }, 'an open save dialog does not block another window');
  const target = path.join(root, 'report.txt');
  const { requestId } = asked;
  await assert.rejects(a.call(null, { op: 'host-result', requestId, result: target }), /MCP_APP_ACTION_UNAVAILABLE/, 'page code cannot choose the path');
  await assert.rejects(b.call(null, { op: 'save-result', requestId, path: target }), /MCP_APP_ACTION_UNAVAILABLE/);
  await assert.rejects(a.call(null, { op: 'save-result', requestId, path: 'report.txt' }), /MCP_APP_INVALID_REQUEST/);
  assert.deepEqual(await fs.readdir(root), []);
  await a.call(null, { op: 'save-result', requestId, path: target });
  assert.deepEqual(await saving, {});
  assert.equal(await fs.readFile(target, 'utf8'), 'saved text');

  const cancelled = save();
  await a.call(null, { op: 'save-result', requestId: (await a.action(2)).requestId, path: null });
  assert.deepEqual(await cancelled, { isError: true });
  const closed = save();
  await a.action(3);
  a.close();
  await assert.rejects(closed, /MCP_APP_ACTION_CANCELLED/);
  assert.deepEqual(await fs.readdir(root), ['report.txt']);
});

for (const retentionV2 of [false, true]) test(`a page scrolled out of view is kept for its window and yields its slot (retention v2 ${retentionV2})`, async t => {
  const f = fixture(t, { retentionV2 });
  const a = f.openWindow();
  const { viewId } = await a.openPage('session-a', 'plugin-a');
  for (let count = 1; count < 16; count += 1) await a.openCard('session-a', 'card-a');
  await assert.rejects(a.openCard('session-a', 'card-a'), /MCP_APP_VIEW_LIMIT/);
  await a.call('session-a', { op: 'suspend', viewId });
  let released: unknown;
  const wait = a.call('session-a', { op: 'wait-for-retention-release', viewId, offscreenSince: Date.now() }).then(value => { released = value; });
  const { retainedViews } = f.host as unknown as { retainedViews: Map<object, unknown> };
  while (!retainedViews.size && released === undefined) await new Promise(resolve => setImmediate(resolve));
  assert.equal(released, undefined, 'the page is kept');
  await a.call(null, { op: 'yield-view-slot', openId: 'next' });
  await wait;
  assert.equal(released, true, 'the page gives its slot to the next one');
});

test('an open card outlives a long hold but not an account change during it', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const { viewId } = await a.openCard('session-a', 'card-a');
  const context = { op: 'context', viewId, context: {} };
  const sweep = () => (f.host as unknown as { sweep(): Promise<void> }).sweep();
  const started = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: started });
  f.state.held = true;
  for (let minute = 1; minute <= 5; minute += 1) {
    t.mock.timers.setTime(started + minute * 61_000);
    await sweep();
  }
  f.state.held = false;
  await sweep();
  assert.deepEqual(await a.call('session-a', context), {});
  const views = (f.host as unknown as { views: Map<string, unknown> }).views;
  assert.equal(views.size, 1);
  f.state.held = true;
  f.state.owner = {};
  await sweep();
  assert.equal(views.size, 0, 'the card of the former account is dropped even during a hold');
  await assert.rejects(a.call('session-a', context), /MCP_APP_/);
});
