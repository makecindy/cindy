import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import type { AppConnection, AppServerConfig } from '../../../desktop/src/main/mcp-apps/connection.js';
import { appServerRevision, McpAppsHost } from '../../../desktop/src/main/mcp-apps/host.js';
import { createAppSettingsService } from '../../../desktop/src/main/app-settings/service.js';
import { createPluginSettingsSections, pluginSettingsEntries } from '../../../desktop/src/main/app-settings/plugins.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createPluginUiActions } from '../../../desktop/src/main/mcp-apps/hostUiCore.js';
import type { McpAppRecord } from '../../../desktop/src/shared/mcpApps.js';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { createHostPluginWindowApps, type HostPluginWindowAppsPorts, type PluginAppWindow } from './pluginWindowAppsCore.js';
import { createHostRemotePluginUi } from './remotePluginUiCore.js';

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

function fixture(t: TestContext, options: { retentionV2?: boolean; remote?: HostPluginWindowAppsPorts['remote']; onAssertSession?: (id: string) => void } = {}) {
  const state = { held: false, generation: 0, owner: { userId: 'owner' } as object, runtime: true, draining: false, tracked: 0 };
  const calls: Array<{ plugin: string; arguments: Record<string, unknown>; signal: AbortSignal }> = [];
  const gate = { call: undefined as Promise<unknown> | undefined };
  const saved = new Map<string, Record<string, unknown>>();
  const staged = new Map<string, string>();
  const snapshots = new Map<object, { visible: boolean; items: Array<{ id: string; title: string }> }>();
  const drafts: Array<{ snapshot: { draftText: string }; stillCurrent(): boolean }> = [];
  const configs = new Map(['plugin-a', 'plugin-b'].map(id => [id, pluginConfig(id)]));
  const tool = { name: 'open', inputSchema: { type: 'object' as const }, _meta: { ui: { resourceUri } } };
  const connect = (config: AppServerConfig) => ({
    config, tools: async () => [tool], listen: () => () => {}, close: async () => {},
    getClient: async () => ({ getServerCapabilities: () => ({ tools: {} }),
      readResource: async ({ uri }: { uri: string }) => ({ contents: [{ uri, mimeType: 'text/plain', text: `${config.id}:${uri}` }] }),
      async callTool(request: { arguments: Record<string, unknown> }, _schema: unknown, { signal }: { signal: AbortSignal }) {
        calls.push({ plugin: config.id, arguments: request.arguments, signal });
        const pending = gate.call;
        gate.call = undefined;
        await Promise.race([pending, new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('MCP_APP_ACTION_CANCELLED')), { once: true }))].slice(0, pending ? 2 : 1));
        return { content: [{ type: 'text', text: config.id }] };
      } }),
    resource: async () => ({ result: { contents: [{ uri: resourceUri, mimeType: 'text/html;profile=mcp-app', text: `<main>${config.id}</main>` }] } }),
  }) as unknown as AppConnection;
  const entries = new Map([...configs].map(([id, config]) => [id, { config, ghost: {
    enabled: true,
    approval: { state: 'approved', revision: 'approved' },
    manifest: { name: id, agent: { hostTools: ['history'] } },
  }, host: {
    views: [
      { id: 'task', title: 'Task', resourceUri, scope: 'task' as const },
      { id: 'page', title: 'Page', resourceUri },
      { id: 'remote-pop', title: 'Remote Pop', resourceUri, scope: 'task' as const },
    ],
    settings: [{ id: 'color', title: 'Color', type: 'string', default: 'red', maxLength: 8 }], capabilities: [],
    commands: [{ id: `run-${id}`, title: 'Run', tool: 'open', arguments: { from: 'manifest' } }],
    contributions: [
      { id: 'pick', title: 'Pick', position: 'session.header', kind: 'select', tool: 'open', options: [{ value: 'one', label: 'One' }] },
      { id: 'live', title: 'Live', position: 'composer.header', dynamicItems: true, tool: 'open' },
      { id: 'complete', title: 'Complete', position: 'composer.completion', trigger: '#', tool: 'open' },
      { id: 'file', title: 'File', position: 'composer.attachment', accept: { extensions: ['.txt'] }, tool: 'open' },
      { id: 'remote-btn', title: 'Remote', position: 'statusbar', kind: 'button', view: 'remote-pop', presentation: 'popover', remoteSessions: true },
    ],
  } }]));
  const sessions = new Map([['session-a', { title: 'A', workingDir: null, model: null, clearedAt: null }],
    ['session-b', { title: 'B', workingDir: null, model: null, clearedAt: null }]]);
  const apps = createHostPluginWindowApps({
    service: () => ({ host, assertSession: async (id: string) => {
      options.onAssertSession?.(id);
      const session = sessions.get(id);
      if (!session) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
      return { owner: state.owner, session };
    } }) as never,
    readHostUi: id => entries.get(id) as never,
    remote: options.remote,
    openSession: async () => { throw new Error('MCP_APP_SESSION_UNAVAILABLE'); },
    currentOwner: () => state.owner as never,
    snapshot: key => snapshots.get(key),
    settings: (input, assertCurrent) => createAppSettingsService(createPluginSettingsSections(
      pluginSettingsEntries(entries.values() as never, id => entries.get(id) as never),
      { readStrict: id => saved.get(id) ?? {}, write: (id, value) => { saved.set(id, value); } }))(input, assertCurrent),
    attachments: {
      async stage(ownerId, name, bytes) { const file = `/staged/${ownerId}/${staged.size}-${name}`; staged.set(file, Buffer.from(bytes).toString()); return file; },
      ingestImage: async () => assert.fail('a text file is no image'),
      async cleanup(_ownerId, file) { staged.delete(file); },
    },
    composerSnapshots: {
      interested: stamp => stamp.dataOwnerId === (state.owner as { userId?: string }).userId,
      publish: (snapshot, _owner, stillCurrent) => { drafts.push({ snapshot, stillCurrent }); },
    },
    assertCurrent: () => { if (!state.runtime) throw new Error('MCP_APP_OWNER_CHANGED'); },
    assertAccepting: () => { if (state.draining) throw new Error('HOST_DRAINING'); },
    hold: { held: () => state.held, generation: () => state.generation },
    track: work => { state.tracked += 1; return work(); },
  });
  const cards = new Map<string, string>([['session-a/card-a', 'plugin-a'], ['session-b/card-b', 'plugin-b']]);
  const host: McpAppsHost = new McpAppsHost({
    ...options, paused: () => state.held,
    owner: () => state.owner, config: id => configs.get(id), connection: connect,
    localPluginEnvironment: apps.environment, downloadFile: apps.downloadFile, pluginFiles: {
      describe: async () => ({ name: 'note.txt', mimeType: 'text/plain', size: 8 }),
      read: async (instance: string, uri: string) => new Response(`${instance}:${uri}`),
    } as never,
    composerDrag: (_sessionId, caller) => apps.composerDrag(caller), composerCaller: apps.composerCaller,
    hasComposerAttachment: apps.hasComposerAttachment, sendComposerAttachment: apps.sendComposerAttachment,
    readCard: async (sessionId, clientId) => {
      const serverId = cards.get(`${sessionId}/${clientId}`);
      if (!serverId) throw new Error('MCP_APP_CARD_UNAVAILABLE');
      return { version: 1, serverId, serverRevision: appServerRevision(configs.get(serverId)!), resourceUri, tool, arguments: {},
        result: { content: [{ type: 'resource_link', uri: 'library:note.txt', name: 'note' }] } } as McpAppRecord;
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
      apps.invoke(window, { action: input.op, sessionId, input, environment, sideWindow, composerDrag: true, ...extra });
    async function connectView(sessionId: string | null, viewId: string) {
      const message = (body: Record<string, unknown>) => call(sessionId, { op: 'message', viewId, message: { jsonrpc: '2.0', ...body } });
      await message({ id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'Fixture', version: '1' }, appCapabilities: {} } });
      await message({ method: 'ui/notifications/initialized' });
      type Received = { id?: number; method?: string; result?: { ticket?: string; content?: Array<{ text: string }>; isError?: boolean }; error?: { message: string } };
      async function receive(wanted: (message: Received) => boolean): Promise<Received> {
        let after = 0;
        for (;;) {
          const events = await call(sessionId, { op: 'poll', viewId, after }) as Array<{ seq: number; message?: Received }>;
          for (const event of events) {
            after = Math.max(after, event.seq);
            if (event.message && wanted(event.message)) return event.message;
          }
        }
      }
      const reply = (id: number) => receive(message => message.id === id && message.method === undefined);
      return { viewId, reply, message, receive,
        tool: (id: number, name: string, args: Record<string, unknown>) => message({ id, method: 'tools/call', params: { name, arguments: args } }) };
    }
    return {
      window, sent, call, connectView,
      close: () => abort.abort(),
      async action(count = 1) {
        while (sent.length < count) await new Promise<void>(resolve => waiting.push(resolve));
        return sent[count - 1]!;
      },
      openCard: async (sessionId: string, clientId: string) => await call(sessionId, { op: 'open', clientId, openId: `open-${clientId}` }) as { viewId: string; html: string; assetEntry?: string },
      async openPage(sessionId: string | null, instanceId: string) {
        const viewId = sessionId === null ? 'page' : 'task';
        const document = await call(sessionId, { op: 'open-resource', openId: `open-${instanceId}`, source: { instanceId, viewId } }) as { viewId: string };
        return connectView(sessionId, document.viewId);
      },
    };
  }
  return { state, host, apps, openWindow, entries, sessions, configs, calls, gate, saved, staged, snapshots, drafts };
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
    { op: 'open-resource', openId: 'remote-page', source: { instanceId: 'plugin-a', viewId: 'task' } }, { op: 'plugin-action', instanceId: 'plugin-a', id: 'pick', value: 'one' }])
    await assert.rejects(a.call('session-a', { ...input, deviceId: 'device-b' }), /MCP_APP_REMOTE_DEVICE_UNSUPPORTED/, input.op);
  assert.equal(f.state.tracked, tracked, 'nothing ran');
  assert.deepEqual(f.calls, [], 'no plugin was asked');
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

const command = (plugin: string, extra: Record<string, unknown> = {}) => ({ op: 'plugin-action', kind: 'command', instanceId: plugin, id: `run-${plugin}`, ...extra });

test('an action runs only what the named plugin declares, for a session that exists', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  assert.deepEqual(await a.call('session-a', command('plugin-a')), { content: [{ type: 'text', text: 'plugin-a' }] });
  assert.deepEqual(f.calls.map(call => [call.plugin, call.arguments]), [['plugin-a', { from: 'manifest' }]]);
  const pick = { op: 'plugin-action', instanceId: 'plugin-a', id: 'pick' };
  await a.call('session-a', { ...pick, value: 'one' });
  assert.deepEqual(f.calls[1]!.arguments, { value: 'one' });
  for (const [sessionId, input, expected] of [
    ['session-a', { ...command('plugin-a'), id: 'run-plugin-b' }, /MCP_APP_SOURCE_UNAVAILABLE/],
    ['session-a', command('plugin-c'), /MCP_APP_SOURCE_UNAVAILABLE/],
    ['session-x', command('plugin-a'), /MCP_APP_SESSION_UNAVAILABLE/],
    ['session-a', { ...pick, value: 'two' }, /MCP_APP_INVALID_REQUEST/],
    ['session-a', command('plugin-a', { input: { extra: true } }), /MCP_APP_INVALID_REQUEST/],
    ['session-a', { op: 'plugin-action', instanceId: 'plugin-a', id: 'file', requestId: 'file' }, /MCP_APP_UNSUPPORTED/],
  ] as const) await assert.rejects(a.call(sessionId, input), expected);
  assert.equal(f.calls.length, 2, 'a refused action never reaches the plugin');
});

for (const change of ['refresh', 'account', 'plugin'] as const) test(`the answer of a running action is dropped after a ${change} change`, async t => {
  const f = fixture(t);
  const a = f.openWindow();
  let finish!: () => void;
  f.gate.call = new Promise<void>(resolve => { finish = resolve; });
  const running = a.call('session-a', command('plugin-a'));
  while (!f.calls.length) await new Promise(resolve => setImmediate(resolve));
  if (change === 'refresh') a.close();
  if (change === 'account') f.state.owner = { userId: 'other' };
  if (change === 'plugin') f.entries.set('plugin-a', { ...f.entries.get('plugin-a')! });
  finish();
  await assert.rejects(running, change === 'refresh' ? /MCP_APP_VIEW_UNAVAILABLE/ : /MCP_APP_/);
});

test('a window that goes away stops waiting for its action at once and leaves the plugin call alone', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  let finish!: () => void;
  f.gate.call = new Promise<void>(resolve => { finish = resolve; });
  const running = a.call('session-a', command('plugin-a'));
  while (!f.calls.length) await new Promise(resolve => setImmediate(resolve));
  a.close();
  await assert.rejects(running, /MCP_APP_VIEW_UNAVAILABLE/);
  assert.equal(f.calls[0]!.signal.aborted, false);
  finish();
});

test('a live choice is checked against what this window was shown', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const b = f.openWindow();
  f.snapshots.set(a.window.key, { visible: true, items: [{ id: 'fresh', title: 'Fresh' }] });
  const live = { op: 'plugin-action', instanceId: 'plugin-a', id: 'live', value: 'fresh' };
  await a.call('session-a', live);
  await assert.rejects(b.call('session-a', live), /MCP_APP_INVALID_REQUEST/);
  await assert.rejects(a.call('session-a', { ...live, value: 'gone' }), /MCP_APP_INVALID_REQUEST/);
  assert.equal(f.calls.length, 1);
});

test('only the asking window can cancel its completion, and a refresh cancels it', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const b = f.openWindow();
  const complete = (requestId: string) => {
    f.gate.call = new Promise(() => {});
    return a.call('session-a', { op: 'plugin-action', instanceId: 'plugin-a', id: 'complete', requestId, input: { trigger: '#', query: 'a' } });
  };
  const reached = async (count: number) => { while (f.calls.length < count) await new Promise(resolve => setImmediate(resolve)); };
  const first = complete('first');
  await reached(1);
  await b.call('session-a', { op: 'plugin-action-cancel', requestId: 'first' });
  assert.equal(f.calls[0]!.signal.aborted, false);
  f.state.draining = true;
  await a.call('session-a', { op: 'plugin-action-cancel', requestId: 'first' });
  await assert.rejects(first);
  f.state.draining = false;
  const second = complete('second');
  await reached(2);
  a.close();
  await assert.rejects(second);
  assert.equal(f.calls[1]!.signal.aborted, true);
});

test('settings stay inside the plugin that declares them and follow the approved fields', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const settings = (operation: string, extra: Record<string, unknown> = {}) => a.call(null, { op: 'plugin-settings', instanceId: 'plugin-a', operation, ...extra }) as Promise<{ state?: { value: unknown }; errorCode?: string }>;
  assert.deepEqual((await settings('get')).state?.value, { color: 'red' });
  assert.deepEqual((await settings('update', { patch: { color: 'blue' } })).state?.value, { color: 'blue' });
  assert.ok((await settings('update', { patch: { color: 'far too long' } })).errorCode);
  assert.ok((await settings('update', { patch: { other: 1 } })).errorCode);
  await assert.rejects(a.call(null, { op: 'plugin-settings', instanceId: 'plugin-c', operation: 'get' }), /MCP_APP_SOURCE_UNAVAILABLE/);
  await assert.rejects(settings('list'), /MCP_APP_INVALID_REQUEST/);
  const page = await a.openPage('session-a', 'plugin-b');
  await page.tool(5, 'cindy.ui.settings', { operation: 'update', patch: { color: 'green' } });
  assert.match(JSON.stringify(await page.reply(5)), /green/);
  assert.deepEqual([...f.saved], [['plugin-a', { color: 'blue' }], ['plugin-b', { color: 'green' }]]);
  f.state.draining = true;
  await assert.rejects(settings('reset'), /MCP_APP_HOST_BUSY/);
  assert.deepEqual(f.saved.get('plugin-a'), { color: 'blue' });
  f.state.draining = false;
  assert.deepEqual((await settings('reset')).state?.value, { color: 'red' });
});

test('a draft is passed on only from the composer window of the current account', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const side = f.openWindow(true);
  const draft = (dataOwnerId = 'owner', draftText = 'hello') => ({ op: 'composer-snapshot', subscriptionId: '5f0c1e52-6d0a-4a5b-9a53-0a4a1f6f7a10',
    ownerStamp: { dataOwnerId, ownerGeneration: 1 }, snapshot: { draftText, draftRevision: 1, attachments: [], contextTokens: 0,
      runtimeConfig: { agentKind: 'claude', model: 'm', effort: null, fastMode: false, permissionMode: 'ask' } } });
  await a.call('session-a', draft());
  assert.equal(f.drafts[0]!.snapshot.draftText, 'hello');
  assert.equal(f.drafts[0]!.stillCurrent(), true);
  await a.call('session-a', draft('owner', 'newer'));
  assert.equal(f.drafts[0]!.stillCurrent(), false, 'a newer draft replaces the former one');
  await a.call('session-a', draft('former'));
  await assert.rejects(side.call('session-a', draft()), /MCP_APP_INVALID_REQUEST/);
  await assert.rejects(a.call('session-x', draft()), /MCP_APP_SESSION_UNAVAILABLE/);
  assert.equal(f.drafts.length, 2);
  a.close();
  assert.equal(f.drafts[1]!.stillCurrent(), false);
});

test('a dragged file reaches only the composer of the window and session it came from', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const b = f.openWindow();
  await b.call(null, { op: 'window-state' });
  const { viewId } = await a.openCard('session-a', 'card-a');
  const card = await a.connectView('session-a', viewId);
  await card.receive(message => message.method === 'ui/notifications/tool-result');
  let request = 1;
  const drag = async () => {
    await card.message({ id: ++request, method: 'cindy/composer-attachment/drag-ticket', params: { uri: 'library:note.txt', name: 'note.txt' } });
    return { op: 'redeem-drag', ticket: (await card.reply(request)).result!.ticket! };
  };
  await assert.rejects(b.call('session-a', await drag()), /MCP_APP_COMPOSER_DRAG_INVALID/);
  await assert.rejects(a.call('session-b', await drag()), /MCP_APP_COMPOSER_DRAG_INVALID/);
  const held = await drag();
  f.state.draining = true;
  await assert.rejects(a.call('session-a', held), /MCP_APP_HOST_BUSY/);
  f.state.draining = false;
  assert.deepEqual([f.staged.size, a.sent, b.sent], [0, [], []]);

  const redeemed = a.call('session-a', held);
  const asked = await a.action();
  assert.deepEqual([asked.kind, asked.sessionId, asked.viewId], ['contains', 'session-a', viewId]);
  await a.call(null, { op: 'host-result', requestId: asked.requestId, result: false });
  const added = await a.action(2);
  const file = [...f.staged.keys()][0]!;
  assert.deepEqual([added.kind, added.sessionId, added.viewId, (added.attachment as { path: string }).path], ['attachment', 'session-a', viewId, file]);
  assert.equal(f.staged.get(file), 'plugin-a:library:note.txt');
  await assert.rejects(b.call(null, { op: 'host-result', requestId: added.requestId, result: true }), /MCP_APP_ACTION_UNAVAILABLE/);
  await a.call(null, { op: 'host-result', requestId: added.requestId, result: true });
  assert.deepEqual(await redeemed, {});
  await assert.rejects(a.call('session-a', held), /MCP_APP_COMPOSER_DRAG_INVALID/, 'a ticket counts once');

  const refused = a.call('session-a', await drag());
  await a.call(null, { op: 'host-result', requestId: (await a.action(3)).requestId, result: false });
  await a.call(null, { op: 'host-result', requestId: (await a.action(4)).requestId, error: 'MCP_APP_ACTION_UNAVAILABLE' });
  await assert.rejects(refused, /MCP_APP_ACTION_UNAVAILABLE/);
  assert.deepEqual([...f.staged.keys()], [file], 'a file that never reached the composer is removed');
  const side = f.openWindow(true);
  const sideCard = await side.connectView('session-a', (await side.openCard('session-a', 'card-a')).viewId);
  await sideCard.receive(message => message.method === 'ui/notifications/tool-result');
  await sideCard.message({ id: 2, method: 'cindy/composer-attachment/drag-ticket', params: { uri: 'library:note.txt', name: 'note.txt' } });
  assert.ok((await sideCard.reply(2)).error, 'the side window has no composer');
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

const seconds = (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return (count: number) => { for (let second = 0; second < count; second += 1) t.mock.timers.tick(1_000); };
};

test('the time a window has to answer stands still during a hold', async t => {
  const f = fixture(t);
  const a = f.openWindow();
  const page = await a.openPage('session-a', 'plugin-a');
  const pass = seconds(t);
  const opened = async (id: number) => (await page.reply(id)).result?.content?.map(item => JSON.parse(item.text));
  const answer = async (count: number) => a.call(null, { op: 'host-result', requestId: (await a.action(count)).requestId, result: { opened: count } });

  await page.tool(5, 'cindy.ui.open', { viewId: 'page' });
  await a.action();
  pass(20);
  Object.assign(f.state, { held: true, generation: 1 });
  pass(10 * 60);
  f.state.held = false;
  pass(8);
  await answer(1);
  assert.deepEqual(await opened(5), [{ opened: 1 }], 'an answer given during a long hold arrives');

  await page.tool(6, 'cindy.ui.open', { viewId: 'page' });
  await a.action(2);
  pass(29);
  f.state.generation = 2;
  pass(4);
  await answer(2);
  assert.deepEqual(await opened(6), [{ opened: 2 }], 'a hold between two checks leaves the window time to send its answer again');

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-window-hold-save-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const saving = f.apps.downloadFile({ caller: 'window:1', signal: new AbortController().signal, assertCurrent: async () => {},
    readGranted: async () => assert.fail('inline content needs no file read'),
    content: { type: 'resource', resource: { uri: 'file:///folder/report.txt', text: 'saved text' } } });
  const { requestId } = await a.action(3);
  Object.assign(f.state, { held: true, generation: 3 });
  pass(20 * 60);
  f.state.held = false;
  pass(8);
  await a.call(null, { op: 'save-result', requestId, path: path.join(root, 'report.txt') });
  assert.deepEqual(await saving, {});
  assert.equal(await fs.readFile(path.join(root, 'report.txt'), 'utf8'), 'saved text');

  await page.tool(7, 'cindy.ui.open', { viewId: 'page' });
  await a.action(4);
  Object.assign(f.state, { held: true, generation: 4 });
  pass(60);
  f.state.held = false;
  pass(31);
  assert.match(JSON.stringify(await page.reply(7)), /MCP_APP_ACTION_TIMEOUT/, 'a window that never answers still ends the request');
  t.mock.timers.reset();
});

test('a hold never keeps a request open for a window that is gone or a page that gave up', async t => {
  const pass = seconds(t);
  const ask = (actions: ReturnType<typeof createPluginUiActions>) => {
    const stop = new AbortController();
    let close!: () => void;
    const settled = { value: undefined as unknown };
    const done = actions.request({ caller: 'window:1', send() {}, onClosed(closed) { close = closed; return () => {}; } }, { kind: 'open' }, stop.signal)
      .catch((error: Error) => { settled.value = error.message; });
    return { close, stop, settled, done };
  };
  const held = createPluginUiActions({ held: () => true, generation: () => 1 });
  const closed = ask(held);
  const stopped = ask(held);
  pass(60 * 60);
  assert.deepEqual([closed.settled.value, stopped.settled.value], [undefined, undefined]);
  closed.close();
  stopped.stop.abort();
  await Promise.all([closed.done, stopped.done]);
  assert.deepEqual([closed.settled.value, stopped.settled.value], ['MCP_APP_ACTION_CANCELLED', 'MCP_APP_ACTION_CANCELLED']);

  const desktop = ask(createPluginUiActions());
  pass(29);
  await Promise.resolve();
  assert.equal(desktop.settled.value, undefined);
  pass(1);
  await desktop.done;
  assert.equal(desktop.settled.value, 'MCP_APP_ACTION_TIMEOUT', 'without a Host the 30 seconds are unchanged');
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

test('viewer-side open-resource runs on a remote task without touching a local session of the same id, rejects other remote ops, and invalidates on disconnect or account switch', async t => {
  const localLookups: string[] = [];
  const remoteInvokes: Array<{ peer: string; channel: string; args: unknown[]; noResultCache?: boolean }> = [];
  let targetOnline = true;
  let closeEpoch = 1;
  let bumpCloseEpochInFlight = false;
  let linkCurrent = true;
  let canUseDeviceLink = true;
  let remoteRow: Record<string, unknown> | null = { id: 'session-a', status: 'active', remoteHostId: null };
  const link = {
    isRemotePluginTargetAvailable: (deviceId: string) => targetOnline && deviceId === 'device-b',
    getRemoteLinkCloseEpoch: () => closeEpoch,
    invokeRemoteWorker: async (peer: string, channel: string, args: unknown[], assertRequestCurrent?: () => void, noResultCache?: boolean) => {
      assertRequestCurrent?.();
      remoteInvokes.push({ peer, channel, args, noResultCache });
      if (bumpCloseEpochInFlight) {
        bumpCloseEpochInFlight = false;
        closeEpoch += 1;
      }
      return { ok: true, result: remoteRow };
    },
  };
  const remote = createHostRemotePluginUi({
    link: () => link,
    canUseDeviceLink: () => canUseDeviceLink,
    isCurrent: () => linkCurrent,
  });
  const f = fixture(t, { remote, onAssertSession: id => localLookups.push(id) });
  const a = f.openWindow();

  const opened = await a.call('session-a', {
    op: 'open-resource',
    openId: 'remote-open-1',
    source: { instanceId: 'plugin-a', viewId: 'remote-pop' },
    deviceId: 'device-b',
  }) as { viewId: string; html: string };
  assert.ok(opened.viewId);
  assert.deepEqual(localLookups, []);
  assert.ok(remoteInvokes.length >= 1);
  for (const invoke of remoteInvokes) {
    assert.deepEqual(invoke, { peer: 'device-b', channel: 'local-db:sessions:get', args: ['session-a'], noResultCache: true });
  }

  const page = await a.connectView('session-a', opened.viewId);
  await page.tool(2, 'open', { probe: 'remote-ok' });
  const firstReply = await page.reply(2);
  assert.equal(firstReply.result?.isError, undefined);
  assert.equal(firstReply.result?.content?.[0]?.text, 'plugin-a');
  assert.deepEqual(localLookups, []);

  for (const input of [
    { op: 'open', clientId: 'card-a', openId: 'bad-1', deviceId: 'device-b' },
    { op: 'open-session', openId: 'bad-2', deviceId: 'device-b' },
    { op: 'plugin-action', instanceId: 'plugin-a', id: 'pick', deviceId: 'device-b' },
    { op: 'plugin-settings', instanceId: 'plugin-a', operation: 'get', deviceId: 'device-b' },
    { op: 'context', viewId: opened.viewId, context: {}, deviceId: 'device-b' },
    { op: 'teardown', viewId: opened.viewId, deviceId: 'device-b' },
    { op: 'open-resource', openId: 'bad-type', source: { instanceId: 'plugin-a', viewId: 'remote-pop' }, deviceId: 42 },
  ]) {
    await assert.rejects(a.call('session-a', input), /MCP_APP_REMOTE_DEVICE_UNSUPPORTED/);
  }

  await assert.rejects(a.call('session-a', {
    op: 'open-resource', openId: 'undeclared', source: { instanceId: 'plugin-a', viewId: 'page' }, deviceId: 'device-b',
  }), /MCP_APP_SOURCE_UNAVAILABLE/);
  await assert.rejects(a.call('session-a', {
    op: 'open-resource', openId: 'shared-peer', source: { instanceId: 'plugin-a', viewId: 'remote-pop' }, deviceId: sharedTaskHostPeer('shared', 'host'),
  }), /MCP_APP_OWNER_ONLY/);

  remoteRow = { id: 'session-a', status: 'active', remoteHostId: 'ssh-host' };
  await assert.rejects(a.call('session-a', {
    op: 'open-resource', openId: 'ssh-task', source: { instanceId: 'plugin-a', viewId: 'remote-pop' }, deviceId: 'device-b',
  }), /MCP_APP_SESSION_UNAVAILABLE/);
  remoteRow = null;
  await assert.rejects(a.call('session-a', {
    op: 'open-resource', openId: 'missing-task', source: { instanceId: 'plugin-a', viewId: 'remote-pop' }, deviceId: 'device-b',
  }), /MCP_APP_SESSION_UNAVAILABLE/);
  remoteRow = { id: 'session-a', status: 'deleted', remoteHostId: null };
  await assert.rejects(a.call('session-a', {
    op: 'open-resource', openId: 'deleted-task', source: { instanceId: 'plugin-a', viewId: 'remote-pop' }, deviceId: 'device-b',
  }), /MCP_APP_SESSION_UNAVAILABLE/);
  remoteRow = { id: 'session-a', status: 'active', remoteHostId: null };

  const callsBeforeDisconnect = f.calls.length;
  bumpCloseEpochInFlight = true;
  await assert.rejects(a.call('session-a', {
    op: 'open-resource', openId: 'in-flight-close-epoch', source: { instanceId: 'plugin-a', viewId: 'remote-pop' }, deviceId: 'device-b',
  }), /MCP_APP_SESSION_UNAVAILABLE/);

  targetOnline = false;
  closeEpoch += 1;
  await page.tool(3, 'open', { probe: 'after-disconnect' });
  await assert.rejects(page.reply(3), /MCP_APP_(?:SESSION|VIEW)_UNAVAILABLE/);
  assert.equal(f.calls.length, callsBeforeDisconnect);
  await assert.rejects(a.call('session-a', {
    op: 'open-resource', openId: 'after-disconnect', source: { instanceId: 'plugin-a', viewId: 'remote-pop' }, deviceId: 'device-b',
  }), /MCP_APP_SESSION_UNAVAILABLE/);

  targetOnline = true;
  const second = await a.call('session-a', {
    op: 'open-resource', openId: 'remote-open-2', source: { instanceId: 'plugin-a', viewId: 'remote-pop' }, deviceId: 'device-b',
  }) as { viewId: string };
  const secondPage = await a.connectView('session-a', second.viewId);
  linkCurrent = false;
  canUseDeviceLink = false;
  await secondPage.tool(4, 'open', { probe: 'after-account-switch' });
  await assert.rejects(secondPage.reply(4), /MCP_APP_(?:SESSION|VIEW)_UNAVAILABLE/);
  assert.equal(f.calls.length, callsBeforeDisconnect);
  await assert.rejects(a.call('session-a', {
    op: 'open-resource', openId: 'after-account-switch', source: { instanceId: 'plugin-a', viewId: 'remote-pop' }, deviceId: 'device-b',
  }), /MCP_APP_SESSION_UNAVAILABLE/);

  const unconfigured = fixture(t);
  const w = unconfigured.openWindow();
  await assert.rejects(w.call('session-a', {
    op: 'open-resource', openId: 'no-remote', source: { instanceId: 'plugin-a', viewId: 'remote-pop' }, deviceId: 'device-b',
  }), /MCP_APP_REMOTE_DEVICE_UNSUPPORTED/);
});
