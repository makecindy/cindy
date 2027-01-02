import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { saveAppDownload } from '../downloadFile.js';
import { createHash } from 'node:crypto';
import { createAppMessageSender } from '../messageSender.js';
import { queuedAppMessageGuard } from '../message.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import type { McpAppsHostDeps } from '../host.js';
import { GhostPickSlot } from '../../cindy-brain/pickSlot.js';
import { buildRangedMediaResponse } from '../../cindy-media/rangeResponse.js';
import { GhostPipeDispatcher } from '../../cindy-brain/pipeDispatcher.js';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { JSONRPCMessage, Notification } from '@modelcontextprotocol/sdk/types.js';
import type { McpAppRecord } from '../../../shared/mcpApps.js';
import {
  chooseMcpAppSuspendedSave, decideMcpAppRetention, decideMcpAppRetainedClose, decideMcpAppViewSlot, finishMcpAppRetention,
  type McpAppRetentionEntry,
} from '../../../shared/mcpAppRetention.js';
import { AppConnection, type AppServerConfig } from '../connection.js';
import { McpAppsHost, appServerRevision } from '../host.js';
import { handleMcpAppFrameOperation, handleMcpAppOperation } from '../operations.js';
import { createMcpAppsRuntime } from '../runtimeCore.js';
import { OwnerScopedAppResourceCache } from '../appResourceCache.js';

const hosts: McpAppsHost[] = [];

it.each([true, false])('enforces plugin CSP subset and revokes opened Views (declared=%s)', async declared => {
  const config: AppServerConfig = { id: 'plugin_fixture', url: '', transport: 'in-process', plugin: {
    instance: 'fixture', revision: 'one', packageSha256: 'hash', directory: '/fixture',
    title: 'Fixture', trust: 'unverified', assetPage: () => undefined, browserFeatures: () => undefined, domains: ['https://allowed.example'],
    assertCurrent() {}, createTransport() { throw new Error('unused transport'); },
  } };
  const connection = new AppConnection(config);
  vi.spyOn(connection, 'getClient').mockResolvedValue({ getServerCapabilities: () => ({}) } as never);
  vi.spyOn(connection, 'tools').mockResolvedValue([tool]);
  vi.spyOn(connection, 'resource').mockResolvedValue({ result: { contents: [{
    uri: 'ui://form', mimeType: 'text/html;profile=mcp-app', text: '<html>fixture</html>',
    _meta: { ui: { csp: { connectDomains: [declared ? 'https://allowed.example' : 'https://blocked.example'] } } },
  }] } });
  const owner = {};
  const disposeDocument = vi.fn();
  const host = new McpAppsHost({
    localPluginEnvironment: () => undefined,
    owner: () => owner, config: () => config, connection: () => connection, disposeDocument,
    readCard: async () => ({ version: 1, serverId: config.id, serverRevision: appServerRevision(config), resourceUri: 'ui://form', tool, arguments: {}, result: { content: [] } }),
    writeCard: async () => {}, authorizeTool: async () => {}, sendMessage: async () => {},
  });
  hosts.push(host);
  if (!declared) await expect(host.open('renderer:1', 'task', 'card', {})).rejects.toThrow('MCP_PLUGIN_CSP_DOMAIN_NOT_DECLARED');
  else {
    const document = await host.open('renderer:1', 'task', 'card', {});
    const dispatch = (message: JSONRPCMessage) => host.dispatch('renderer:1', 'task', document.viewId, message);
    await dispatch({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {
      protocolVersion: '2026-01-26', appInfo: { name: 'Fixture', version: '1' }, appCapabilities: {},
    } });
    await vi.waitFor(async () => {
      const events = await host.poll('renderer:1', 'task', document.viewId, 0);
      expect(events.map(event => event.message)).toContainEqual(expect.objectContaining({ id: 1, result: expect.anything() }));
    }, { interval: 1 });
    await dispatch({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
    const released = deferred<void>();
    const teardown = vi.spyOn(AppBridge.prototype, 'teardownResource').mockImplementation(async () => {
      await released.promise;
      return {};
    });
    const exited = deferred<void>();
    const originalClose = connection.close.bind(connection);
    const close = vi.spyOn(connection, 'close').mockImplementation(async () => { await exited.promise; await originalClose(); });
    const disabled = host.revokePluginServers(new Set([config.id]));
    const waiting = host.revokePluginConnections('fixture');
    exited.resolve();
    await close.mock.results[0].value;
    let stopped = false;
    const afterExit = host.revokePluginConnections('fixture').then(() => { stopped = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    const stoppedBeforeTeardown = stopped;
    released.resolve();
    await Promise.all([disabled, waiting, afterExit]);
    expect(teardown).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(stoppedBeforeTeardown).toBe(false);
    expect(disposeDocument).toHaveBeenCalledExactlyOnceWith(document.viewId, 'MCP_PLUGIN_UNAVAILABLE');
    await expect(host.poll('renderer:1', 'task', document.viewId, 0)).rejects.toThrow();
    expect(connection.isClosed).toBe(true);
  }
});
it('reuses prepared resources for a version and owner, then invalidates both boundaries', async () => {
  let owner = {};
  const config: AppServerConfig = { id: 'cached-plugin', url: '', transport: 'in-process', plugin: {
    instance: 'cached', revision: 'one', packageSha256: 'hash-one', directory: '/fixture', title: 'Fixture',
    trust: 'unverified', assetPage: () => undefined, browserFeatures: () => undefined, domains: [], assertCurrent() {}, createTransport() { throw new Error('unused'); },
  } };
  const tool = { name: 'form', inputSchema: { type: 'object' as const }, _meta: { ui: { resourceUri: 'ui://form' } } };
  const record = () => ({ version: 1 as const, serverId: config.id, serverRevision: appServerRevision(config), resourceUri: 'ui://form', tool, arguments: {}, result: { content: [] } });
  const resource = vi.fn(async () => ({ result: { contents: [{ uri: 'ui://form', mimeType: 'text/html;profile=mcp-app', text: '<p>cached</p>' }] } }));
  const connection = { config, getClient: async () => ({ getServerCapabilities: () => ({}) }), tools: async () => [tool], resource,
    listen: () => () => {}, close: async () => {} } as unknown as AppConnection;
  const host = new McpAppsHost({
    localPluginEnvironment: () => undefined,
    owner: () => owner, config: () => config, connection: () => connection,
    readCard: async () => record(), writeCard: async () => {}, authorizeTool: async () => {}, sendMessage: async () => {} });
  hosts.push(host);
  await host.open('renderer:cache', 'task', 'card-one', {});
  await host.open('renderer:cache', 'task', 'card-two', {});
  expect(resource).toHaveBeenCalledOnce();
  config.plugin!.revision = 'two'; config.plugin!.packageSha256 = 'hash-two';
  await host.open('renderer:cache', 'task', 'card-three', {});
  expect(resource).toHaveBeenCalledTimes(2);
  owner = {};
  await host.open('renderer:cache', 'task', 'card-four', {});
  expect(resource).toHaveBeenCalledTimes(3);
});

it('bounds owner-scoped prepared resource cache entries and bytes', () => {
  const cache = new OwnerScopedAppResourceCache<{ html: string }>(2, 10);
  const first = {}, second = {};
  cache.set(first, 'long-key', { html: '1' }); cache.set(first, 'other-key', { html: '2' });
  expect(cache.get(first, 'long-key')).toBeUndefined();
  expect(cache.get(first, 'other-key')).toBeDefined();
  cache.set(second, 'a', { html: '1234' });
  expect(cache.get(second, 'a')).toBeDefined();
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(hosts.splice(0).map((host) => host.reset()));
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const marker = 'private-upstream-result';
const tool = {
  name: 'form',
  description: marker,
  inputSchema: { type: 'object' as const },
  _meta: { ui: { resourceUri: 'ui://form' } },
};
const requests = [
  [
    'tools/call',
    { name: tool.name, arguments: {} },
    'callTool',
    { content: [{ type: 'text', text: marker }] },
  ],
  ['tools/list', {}, 'tools', [tool]],
  [
    'resources/read',
    { uri: 'data://private' },
    'readResource',
    { contents: [{ uri: 'data://private', text: marker }] },
  ],
  ['resources/list', {}, 'listResources', { resources: [{ name: marker, uri: 'data://private' }] }],
  [
    'resources/templates/list',
    {},
    'listResourceTemplates',
    { resourceTemplates: [{ name: marker, uriTemplate: 'data://{id}' }] },
  ],
  ['prompts/list', {}, 'listPrompts', { prompts: [{ name: marker }] }],
] as const;

async function fixture(caller = 'renderer:1', plugin = false, html = '<p>Form</p>', options: {
  uninitialized?: boolean;
  retentionV2?: boolean;
  downloadFile?: McpAppsHostDeps['downloadFile'];
  disposeDocument?: McpAppsHostDeps['disposeDocument'];
  peerPluginInstances?: string[];
  customMcpPeer?: boolean;
  viewState?: McpAppsHostDeps['viewState'];
  localPluginEnvironment?: McpAppsHostDeps['localPluginEnvironment'];
  pendingTool?: boolean;
  sendMessage?: McpAppsHostDeps['sendMessage'];
  attachments?: boolean;
  composer?: boolean;
  composerDrag?: boolean;
  composerCaller?: McpAppsHostDeps['composerCaller'];
  hasComposerAttachment?: McpAppsHostDeps['hasComposerAttachment'];
  sendComposerAttachment?: McpAppsHostDeps['sendComposerAttachment'];
  pluginFileSize?: number;
  pluginFileMimeType?: string;
  pluginFileBody?: BodyInit;
} = {}) {
  let owner = {};
  let enabled = true;
  let visible = true;
  const config: AppServerConfig = { id: 'example', url: 'https://mcp.example.invalid', transport: 'http',
    ...(plugin ? { plugin: { instance: 'fixture', revision: 'one', packageSha256: 'hash', directory: '/fixture', title: 'Fixture',
      trust: 'unverified', assetPage: () => undefined, browserFeatures: () => undefined, domains: [], assertCurrent() {}, createTransport() { throw new Error('unused'); } } } : {}),
  };
  const card: McpAppRecord = {
    version: 1,
    serverId: config.id,
    serverRevision: appServerRevision(config),
    resourceUri: 'ui://form',
    tool,
    arguments: {},
  };
  if (options.attachments) card.tool = { ...tool, _meta: { ...tool._meta, 'cindy/attachments': [{ type: 'resource_link', uri: 'library:fixture.txt', name: 'fixture' }] } };
  const methods = {
    callTool: vi.fn(),
    tools: vi.fn(async () => [tool]),
    readResource: vi.fn(),
    listResources: vi.fn(),
    listResourceTemplates: vi.fn(),
    listPrompts: vi.fn(),
  };
  let notify!: (message: Notification) => void;
  const connectionStub = {
    config,
    getClient: async () => ({
      ...methods,
      getServerCapabilities: () => ({ tools: {}, resources: {}, prompts: {} }),
    }),
    tools: methods.tools,
    resource: async () => ({
      result: {
        contents: [
          { uri: card.resourceUri, mimeType: 'text/html;profile=mcp-app', text: html },
        ],
      },
    }),
    listen: (listener: typeof notify) => {
      notify = listener;
      return () => {};
    },
    close: vi.fn(async () => {}),
  };
  const connection = connectionStub as unknown as AppConnection;
  const peerConnections = new Map((options.peerPluginInstances ?? []).map(instance => {
    if (!config.plugin) throw new Error('Expected plugin config');
    const peerConfig = { ...config, id: 'plugin-' + instance, plugin: { ...config.plugin, instance } };
    return [peerConfig.id, { ...connectionStub, config: peerConfig } as unknown as AppConnection] as const;
  }));
  if (options.customMcpPeer) {
    const custom = { ...config, id: 'custom-mcp', plugin: undefined };
    peerConnections.set(custom.id, { ...connectionStub, config: custom } as unknown as AppConnection);
  }
  const outgoing: JSONRPCMessage[] = [];
  const connect = AppBridge.prototype.connect;
  vi.spyOn(AppBridge.prototype, 'connect').mockImplementation(function (
    this: AppBridge,
    transport,
  ) {
    const send = transport.send.bind(transport);
    transport.send = async (message, options) => {
      outgoing.push(message);
      await send(message, options);
    };
    return connect.call(this, transport);
  });
  vi.spyOn(AppBridge.prototype, 'teardownResource').mockResolvedValue({});
  const authorizeTool = vi.fn<import('../host.js').McpAppsHostDeps['authorizeTool']>(async () => {});
  const readCard = vi.fn(async () => {
    if (!visible) throw new Error('MCP_APP_CARD_UNAVAILABLE');
    return card;
  });
  const host = new McpAppsHost({
    retentionV2: options.retentionV2,
    owner: () => owner,
    config: id => enabled ? peerConnections.get(id)?.config ?? (id === config.id ? config : undefined) : undefined,
    readCard,
    writeCard: async () => {},
    authorizeTool,
    sendMessage: options.sendMessage ?? (async () => {}),
    ...(options.attachments || options.composer ? {
      pluginFiles: {
        describe: async () => ({ mimeType: options.pluginFileMimeType ?? 'text/plain', size: options.pluginFileSize ?? 1 }),
        read: async () => new Response(options.pluginFileBody ?? 'x', {
          headers: options.pluginFileSize === undefined ? undefined : { 'content-length': String(options.pluginFileSize) },
        }),
      },
    } : {}),
    composerDrag: options.composerDrag ? () => true : undefined,
    composerCaller: options.composerCaller,
    localPluginEnvironment: caller => options.localPluginEnvironment?.(caller),
    viewState: options.viewState,
    disposeDocument: options.disposeDocument,
    downloadFile: options.downloadFile,
    hasComposerAttachment: options.hasComposerAttachment,
    ...(options.sendComposerAttachment ? { sendComposerAttachment: options.sendComposerAttachment } : {}),
    connection: current => peerConnections.get(current.id) ?? connection,
  });
  hosts.push(host);
  if (options.pendingTool) card.connectionId = host.registerConnection(connection);
  const document = await host.open(caller, 'task', 'card', {});
  const dispatch = (message: JSONRPCMessage) =>
    host.dispatch(caller, 'task', document.viewId, message);
  if (!options.uninitialized) {
    await dispatch({
      jsonrpc: '2.0',
      id: 1,
      method: 'ui/initialize',
      params: {
        protocolVersion: '2026-01-26',
        appInfo: { name: 'Authorization fixture', version: '1' },
        appCapabilities: {},
      },
    });
    await vi.waitFor(
      () =>
        expect(outgoing).toContainEqual(expect.objectContaining({ id: 1, result: expect.anything() })),
      { interval: 1 },
    );
    await dispatch({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
    await vi.waitFor(
      () =>
        expect(outgoing).toContainEqual(
          expect.objectContaining({ method: 'ui/notifications/tool-input' }),
        ),
      { interval: 1 },
    );
    outgoing.length = 0;
  }
  return {
    host,
    document,
    viewId: document.viewId,
    peerConfigs: [...peerConnections.values()].map(peer => peer.config),
    readCard,
    poll: (after: number) => host.poll(caller, 'task', document.viewId, after),
    notify: () => notify({ method: 'notifications/tools/list_changed' }),
    methods,
    outgoing,
    dispatch,
    config,
    authorizeTool,
    revoke(kind: 'card' | 'owner' | 'server' | 'config') {
      if (kind === 'card') visible = false;
      if (kind === 'owner') owner = {};
      if (kind === 'server') enabled = false;
      if (kind === 'config') config.url = 'https://changed.example.invalid';
    },
  };
}

it.each(['temporary task read error', 'owner revoked'] as const)(
  'settles a committed download after %s without repeating the save',
  async mode => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-app-download-result-'));
    const destination = path.join(dir, 'report.txt');
    const showSaveDialog = vi.fn(async () => destination);
    try {
      const downloadFile: NonNullable<McpAppsHostDeps['downloadFile']> = async input => {
        const result = await saveAppDownload({ ...input, showSaveDialog });
        if (mode === 'owner revoked') f.revoke('owner');
        else f.readCard.mockRejectedValue(new Error('Task temporarily unavailable'));
        return result;
      };
      const f = await fixture('renderer:1', true, undefined, { downloadFile });
      await f.dispatch({ jsonrpc: '2.0', id: 2, method: 'ui/download-file', params: { contents: [
        { type: 'resource', resource: { uri: 'file:///report.txt', text: 'saved text' } },
      ] } });
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining(mode === 'owner revoked'
        ? { id: 2, error: expect.objectContaining({ message: 'MCP_APP_VIEW_UNAVAILABLE' }) }
        : { id: 2, result: {} })));
      expect(showSaveDialog).toHaveBeenCalledOnce();
      expect(await fs.readFile(destination, 'utf8')).toBe('saved text');
      expect(await fs.readdir(dir)).toEqual(['report.txt']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
);

describe('MCP App upstream result authorization', () => {
  it.each([
    ['local plugin', 'renderer:1', true, true],
    ['custom MCP', 'renderer:1', false, false],
    ['remote plugin', 'device:peer', true, false],
  ] as const)('exposes owning window facts only when supported: %s', async (_case, caller, plugin, supported) => {
    let focused = false;
    const listeners = new Set<() => void>();
    const environment = vi.fn(() => ({
      read: () => ({ region: 'global' as const, window: { visible: true, focused } }),
      subscribe(changed: () => void) { listeners.add(changed); return () => { listeners.delete(changed); }; },
    }));
    const f = await fixture(caller, plugin, '<p>Window state</p>', {
      uninitialized: true, localPluginEnvironment: environment,
    });
    focused = true;
    for (const changed of listeners) changed();
    const spoof = { cindy: { region: 'cn', window: { visible: false, focused: false } } };
    f.host.context(caller, 'task', f.viewId, spoof);
    await f.dispatch({ jsonrpc: '2.0', id: 1, method: 'ui/initialize',
      params: { protocolVersion: '2026-01-26', appInfo: { name: 'Probe', version: '1' }, appCapabilities: {} } });
    const events = await f.poll(0);
    const reply = events.find(e => e.message && 'id' in e.message && e.message.id === 1)?.message;
    if (!reply || !('result' in reply)) throw new Error('Missing initialize result');
    const initial = reply.result.hostContext as { cindy?: unknown };
    if (!supported) {
      expect(initial.cindy).toBeUndefined();
      expect(environment).not.toHaveBeenCalled();
      return;
    }
    expect(initial.cindy).toEqual({ region: 'global', window: { visible: true, focused: true } });
    await f.dispatch({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
    for (const next of [false, true]) {
      f.outgoing.length = 0;
      focused = next;
      for (const changed of listeners) changed();
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({
        method: 'ui/notifications/host-context-changed',
        params: expect.objectContaining({ cindy: { region: 'global', window: { visible: true, focused: next } } }),
      })));
    }
    await f.host.releaseCaller(caller);
    expect(listeners.size).toBe(0);
  });

  it('advertises composer attachments only to a local App View', async () => {
    const sendComposerAttachment = vi.fn(async () => {});
    const local = await fixture('renderer:1', true, '<p>Composer</p>', {
      composer: true,
      sendComposerAttachment,
    });
    const localInit = (await local.poll(0)).find(event => event.message && 'id' in event.message && event.message.id === 1)?.message;
    expect(localInit && 'result' in localInit ? (localInit.result as { hostCapabilities?: { experimental?: Record<string, unknown> } }).hostCapabilities?.experimental?.['cindy/composer-attachment'] : undefined)
      .toEqual({ version: 1, maxBytes: 64 * 1024 * 1024 });

    const custom = await fixture('renderer:custom', false, '<p>Composer</p>', {
      composer: true,
      attachments: true,
      sendComposerAttachment,
    });
    custom.methods.readResource.mockResolvedValue({ contents: [{ uri: 'library:fixture.txt', mimeType: 'text/plain', text: 'x' }] });
    const customInit = (await custom.poll(0)).find(event => event.message && 'id' in event.message && event.message.id === 1)?.message;
    expect(customInit && 'result' in customInit ? (customInit.result as { hostCapabilities?: { experimental?: Record<string, unknown> } }).hostCapabilities?.experimental?.['cindy/composer-attachment'] : undefined)
      .toEqual({ version: 1, maxBytes: 64 * 1024 * 1024 });
    await custom.dispatch({ jsonrpc: '2.0', id: 2, method: 'cindy/composer-attachment/add',
      params: { uri: 'library:fixture.txt', name: 'custom.txt', requestId: 'custom-1' } });
    await vi.waitFor(() => expect(custom.outgoing).toContainEqual(expect.objectContaining({ id: 2, result: {} })));

    const remote = await fixture('device:phone', true, '<p>Composer</p>', {
      composer: true,
      sendComposerAttachment,
    });
    const remoteInit = (await remote.poll(0)).find(event => event.message && 'id' in event.message && event.message.id === 1)?.message;
    expect(remoteInit && 'result' in remoteInit ? (remoteInit.result as { hostCapabilities?: { experimental?: Record<string, unknown> } }).hostCapabilities?.experimental?.['cindy/composer-attachment'] : undefined)
      .toBeUndefined();
  });

  it('withholds composer attachments from a window without a task composer', async () => {
    const sendComposerAttachment = vi.fn(async () => {});
    const sidebar = await fixture('renderer:sidebar', true, '<p>Composer</p>', {
      attachments: true,
      composerDrag: true,
      composerCaller: caller => caller !== 'renderer:sidebar',
      sendComposerAttachment,
    });
    const init = (await sidebar.poll(0)).find(event => event.message && 'id' in event.message && event.message.id === 1)?.message;
    expect(init && 'result' in init ? (init.result as { hostCapabilities?: { experimental?: Record<string, unknown> } }).hostCapabilities?.experimental?.['cindy/composer-attachment'] : undefined)
      .toBeUndefined();
    await sidebar.dispatch({ jsonrpc: '2.0', id: 2, method: 'cindy/composer-attachment/add',
      params: { uri: 'library:fixture.txt', name: 'fixture.txt', requestId: 'sidebar-1' } });
    await vi.waitFor(() => expect(sidebar.outgoing).toContainEqual(expect.objectContaining({ id: 2, error: expect.anything() })));
    expect(sendComposerAttachment).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps only the newest resource grants per View (plugin: %s)', async plugin => {
    const sendComposerAttachment = vi.fn(async () => {});
    const f = await fixture('renderer:1', plugin, '<p>Composer</p>', { composer: true, sendComposerAttachment });
    const uri = (index: number) => `report://${index}.txt`;
    f.methods.callTool.mockResolvedValueOnce({
      content: Array.from({ length: 257 }, (_, index) => ({ type: 'resource_link', uri: uri(index), name: `r${index}` })),
    });
    await f.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool.name, arguments: {} } });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2, result: expect.anything() })));
    f.methods.readResource.mockResolvedValue({ contents: [{ uri: uri(256), mimeType: 'text/plain', text: 'x' }] });
    await f.dispatch({ jsonrpc: '2.0', id: 3, method: 'cindy/composer-attachment/add', params: { uri: uri(0), name: 'old.txt' } });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({
      id: 3, error: expect.objectContaining({ message: expect.stringContaining('MCP_APP_FILE_NOT_AUTHORIZED') }),
    })));
    await f.dispatch({ jsonrpc: '2.0', id: 4, method: 'cindy/composer-attachment/add', params: { uri: uri(256), name: 'new.txt' } });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 4, result: {} })));
  });

  it('stops a View after its lifetime attachment allowance', async () => {
    const sendComposerAttachment = vi.fn(async () => {});
    const f = await fixture('renderer:1', false, '<p>Composer</p>', { composer: true, sendComposerAttachment });
    const uri = (index: number) => `report://${index}.txt`;
    f.methods.callTool.mockResolvedValueOnce({
      content: Array.from({ length: 33 }, (_, index) => ({ type: 'resource_link', uri: uri(index), name: `r${index}` })),
    });
    await f.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool.name, arguments: {} } });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2, result: expect.anything() })));
    f.methods.readResource.mockImplementation(async ({ uri: read }: { uri: string }) => ({ contents: [{ uri: read, mimeType: 'text/plain', text: 'x' }] }));
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    for (let index = 0; index < 33; index++) {
      now += 61_000;
      const id = 10 + index;
      await f.dispatch({ jsonrpc: '2.0', id, method: 'cindy/composer-attachment/add', params: { uri: uri(index), name: `r${index}.txt` } });
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id })));
    }
    expect(sendComposerAttachment).toHaveBeenCalledTimes(32);
    expect(f.outgoing).toContainEqual(expect.objectContaining({
      id: 42, error: expect.objectContaining({ message: expect.stringContaining('MCP_APP_COMPOSER_ATTACHMENT_LIMIT') }),
    }));
  });

  it('accepts a resource returned by an external card tool call', async () => {
    const sendComposerAttachment = vi.fn(async () => {});
    const f = await fixture('renderer:1', false, '<p>Composer</p>', { composer: true, sendComposerAttachment });
    const uri = 'report://latest.txt';
    f.methods.callTool.mockResolvedValueOnce({ content: [{ type: 'resource_link', uri, name: 'latest' }] });
    await f.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool.name, arguments: {} } });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2, result: expect.anything() })));
    f.methods.readResource.mockResolvedValueOnce({ contents: [{ uri, mimeType: 'text/plain', text: 'x' }] });
    await f.dispatch({ jsonrpc: '2.0', id: 3, method: 'cindy/composer-attachment/add', params: { uri, name: 'latest.txt' } });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 3, result: {} })));
    expect(sendComposerAttachment).toHaveBeenCalledWith(expect.objectContaining({ name: 'latest.txt', size: 1 }));
  });

  it('reads a card-granted resource and ignores a duplicate receipt', async () => {
    const sendComposerAttachment = vi.fn(async () => {});
    const f = await fixture('renderer:1', true, '<p>Composer</p>', {
      attachments: true,
      sendComposerAttachment,
    });
    await f.dispatch({
      jsonrpc: '2.0', id: 2, method: 'cindy/composer-attachment/add',
      params: { uri: 'library:fixture.txt', name: 'fixture.txt', requestId: 'receipt-1' },
    });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2, result: {} })));
    expect(sendComposerAttachment).toHaveBeenCalledOnce();
    expect(sendComposerAttachment).toHaveBeenCalledWith(expect.objectContaining({
      name: 'fixture.txt', mimeType: 'text/plain', size: 1, bytes: expect.any(Uint8Array),
    }));

    await f.dispatch({
      jsonrpc: '2.0', id: 3, method: 'cindy/composer-attachment/add',
      params: { uri: 'library:fixture.txt', name: 'fixture.txt', requestId: 'receipt-1' },
    });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 3, result: {} })));
    expect(sendComposerAttachment).toHaveBeenCalledOnce();

    await f.dispatch({
      jsonrpc: '2.0', id: 4, method: 'cindy/composer-attachment/add',
      params: { uri: 'library:not-in-this-card.txt', name: 'other.txt', requestId: 'receipt-2' },
    });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 4, error: expect.anything() })));
    expect(sendComposerAttachment).toHaveBeenCalledOnce();
  });

  it('rejects web, local-file and App-page URIs before reading the plugin', async () => {
    const sendComposerAttachment = vi.fn(async () => {});
    const f = await fixture('renderer:1', true, '<p>Composer</p>', {
      attachments: true,
      sendComposerAttachment,
    });
    for (const [id, uri] of [
      [2, 'https://example.invalid/file.txt'],
      [3, 'file:///tmp/file.txt'],
      [4, 'ui://other/page'],
    ] as const) {
      await f.dispatch({ jsonrpc: '2.0', id, method: 'cindy/composer-attachment/add',
        params: { uri, name: 'file.txt', requestId: `bad-${id}` } });
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id, error: expect.anything() })));
    }
    expect(sendComposerAttachment).not.toHaveBeenCalled();
  });

  it('redeems a drag ticket once in its task and window and shares button deduplication', async () => {
    let present = false;
    const send = vi.fn(async () => { present = true; });
    const f = await fixture('renderer:1', true, undefined, { composerDrag: true, attachments: true,
      sendComposerAttachment: send, hasComposerAttachment: async () => present });
    const params = { uri: 'library:fixture.txt', name: 'fixture.txt' };
    await f.dispatch({ jsonrpc: '2.0', id: 2, method: 'cindy/composer-attachment/drag-ticket', params });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({
      id: 2, result: { ticket: expect.stringMatching(/^[a-f0-9]{32,}$/) },
    })), { interval: 1 });
    const reply = f.outgoing.find(m => 'id' in m && m.id === 2);
    const ticket = (reply && 'result' in reply ? reply.result.ticket : '') as string;
    const redeem = () => f.host.redeemComposerAttachmentDrag('renderer:1', 'task', ticket);
    expect(send).not.toHaveBeenCalled();
    const results = await Promise.allSettled([redeem(), redeem()]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    await f.dispatch({ jsonrpc: '2.0', id: 3, method: 'cindy/composer-attachment/add', params });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 3, result: {} })), { interval: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['expired', 'wrong-window', 'wrong-task', 'suspend-resume', 'reinitialize', 'close', 'revoked', 'read-quota'] as const)(
    'rejects a drag ticket after %s', async reason => {
      const send = vi.fn(async () => {});
      const f = await fixture('renderer:1', true, undefined, { composerDrag: true, attachments: true, sendComposerAttachment: send });
      const params = { uri: 'library:fixture.txt', name: 'fixture.txt' };
      const now = vi.spyOn(performance, 'now').mockReturnValue(100);
      await f.dispatch({ jsonrpc: '2.0', id: 2, method: 'cindy/composer-attachment/drag-ticket', params });
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({
        id: 2, result: { ticket: expect.any(String) },
      })), { interval: 1 });
      const reply = f.outgoing.find(m => 'id' in m && m.id === 2);
      const ticket = (reply && 'result' in reply ? reply.result.ticket : '') as string;
      if (reason === 'expired') now.mockReturnValue(30_100);
      if (reason === 'wrong-window' || reason === 'wrong-task')
        await expect(f.host.redeemComposerAttachmentDrag(reason === 'wrong-window' ? 'renderer:2' : 'renderer:1',
          reason === 'wrong-task' ? 'other' : 'task', ticket)).rejects.toThrow();
      if (reason === 'suspend-resume') {
        await f.host.setSuspended('renderer:1', 'task', f.viewId, true);
        await f.host.setSuspended('renderer:1', 'task', f.viewId, false);
      }
      if (reason === 'reinitialize') await f.dispatch({ jsonrpc: '2.0', id: 3, method: 'ui/initialize',
        params: { protocolVersion: '2026-01-26', appInfo: { name: 'next', version: '1' }, appCapabilities: {} } });
      if (reason === 'reinitialize' || reason === 'suspend-resume')
        expect((await f.poll(0)).map(event => event.message)).toContainEqual(expect.objectContaining({
          method: 'cindy/composer-attachment/tickets-invalidated',
        }));
      if (reason === 'close') await f.host.releaseCaller('renderer:1');
      if (reason === 'revoked') f.revoke('server');
      if (reason === 'read-quota') {
        for (let id = 3; id < 13; id++) {
          await f.dispatch({ jsonrpc: '2.0', id, method: 'cindy/composer-attachment/add', params });
          await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id, result: {} })), { interval: 1 });
        }
      }
      await expect(f.host.redeemComposerAttachmentDrag('renderer:1', 'task', ticket)).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(reason === 'read-quota' ? 10 : 0);
    });

  it('issues only previously granted resources within a separate drag preparation budget', async () => {
    const send = vi.fn(async () => {});
    const f = await fixture('renderer:1', true, undefined, { composerDrag: true, attachments: true, sendComposerAttachment: send });
    const params = { uri: 'library:fixture.txt', name: 'fixture.txt' };
    for (let id = 2; id <= 62; id++) {
      const uri = id === 2 ? 'library:other-card' : params.uri;
      await f.dispatch({ jsonrpc: '2.0', id, method: 'cindy/composer-attachment/drag-ticket', params: { ...params, uri } });
      const result = id === 2 || id === 62 ? { error: expect.anything() } : { result: { ticket: expect.any(String) } };
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id, ...result })), { interval: 1 });
    }
    expect(send).not.toHaveBeenCalled();
    await f.dispatch({ jsonrpc: '2.0', id: 63, method: 'cindy/composer-attachment/add', params });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { interval: 1 });
  });

  it('allows only one in-flight composer read per View', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const sendComposerAttachment = vi.fn(async () => pending);
    const f = await fixture('renderer:1', true, '<p>Composer</p>', {
      attachments: true,
      sendComposerAttachment,
    });
    const first = f.dispatch({ jsonrpc: '2.0', id: 2, method: 'cindy/composer-attachment/add',
      params: { uri: 'library:fixture.txt', name: 'first.txt', requestId: 'first' } });
    await vi.waitFor(() => expect(sendComposerAttachment).toHaveBeenCalledOnce());
    await f.dispatch({ jsonrpc: '2.0', id: 3, method: 'cindy/composer-attachment/add',
      params: { uri: 'library:fixture.txt', name: 'second.txt', requestId: 'second' } });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 3, error: expect.anything() })));
    release();
    await first;
    expect(sendComposerAttachment).toHaveBeenCalledOnce();
  });

  it('accepts text, PDF and image content through the Host resource reader', async () => {
    const cases = [
      { mimeType: 'text/plain', contents: { uri: 'library:fixture.txt', mimeType: 'text/plain', text: 'hello' } },
      { mimeType: 'application/pdf', contents: { uri: 'library:fixture.txt', mimeType: 'application/pdf', blob: Buffer.from('%PDF-1.7').toString('base64') } },
      { mimeType: 'image/jpeg', contents: { uri: 'library:fixture.txt', mimeType: 'image/jpg', blob: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') } },
      { mimeType: 'image/png', contents: { uri: 'library:fixture.txt', mimeType: 'image/png', blob: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64') } },
    ] as const;
    for (const [index, item] of cases.entries()) {
      const sendComposerAttachment = vi.fn(async () => {});
      const f = await fixture(`renderer:${index + 10}`, false, '<p>Composer</p>', {
        attachments: true,
        sendComposerAttachment,
      });
      f.methods.readResource.mockResolvedValue({ contents: [item.contents] });
      await f.dispatch({ jsonrpc: '2.0', id: 2, method: 'cindy/composer-attachment/add',
        params: { uri: 'library:fixture.txt', name: `fixture-${index}`, requestId: `type-${index}` } });
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2, result: {} })));
      expect(sendComposerAttachment).toHaveBeenCalledOnce();
      expect(sendComposerAttachment).toHaveBeenCalledWith(expect.objectContaining({ mimeType: item.mimeType }));
    }
  });

  it('rejects mismatched content and a resource over 64 MiB before staging', async () => {
    const mismatched = vi.fn(async () => {});
    const f = await fixture('renderer:20', false, '<p>Composer</p>', {
      attachments: true,
      sendComposerAttachment: mismatched,
    });
    f.methods.readResource.mockResolvedValue({ contents: [{ uri: 'library:fixture.txt', mimeType: 'image/png', text: 'not an image' }] });
    await f.dispatch({ jsonrpc: '2.0', id: 2, method: 'cindy/composer-attachment/add',
      params: { uri: 'library:fixture.txt', name: 'bad.png', requestId: 'bad-content' } });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2, error: expect.anything() })));
    expect(mismatched).not.toHaveBeenCalled();

    const tooLarge = vi.fn(async () => {});
    const cancelled = vi.fn();
    const large = await fixture('renderer:21', true, '<p>Composer</p>', {
      attachments: true,
      sendComposerAttachment: tooLarge,
      pluginFileSize: 64 * 1024 * 1024 + 1,
      pluginFileMimeType: 'text/plain',
      pluginFileBody: new ReadableStream({ pull: () => {}, cancel: cancelled }),
    });
    await large.dispatch({ jsonrpc: '2.0', id: 2, method: 'cindy/composer-attachment/add',
      params: { uri: 'library:fixture.txt', name: 'large.txt', requestId: 'too-large' } });
    await vi.waitFor(() => expect(large.outgoing).toContainEqual(expect.objectContaining({ id: 2, error: expect.anything() })));
    expect(tooLarge).not.toHaveBeenCalled();
    expect(cancelled).toHaveBeenCalledOnce();
  });

  const limit = 64 * 1024 * 1024;
  it.each([
    { label: 'UTF-8 at the limit', size: limit, resource: () => ({ text: '界'.repeat(Math.floor(limit / 3)) + 'a' }) },
    { label: 'UTF-8 one byte over', size: limit + 1, resource: () => ({ text: '界'.repeat(Math.floor(limit / 3)) + 'aa' }) },
    { label: '96 MiB UTF-8', size: 96 * 1024 * 1024, resource: () => ({ text: '界'.repeat(32 * 1024 * 1024) }) },
    { label: 'Base64 at the limit', size: limit, resource: () => ({ blob: 'YWFh'.repeat(Math.floor(limit / 3)) + 'YQ==' }) },
    { label: 'Base64 one byte over', size: limit + 1, resource: () => ({ blob: 'YWFh'.repeat(Math.floor(limit / 3)) + 'YWE=' }) },
  ])('checks composer attachment bytes before conversion: $label', async ({ size, resource }) => {
    const uri = 'library:fixture.txt';
    const sendComposerAttachment = vi.fn<NonNullable<McpAppsHostDeps['sendComposerAttachment']>>(async () => {});
    const f = await fixture('renderer:1', false, '<p>Composer</p>', { attachments: true, sendComposerAttachment });
    const content = resource();
    f.methods.readResource.mockResolvedValueOnce({ contents: [{ uri, mimeType: 'text/plain', ...content }] });
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const decode = vi.spyOn(Buffer, 'from');
    await f.dispatch({ jsonrpc: '2.0', id: 2, method: 'cindy/composer-attachment/add', params: { uri, name: 'file.txt' } });
    if (size === limit) {
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2, result: {} })));
      expect(sendComposerAttachment.mock.calls.map(([file]) => file.size)).toEqual([size]);
    } else {
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({
        id: 2, error: expect.objectContaining({ message: expect.stringContaining('MCP_APP_COMPOSER_ATTACHMENT_TOO_LARGE') }),
      })));
      expect(sendComposerAttachment).not.toHaveBeenCalled();
      if ('text' in content) expect(encode.mock.calls.some(([value]) => value === content.text)).toBe(false);
      if ('blob' in content) expect(decode.mock.calls.some(([value]) => value === content.blob)).toBe(false);
    }
  });

  it('skips resources already in the tray before reading or charging the View', async () => {
    const tray = new Set<string>();
    const sendComposerAttachment = vi.fn(async ({ resourceKey }: { resourceKey: string }) => { tray.add(resourceKey); });
    const f = await fixture('renderer:1', false, '<p>Composer</p>', {
      attachments: true, sendComposerAttachment,
      hasComposerAttachment: async ({ resourceKey }) => tray.has(resourceKey),
    });
    f.methods.readResource.mockResolvedValue({ contents: [{ uri: 'library:fixture.txt', mimeType: 'text/plain', text: 'x' }] });
    for (let id = 2; id <= 14; id++) {
      if (id === 14) tray.clear();
      await f.dispatch({ jsonrpc: '2.0', id, method: 'cindy/composer-attachment/add',
        params: { uri: 'library:fixture.txt', name: `notes-${id}.txt`, requestId: String(id) } });
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id, result: {} })));
      expect(sendComposerAttachment).toHaveBeenCalledTimes(id === 14 ? 2 : 1);
    }
    tray.clear();
    await f.dispatch({ jsonrpc: '2.0', id: 15, method: 'cindy/composer-attachment/add',
      params: { uri: 'library:fixture.txt', name: 'notes.txt', requestId: '13' } });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 15, result: {} })));
    expect(tray.size).toBe(0);
    expect(f.methods.readResource).toHaveBeenCalledTimes(2);
  });

  it('limits a View to ten successful additions per minute', async () => {
    const sendComposerAttachment = vi.fn(async () => {});
    const f = await fixture('renderer:22', false, '<p>Composer</p>', {
      attachments: true,
      sendComposerAttachment,
    });
    f.methods.readResource.mockResolvedValue({ contents: [{ uri: 'library:fixture.txt', mimeType: 'text/plain', text: 'x' }] });
    for (let id = 2; id <= 11; id++) {
      await f.dispatch({ jsonrpc: '2.0', id, method: 'cindy/composer-attachment/add',
        params: { uri: 'library:fixture.txt', name: `file-${id}.txt`, requestId: `rate-${id}` } });
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id, result: {} })));
    }
    await f.dispatch({ jsonrpc: '2.0', id: 12, method: 'cindy/composer-attachment/add',
      params: { uri: 'library:fixture.txt', name: 'file-12.txt', requestId: 'rate-12' } });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 12, error: expect.anything() })));
    expect(sendComposerAttachment).toHaveBeenCalledTimes(10);
  });

  it('drops a pending resource read when the card is revoked or its View is released', async () => {
    const pending = deferred<unknown>();
    const revokedSend = vi.fn(async () => {});
    const revoked = await fixture('renderer:23', false, '<p>Composer</p>', {
      attachments: true,
      sendComposerAttachment: revokedSend,
    });
    revoked.methods.readResource.mockReturnValueOnce(pending.promise as never);
    const revokedRequest = revoked.dispatch({ jsonrpc: '2.0', id: 2, method: 'cindy/composer-attachment/add',
      params: { uri: 'library:fixture.txt', name: 'revoked.txt', requestId: 'revoked' } });
    await vi.waitFor(() => expect(revoked.methods.readResource).toHaveBeenCalledOnce());
    revoked.revoke('card');
    pending.resolve({ contents: [{ uri: 'library:fixture.txt', mimeType: 'text/plain', text: 'late' }] });
    await revokedRequest;
    await vi.waitFor(() => expect(revoked.outgoing).toContainEqual(expect.objectContaining({ id: 2, error: expect.anything() })));
    expect(revokedSend).not.toHaveBeenCalled();

    const releasedPending = deferred<unknown>();
    const releasedSend = vi.fn(async () => {});
    const released = await fixture('renderer:24', false, '<p>Composer</p>', {
      attachments: true,
      sendComposerAttachment: releasedSend,
    });
    released.methods.readResource.mockReturnValueOnce(releasedPending.promise as never);
    const releasedRequest = released.dispatch({ jsonrpc: '2.0', id: 2, method: 'cindy/composer-attachment/add',
      params: { uri: 'library:fixture.txt', name: 'released.txt', requestId: 'released' } });
    await vi.waitFor(() => expect(released.methods.readResource).toHaveBeenCalledOnce());
    await released.host.releaseCaller('renderer:24');
    releasedPending.resolve({ contents: [{ uri: 'library:fixture.txt', mimeType: 'text/plain', text: 'late' }] });
    await releasedRequest;
    expect(released.outgoing).not.toContainEqual(expect.objectContaining({ id: 2, result: expect.anything() }));
    expect(releasedSend).not.toHaveBeenCalled();
  });

  async function returnedLink(f: Awaited<ReturnType<typeof fixture>>) {
    const initial = await f.poll(0);
    await f.dispatch({
      jsonrpc: '2.0',
      id: 2,
      method: 'ui/open-link',
      params: { url: 'https://example.invalid/' },
    });
    const events = await f.poll(initial.at(-1)!.seq);
    const link = events.find((event) => event.openLink)?.openLink;
    expect(link).toEqual({ id: expect.any(String), url: 'https://example.invalid/' });
    return { op: 'open-link', url: link!.url, linkId: link!.id };
  }

  it.each([
    { plugin: true, supported: false },
    { plugin: false, supported: true },
  ])('rejects an ungranted internal link ($plugin / $supported) without stalling HTTP', async ({ plugin, supported }) => {
    const f = await fixture('device:phone', plugin);
    const url = 'cindy://session/target';
    if (supported) f.host.allowCindyLinks('device:phone', 'task', f.viewId, () => url);
    await f.dispatch({ jsonrpc: '2.0', id: 5, method: 'ui/open-link', params: { url } });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({
      id: 5, error: expect.objectContaining({ message: 'MCP_APP_INVALID_LINK' }),
    })), { interval: 1 });
    expect((await f.poll(0)).some(event => event.openLink)).toBe(false);
    const web = await returnedLink(f);
    expect(web.url).toBe('https://example.invalid/');
    await f.host.authorizeLink('device:phone', 'task', f.viewId, web.linkId);
    f.host.linkResult('device:phone', 'task', f.viewId, web.linkId, true);
  });

  it.each(['card', 'owner', 'server', 'config'] as const)(
    'rejects remote link authorization after %s revocation following a returned poll',
    async (revocation) => {
      const f = await fixture('device:phone');
      const link = await returnedLink(f);
      f.revoke(revocation);
      await expect(
        handleMcpAppOperation(f.host, 'device:phone', 'task', {
          op: 'authorize-link',
          viewId: f.viewId,
          linkId: link.linkId,
        }),
      ).rejects.toThrow(/MCP_APP_(CARD_UNAVAILABLE|VIEW_UNAVAILABLE|SERVER_CHANGED)/);
    },
  );

  it('authorizes only the active link bound to the exact remote caller and task', async () => {
    const f = await fixture('device:phone');
    const link = await returnedLink(f);
    const input = { op: 'authorize-link', viewId: f.viewId, linkId: link.linkId };
    for (const [caller, task] of [
      ['device:other', 'task'],
      ['device:phone', 'other-task'],
    ])
      await expect(handleMcpAppOperation(f.host, caller, task, input)).rejects.toThrow(
        'MCP_APP_VIEW_UNAVAILABLE',
      );
    await expect(
      handleMcpAppOperation(f.host, 'device:phone', 'task', {
        ...input,
        linkId: 'unknown-link',
      }),
    ).rejects.toThrow('MCP_APP_LINK_UNAVAILABLE');
    await expect(handleMcpAppOperation(f.host, 'device:phone', 'task', input)).resolves.toEqual({
      authorized: true,
      validForMs: 30_000,
    });
    f.host.linkResult('device:phone', 'task', f.viewId, link.linkId, false);
    await expect(handleMcpAppOperation(f.host, 'device:phone', 'task', input)).rejects.toThrow(
      'MCP_APP_LINK_UNAVAILABLE',
    );
  });

  it('rechecks the remote View when its owner changes during final link authorization', async () => {
    const f = await fixture('device:phone');
    const link = await returnedLink(f);
    const current = await f.readCard();
    const pending = deferred<McpAppRecord>();
    f.readCard.mockClear().mockReturnValueOnce(pending.promise);
    const rejected = expect(
      handleMcpAppOperation(f.host, 'device:phone', 'task', {
        op: 'authorize-link',
        viewId: f.viewId,
        linkId: link.linkId,
      }),
    ).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
    await vi.waitFor(() => expect(f.readCard).toHaveBeenCalledOnce());
    f.revoke('owner');
    pending.resolve(current);
    await rejected;
  });

  it('opens a returned link when its bound View and card remain current', async () => {
    const f = await fixture();
    const input = await returnedLink(f);
    const openLink = vi.fn(async () => {});
    await expect(
      handleMcpAppFrameOperation(
        f.host,
        'renderer:1',
        'task',
        f.viewId,
        { ...input, viewId: 'forged-view', sessionId: 'forged-task' },
        openLink,
      ),
    ).resolves.toEqual({});
    expect(openLink).toHaveBeenCalledExactlyOnceWith(input.url);
  });

  it.each([
    { linkId: undefined },
    { linkId: 'unknown-link' },
    { url: 'https://another.example.invalid/' },
  ])('does not open a link with a missing or mismatched pending request: %j', async (patch) => {
    const f = await fixture();
    const input = await returnedLink(f);
    const openLink = vi.fn(async () => {});
    await expect(
      handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', f.viewId, { ...input, ...patch }, openLink),
    ).rejects.toThrow(/MCP_APP_(INVALID_LINK|LINK_UNAVAILABLE)/);
    expect(openLink).not.toHaveBeenCalled();
  });

  it('does not replay a completed link request', async () => {
    const f = await fixture();
    const input = await returnedLink(f);
    f.host.linkResult('renderer:1', 'task', f.viewId, input.linkId, false);
    const openLink = vi.fn(async () => {});
    await expect(
      handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', f.viewId, input, openLink),
    ).rejects.toThrow('MCP_APP_LINK_UNAVAILABLE');
    expect(openLink).not.toHaveBeenCalled();
  });

  it.each(['before', 'during'] as const)('does not open a link that expires %s final authorization', async (when) => {
    const f = await fixture();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const input = await returnedLink(f);
    const current = await f.readCard();
    const pending = deferred<McpAppRecord>();
    const openLink = vi.fn(async () => {});
    if (when === 'before') await vi.advanceTimersByTimeAsync(10_001);
    else f.readCard.mockClear().mockReturnValueOnce(pending.promise);
    const rejected = expect(
      handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', f.viewId, input, openLink),
    ).rejects.toThrow('MCP_APP_LINK_UNAVAILABLE');
    if (when === 'during') {
      expect(f.readCard).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10_001);
      pending.resolve(current);
    }
    await rejected;
    expect(openLink).not.toHaveBeenCalled();
  });

  it.each(['card', 'owner', 'server', 'config'] as const)(
    'does not open a returned link after %s revocation',
    async (revocation) => {
      const f = await fixture();
      const input = await returnedLink(f);
      f.revoke(revocation);
      const openLink = vi.fn(async () => {});
      await expect(
        handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', f.viewId, input, openLink),
      ).rejects.toThrow(/MCP_APP_(CARD_UNAVAILABLE|VIEW_UNAVAILABLE|SERVER_CHANGED)/);
      expect(openLink).not.toHaveBeenCalled();
    },
  );

  it('does not open a returned link after its View is released', async () => {
    const f = await fixture();
    const input = await returnedLink(f);
    await f.host.releaseCaller('renderer:1');
    const openLink = vi.fn(async () => {});
    await expect(
      handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', f.viewId, input, openLink),
    ).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
    expect(openLink).not.toHaveBeenCalled();
  });

  it.each(['owner', 'server', 'config'] as const)(
    'does not open a returned link after %s revocation during the card check',
    async (revocation) => {
      const f = await fixture();
      const input = await returnedLink(f);
      const current = await f.readCard();
      const pending = deferred<McpAppRecord>();
      f.readCard.mockClear().mockReturnValueOnce(pending.promise);
      const openLink = vi.fn(async () => {});
      const rejected = expect(
        handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', f.viewId, input, openLink),
      ).rejects.toThrow(/MCP_APP_(VIEW_UNAVAILABLE|SERVER_CHANGED)/);
      await vi.waitFor(() => expect(f.readCard).toHaveBeenCalledOnce());
      f.revoke(revocation);
      pending.resolve(current);
      await rejected;
      expect(openLink).not.toHaveBeenCalled();
    },
  );

  it('discards a queued open-link event after its card is revoked', async () => {
    const f = await fixture();
    const initial = await f.poll(0);
    const after = initial.at(-1)!.seq;
    await f.dispatch({
      jsonrpc: '2.0',
      id: 2,
      method: 'ui/open-link',
      params: { url: 'https://example.invalid/' },
    });
    const queued = await f.poll(after);
    expect(queued).toContainEqual(
      expect.objectContaining({
        openLink: { id: expect.any(String), url: 'https://example.invalid/' },
      }),
    );
    f.revoke('card');
    await expect(f.poll(after)).rejects.toThrow('MCP_APP_CARD_UNAVAILABLE');
  });

  it('discards a notification arriving during a poll after its card is revoked', async () => {
    const f = await fixture();
    const initial = await f.poll(0);
    const after = initial.at(-1)!.seq;
    const rejected = expect(f.poll(after)).rejects.toThrow('MCP_APP_CARD_UNAVAILABLE');
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.revoke('card');
    f.notify();
    await rejected;
  });

  it('delivers a notification arriving during a poll while its card remains current', async () => {
    const f = await fixture();
    const initial = await f.poll(0);
    const pending = f.poll(initial.at(-1)!.seq);
    f.notify();
    await expect(pending).resolves.toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({ method: 'notifications/tools/list_changed' }),
      }),
    );
  });

  it.each(['card', 'owner', 'server', 'config'] as const)(
    'does not request tool approval after %s revocation during tool discovery',
    async (revocation) => {
      const f = await fixture();
      const pending = deferred<Array<typeof tool>>();
      f.methods.tools.mockClear().mockReturnValueOnce(pending.promise);
      await f.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: requests[0][1] });
      await vi.waitFor(() => expect(f.methods.tools).toHaveBeenCalledOnce());
      f.revoke(revocation);
      pending.resolve([tool]);
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2 })));
      expect(f.outgoing).toContainEqual(
        expect.objectContaining({ id: 2, error: expect.anything() }),
      );
      expect(f.authorizeTool).not.toHaveBeenCalled();
      expect(f.methods.callTool).not.toHaveBeenCalled();
      expect(f.methods.tools).toHaveBeenCalledOnce();
    },
  );

  it('requests approval once after slow tool discovery when the View remains current', async () => {
    const f = await fixture();
    const pending = deferred<Array<typeof tool>>();
    f.methods.tools.mockClear().mockReturnValueOnce(pending.promise);
    f.methods.callTool.mockResolvedValueOnce(requests[0][3]);
    await f.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: requests[0][1] });
    await vi.waitFor(() => expect(f.methods.tools).toHaveBeenCalledOnce());
    expect(f.authorizeTool).not.toHaveBeenCalled();
    pending.resolve([tool]);
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2 })));
    expect(f.outgoing).toContainEqual({ jsonrpc: '2.0', id: 2, result: requests[0][3] });
    expect(f.authorizeTool).toHaveBeenCalledExactlyOnceWith(
      'task',
      tool,
      {},
      expect.any(AbortSignal),
      { clientId: 'card', serverId: 'example', title: tool.name, caller: 'renderer:1' },
    );
    expect(f.methods.callTool).toHaveBeenCalledOnce();
    expect(f.methods.tools).toHaveBeenCalledOnce();
  });

  it('retains the latest tool progress while the card authorization read is pending', async () => {
    const f = await fixture();
    const result = deferred<unknown>();
    f.methods.callTool.mockReturnValueOnce(result.promise);
    await f.dispatch({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { ...requests[0][1], _meta: { progressToken: 'view-local-token' } },
    });
    await vi.waitFor(() => expect(f.methods.callTool).toHaveBeenCalledOnce());
    const options = f.methods.callTool.mock.calls[0][2] as RequestOptions;
    const authorization = deferred<McpAppRecord>();
    f.readCard.mockReturnValueOnce(authorization.promise);
    options.onprogress?.({ progress: 1 });
    await vi.waitFor(() => expect(f.readCard.mock.results.at(-1)?.value).toBe(authorization.promise));
    options.onprogress?.({ progress: 2 });
    options.onprogress?.({ progress: 3, total: 10, message: 'latest' });
    authorization.resolve(await f.readCard());
    await vi.waitFor(() =>
      expect(f.outgoing).toContainEqual({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken: 'view-local-token', progress: 3, total: 10, message: 'latest' },
      }),
    );
    expect(
      f.outgoing.filter(
        (message) => 'method' in message && message.method === 'notifications/progress',
      ),
    ).toHaveLength(1);
    result.resolve(requests[0][3]);
    await vi.waitFor(() =>
      expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2, result: requests[0][3] })),
    );
  });

  it.each(['card', 'owner', 'server', 'config'] as const)(
    'discards App tool progress and results after %s revocation without replaying it',
    async (revocation) => {
      const f = await fixture();
      const pending = deferred<unknown>();
      f.methods.callTool.mockReturnValueOnce(pending.promise);
      await f.dispatch({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { ...requests[0][1], _meta: { progressToken: 'view-local-token' } },
      });
      await vi.waitFor(() => expect(f.methods.callTool).toHaveBeenCalledOnce());
      const options = f.methods.callTool.mock.calls[0][2] as RequestOptions;
      options.onprogress?.({ progress: 1, total: 2, message: 'authorized progress' });
      await vi.waitFor(() =>
        expect(f.outgoing).toContainEqual({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: {
            progressToken: 'view-local-token',
            progress: 1,
            total: 2,
            message: 'authorized progress',
          },
        }),
      );
      f.outgoing.length = 0;
      f.revoke(revocation);
      options.onprogress?.({ progress: 2, total: 2, message: marker });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(JSON.stringify(f.outgoing)).not.toContain(marker);
      pending.resolve(requests[0][3]);
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2 })));
      expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2, error: expect.anything() }));
      expect(JSON.stringify(f.outgoing)).not.toContain(marker);
      expect(f.methods.callTool).toHaveBeenCalledOnce();
    },
  );
  it.each(requests.slice(1))(
    'discards %s results if the card is revoked while awaiting the server',
    async (method, params, upstream, result) => {
      const f = await fixture();
      const pending = deferred<unknown>();
      const operation = f.methods[upstream];
      operation.mockReturnValueOnce(pending.promise as never);
      operation.mockClear();
      await f.dispatch({ jsonrpc: '2.0', id: 2, method, params });
      await vi.waitFor(() => expect(operation).toHaveBeenCalledOnce());
      f.revoke('card');
      pending.resolve(result);
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2 })));
      expect(f.outgoing).toContainEqual(
        expect.objectContaining({ id: 2, error: expect.anything() }),
      );
      expect(JSON.stringify(f.outgoing)).not.toContain(marker);
      expect(operation).toHaveBeenCalledOnce();
    },
  );

  it.each(requests)(
    'delivers %s results once when the View remains authorized',
    async (method, params, upstream, result) => {
      const f = await fixture();
      const operation = f.methods[upstream];
      operation.mockResolvedValueOnce(result as never);
      operation.mockClear();
      await f.dispatch({ jsonrpc: '2.0', id: 2, method, params });
      await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 2 })));
      expect(f.outgoing).toContainEqual({
        jsonrpc: '2.0',
        id: 2,
        result: upstream === 'tools' ? { tools: result } : result,
      });
      expect(operation).toHaveBeenCalledOnce();
    },
  );
});

it('approves a plugin page call before binding its card and task in Main', async () => {
  const { createPluginAppTransport, pluginAppTool } = await import('../pluginServer.js');
  const calls: string[] = [];
  const tools = [{ name: 'open', description: 'Open' }, { name: 'save', description: 'Save' }];
  const ui = { resources: [{
            uri: "ui://form",
            file: 'ui/form.html'
        }], tools: { open: { resourceUri: "ui://form" }, save: { visibility: ['app' as const] } } };
  const config: AppServerConfig = { id: 'plugin-gate', url: '', transport: 'in-process', plugin: {
    instance: 'plugin', revision: 'approved', packageSha256: 'hash', directory: '/fixture', title: 'Plugin', trust: 'unverified', assetPage: () => undefined, browserFeatures: () => undefined, domains: [], assertCurrent() {},
    createTransport: () => createPluginAppTransport({ instance: 'plugin', revision: 'approved', tools, ui, assertCurrent() {}, readHtml: () => '<html>Form</html>',
      call: async grant => { calls.push(`${grant.sessionId}/${grant.clientId}/${grant.tool}`); return { content: [{ type: 'text', text: 'saved' }] }; } }),
  } };
  const owner = {}, connection = new AppConnection(config), target = pluginAppTool('plugin', tools[0], ui);
  const authorize = vi.fn(async () => {});
  const host = new McpAppsHost({
    localPluginEnvironment: () => undefined,
    owner: () => owner, config: () => config, connection: () => connection,
    readCard: async () => ({ version: 1, serverId: config.id, serverRevision: appServerRevision(config), resourceUri: 'ui://form', tool: target, arguments: {} }),
    writeCard: async () => {}, sendMessage: async () => {}, authorizeTool: authorize,
  }); hosts.push(host);
  vi.spyOn(AppBridge.prototype, 'teardownResource').mockResolvedValue({});
  const doc = await host.open('renderer:1', 'task-a', 'card-a', {});
  const dispatch = (message: JSONRPCMessage) => host.dispatch('renderer:1', 'task-a', doc.viewId, message);
  const response = async (id: number) => {
    let value: unknown;
    await vi.waitFor(async () => {
      const poll = await host.poll('renderer:1', 'task-a', doc.viewId, 0);
      value = poll.map(event => event.message).find(message => message && 'id' in message && message.id === id);
      expect(value).toBeDefined();
    });
    return value;
  };
  await dispatch({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'App', version: '1' }, appCapabilities: {} } });
  await response(1);
  await dispatch({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  await dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'save' } });
  expect(await response(2)).toMatchObject({ result: { content: [{ text: 'saved' }] } });
  expect(authorize).toHaveBeenCalledOnce();
  expect(calls).toEqual(['task-a/card-a/save']);
});

it.each(['initial', 'tool-result', 'standard', 'handoff'] as const)('degrades only remote plugin files (%s)', async stage => {
  const { createPluginAppTransport, pluginAppTool } = await import('../pluginServer.js');
  const tools = [{ name: 'open', description: 'Open' }];
  const ui = { resources: [{
            uri: "ui://form",
            file: 'ui/form.html'
        }], tools: { open: { resourceUri: "ui://form" } } };
  const content = [{ type: 'resource_link' as const, name: 'photo.png', uri: stage === 'standard' ? 'https://example.com/photo.png' : 'library:photo.png' }];
  const handoff = { type: 'resource_link' as const, name: 'a.csv', uri: 'handoff:00000000-0000-4000-8000-000000000000' };
  const config: AppServerConfig = { id: 'plugin-files', url: '', transport: 'in-process', plugin: {
    instance: 'plugin', revision: 'approved', packageSha256: 'hash', directory: '/fixture', title: 'Plugin', trust: 'unverified', assetPage: () => undefined, browserFeatures: () => undefined, domains: [], assertCurrent() {},
    createTransport: () => createPluginAppTransport({ instance: 'plugin', revision: 'approved', tools, ui, assertCurrent() {}, readHtml: () => '<p>Page</p>', call: async () => ({ content }) }),
  } };
  const owner = {}, connection = new AppConnection(config), target = pluginAppTool('plugin', tools[0], ui);
  const host = new McpAppsHost({
    localPluginEnvironment: () => undefined,
    owner: () => owner, config: () => config, connection: () => connection,
    readCard: async () => ({ version: 1, serverId: config.id, serverRevision: appServerRevision(config), resourceUri: 'ui://form',
      tool: stage === 'handoff' ? { ...target, _meta: { ...target._meta, 'cindy/attachments': [handoff] } } : target,
      arguments: {}, ...(stage === 'initial' ? { result: { content } } : {}) }),
    writeCard: async () => {}, sendMessage: async () => {}, authorizeTool: async () => {},
  }); hosts.push(host);
  vi.spyOn(AppBridge.prototype, 'teardownResource').mockResolvedValue({});
  if (stage === 'initial' || stage === 'handoff') {
    await expect(host.open('device:phone', 'task', 'card', {})).rejects.toThrow('MCP_APP_FILES_LOCAL_ONLY');
    return;
  }
  const doc = await host.open('device:phone', 'task', 'card', {});
  const dispatch = (message: JSONRPCMessage) => host.dispatch('device:phone', 'task', doc.viewId, message);
  await dispatch({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'App', version: '1' }, appCapabilities: {} } });
  await host.poll('device:phone', 'task', doc.viewId, 0);
  await dispatch({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  await dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'open' } });
  if (stage === 'tool-result') await vi.waitFor(async () => {
    await expect(host.poll('device:phone', 'task', doc.viewId, 0)).rejects.toThrow('MCP_APP_FILES_LOCAL_ONLY');
  });
  else await vi.waitFor(async () => {
    const events = await host.poll('device:phone', 'task', doc.viewId, 0);
    expect(events.some(e => e.message && 'id' in e.message && e.message.id === 2 && 'result' in e.message)).toBe(true);
  });
});

async function openRemotePluginFile(bytes: Buffer) {
  const { createPluginAppTransport, pluginAppTool } = await import('../pluginServer.js');
  const tools = [{ name: 'open', description: 'Open' }];
  const ui = { resources: [{ uri: 'ui://form', file: 'ui/form.html' }], tools: { open: { resourceUri: 'ui://form' } } };
  const content = [{ type: 'resource_link' as const, name: 'photo.png', uri: 'library:photo.png' }];
  const config: AppServerConfig = { id: 'plugin-remote-files', url: '', transport: 'in-process', plugin: {
    instance: 'plugin', revision: 'approved', packageSha256: 'hash', directory: '/fixture', title: 'Plugin', trust: 'unverified', assetPage: () => undefined, browserFeatures: () => undefined, domains: [], assertCurrent() {},
    createTransport: () => createPluginAppTransport({ instance: 'plugin', revision: 'approved', tools, ui, assertCurrent() {}, readHtml: () => '<p>Page</p>', call: async () => ({ content }) }),
  } };
  const reads: Array<[string, string, string | null]> = [];
  const pluginFiles = {
    describe: vi.fn(async (instance: string, uri: string) => instance === 'plugin' && uri === 'library:photo.png' ? { mimeType: 'image/png', size: bytes.length } : null),
    read: vi.fn(async (instance: string, uri: string, request: Request) => {
      reads.push([instance, uri, request.headers.get('range')]);
      return buildRangedMediaResponse({
        buffer: bytes, mimeType: 'image/png', rangeHeader: request.headers.get('range'), cacheControl: 'no-store',
      });
    }),
  };
  const owner = {}, connection = new AppConnection(config), target = pluginAppTool('plugin', tools[0], ui);
  const host = new McpAppsHost({
    localPluginEnvironment: () => undefined, pluginFiles,
    owner: () => owner, config: () => config, connection: () => connection,
    readCard: async () => ({ version: 1, serverId: config.id, serverRevision: appServerRevision(config), resourceUri: 'ui://form',
      tool: target, arguments: {}, result: { content } }),
    writeCard: async () => {}, sendMessage: async () => {}, authorizeTool: async () => {},
  }); hosts.push(host);
  vi.spyOn(AppBridge.prototype, 'teardownResource').mockResolvedValue({});
  await expect(host.open('device:phone', 'task', 'card', {})).rejects.toThrow('MCP_APP_FILES_LOCAL_ONLY');
  const doc = await host.open('device:phone', 'task', 'card', {}, undefined, undefined, false, true);
  expect(doc.files).toBe(1);
  expect(doc.csp).toMatch(/connect-src [^;]*'self' data:/);
  await host.dispatch('device:phone', 'task', doc.viewId, { jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'App', version: '1' }, appCapabilities: {} } });
  await host.poll('device:phone', 'task', doc.viewId, 0);
  await host.dispatch('device:phone', 'task', doc.viewId, { jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  let url = '';
  await vi.waitFor(async () => {
    const events = await host.poll('device:phone', 'task', doc.viewId, 0);
    url = /"url":"(cindy-mcp-app:[^"]+)"/.exec(JSON.stringify(events))?.[1] ?? '';
    expect(url).toMatch(new RegExp(`^cindy-mcp-app://${doc.viewId}-view/__cindy/files/[0-9a-f-]{36}$`));
  });
  const token = url.split('/').pop()!;
  return { host, doc, token, reads, pluginFiles };
}

it('projects plugin files for same-account remote viewers through view-scoped block reads', async () => {
  const bytes = Buffer.alloc(192 * 1024 + 7, 3);
  const { host, doc, token, reads } = await openRemotePluginFile(bytes);
  const first = await host.readRemoteFile('device:phone', 'task', doc.viewId, token, 0);
  const last = await host.readRemoteFile('device:phone', 'task', doc.viewId, token, 192 * 1024);
  expect(first).toMatchObject({ offset: 0, size: bytes.length, mimeType: 'image/png' });
  expect(Buffer.concat([Buffer.from(first.data, 'base64'), Buffer.from(last.data, 'base64')]).equals(bytes)).toBe(true);
  expect(reads).toEqual([['plugin', 'library:photo.png', 'bytes=0-196607'], ['plugin', 'library:photo.png', 'bytes=196608-393215']]);
  await expect(host.readRemoteFile('device:other', 'task', doc.viewId, token, 0)).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  await expect(host.readRemoteFile('device:phone', 'other-task', doc.viewId, token, 0)).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  await expect(host.readRemoteFile('device:phone', 'task', doc.viewId, '00000000-0000-4000-8000-000000000000', 0)).rejects.toThrow('MCP_APP_FILE_NOT_AUTHORIZED');
  expect((await host.readPluginFile(doc.viewId, token, new Request('https://cindy.invalid/'))).status).toBe(404);
});

it('returns a single empty block only for the initial read of an authorized zero-byte file', async () => {
  const { host, doc, token, reads, pluginFiles } = await openRemotePluginFile(Buffer.alloc(0));
  const read = (offset: number) => host.readRemoteFile('device:phone', 'task', doc.viewId, token, offset);
  await expect(read(0)).resolves.toEqual({ offset: 0, size: 0, mimeType: 'image/png', data: '' });
  expect(reads).toEqual([['plugin', 'library:photo.png', 'bytes=0-196607']]);
  await expect(read(192 * 1024)).rejects.toThrow('MCP_APP_INVALID_REQUEST');
  pluginFiles.read.mockResolvedValueOnce(new Response(null, { status: 416 }));
  await expect(read(0)).rejects.toThrow('MCP_APP_INVALID_REQUEST');
  pluginFiles.read.mockResolvedValueOnce(new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */7' } }));
  await expect(read(0)).rejects.toThrow('MCP_APP_INVALID_REQUEST');
  pluginFiles.read.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(read(0)).rejects.toThrow('MCP_APP_FILE_NOT_AUTHORIZED');
});

it('keeps remote file blocks owner-only and off for local frames', async () => {
  const host = { readRemoteFile: vi.fn(async () => ({ offset: 0, size: 1, mimeType: 'image/png', data: 'AA==' })) } as unknown as McpAppsHost;
  const input = { op: 'file-read', viewId: 'view', token: '00000000-0000-4000-8000-000000000000', offset: 0 };
  await expect(handleMcpAppOperation(host, 'device:guest', 'task', input)).rejects.toThrow('MCP_APP_OWNER_ONLY');
  await expect(handleMcpAppOperation(host, 'device:phone', 'task', { ...input, offset: 7 }, undefined, undefined, undefined, true))
    .rejects.toThrow('MCP_APP_INVALID_REQUEST');
  await expect(handleMcpAppOperation(host, 'device:phone', 'task', input, undefined, undefined, undefined, true))
    .resolves.toMatchObject({ size: 1 });
  expect(host.readRemoteFile).toHaveBeenCalledWith('device:phone', 'task', 'view', input.token, 0);
});

it('validates conditional remote file cache hits across reopened views and invalidates on mutation, deletion, or revocation', async () => {
  const { createPluginAppTransport, pluginAppTool } = await import('../pluginServer.js');
  const { createPluginFileAccessCore } = await import('../pluginFileAccessCore.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-app-file-cache-'));
  try {
    const filePath = path.join(root, 'model.glb');
    const initialBytes = Buffer.alloc(192 * 1024 + 17, 0x2a);
    await fs.writeFile(filePath, initialBytes);
    const initialHash = createHash('sha256').update(initialBytes).digest('hex');

    const tools = [{ name: 'preview', description: 'Preview' }];
    const ui = { resources: [{ uri: 'ui://preview', file: 'ui/preview.html' }], tools: { preview: { resourceUri: 'ui://preview' } } };
    const content = [{ type: 'resource_link' as const, name: 'model.glb', uri: 'library:model.glb' }];
    let pluginEnabled = true;
    const config: AppServerConfig = {
      id: 'plugin-file-cache',
      url: '',
      transport: 'in-process',
      plugin: {
        instance: 'plugin-3d',
        revision: 'approved',
        packageSha256: 'hash',
        directory: root,
        title: 'Preview',
        trust: 'unverified',
        assetPage: () => undefined,
        browserFeatures: () => undefined,
        domains: [],
        assertCurrent() {
          if (!pluginEnabled) throw new Error('MCP_APP_PLUGIN_DISABLED');
        },
        createTransport: () => createPluginAppTransport({
          instance: 'plugin-3d',
          revision: 'approved',
          tools,
          ui,
          assertCurrent() {
            if (!pluginEnabled) throw new Error('MCP_APP_PLUGIN_DISABLED');
          },
          readHtml: () => '<p>Preview</p>',
          call: async () => ({ content }),
        }),
      },
    };
    const pluginFiles = createPluginFileAccessCore(
      { resolveSafe: () => ({ hash: '' }), openBlobFile: async () => { throw new Error('unused'); } },
      {
        libraryPath: async (instance, relativePath) => instance === 'plugin-3d' && relativePath === 'model.glb' ? filePath : null,
        libraryMime: () => 'model/gltf-binary',
      },
    );
    const owner = {};
    const connection = new AppConnection(config);
    const target = pluginAppTool('plugin-3d', tools[0], ui);
    const host = new McpAppsHost({
      localPluginEnvironment: () => undefined,
      pluginFiles,
      owner: () => owner,
      config: () => (pluginEnabled ? config : undefined),
      connection: () => connection,
      readCard: async () => ({
        version: 1,
        serverId: config.id,
        serverRevision: appServerRevision(config),
        resourceUri: 'ui://preview',
        tool: target,
        arguments: {},
        result: { content },
      }),
      writeCard: async () => {},
      sendMessage: async () => {},
      authorizeTool: async () => {},
    });
    hosts.push(host);
    vi.spyOn(AppBridge.prototype, 'teardownResource').mockResolvedValue({});

    const openAndGetToken = async (acceptsFileCache: boolean) => {
      const opened = await host.open('device:phone', 'task', 'card', {}, undefined, undefined, false, true, undefined, acceptsFileCache);
      await host.dispatch('device:phone', 'task', opened.viewId, {
        jsonrpc: '2.0', id: 1, method: 'ui/initialize',
        params: { protocolVersion: '2026-01-26', appInfo: { name: 'App', version: '1' }, appCapabilities: {} },
      });
      await host.poll('device:phone', 'task', opened.viewId, 0);
      await host.dispatch('device:phone', 'task', opened.viewId, { jsonrpc: '2.0', method: 'ui/notifications/initialized' });
      let url = '';
      await vi.waitFor(async () => {
        const events = await host.poll('device:phone', 'task', opened.viewId, 0);
        url = /"url":"(cindy-mcp-app:[^"]+)"/.exec(JSON.stringify(events))?.[1] ?? '';
        expect(url).toContain('/__cindy/files/');
      });
      return { doc: opened, token: url.split('/').pop()! };
    };

    const legacy = await openAndGetToken(false);
    expect(legacy.doc.fileCache).toBeUndefined();
    expect(legacy.doc.fileScope).toBeUndefined();
    const legacyBlock = await host.readRemoteFile('device:phone', 'task', legacy.doc.viewId, legacy.token, 0);
    expect(legacyBlock.version).toBeUndefined();
    await expect(host.readRemoteFile('device:phone', 'task', legacy.doc.viewId, legacy.token, 0, initialHash))
      .rejects.toThrow('MCP_APP_INVALID_REQUEST');
    await host.teardown('device:phone', 'task', legacy.doc.viewId, true);

    const view1 = await openAndGetToken(true);
    expect(view1.doc.fileCache).toBe(1);
    expect(view1.doc.fileScope).toBe(createHash('sha256').update('plugin-3d').digest('hex'));
    const firstBlock = await host.readRemoteFile('device:phone', 'task', view1.doc.viewId, view1.token, 0);
    expect(firstBlock.version).toBe(initialHash);
    expect(firstBlock.notModified).toBeUndefined();
    expect(Buffer.from(firstBlock.data, 'base64').byteLength).toBe(192 * 1024);
    await host.teardown('device:phone', 'task', view1.doc.viewId, true);

    const view2 = await openAndGetToken(true);
    expect(view2.token).not.toBe(view1.token);
    const cacheHit = await host.readRemoteFile('device:phone', 'task', view2.doc.viewId, view2.token, 0, initialHash);
    expect(cacheHit).toEqual({
      offset: 0,
      size: initialBytes.length,
      mimeType: 'model/gltf-binary',
      data: '',
      version: initialHash,
      notModified: true,
    });

    const updatedBytes = Buffer.alloc(initialBytes.length, 0x5c);
    await fs.writeFile(filePath, updatedBytes);
    const updatedHash = createHash('sha256').update(updatedBytes).digest('hex');
    const refreshed = await host.readRemoteFile('device:phone', 'task', view2.doc.viewId, view2.token, 0, initialHash);
    expect(refreshed.notModified).toBeUndefined();
    expect(refreshed.version).toBe(updatedHash);
    expect(Buffer.from(refreshed.data, 'base64').equals(updatedBytes.subarray(0, 192 * 1024))).toBe(true);

    await fs.rm(filePath);
    await expect(host.readRemoteFile('device:phone', 'task', view2.doc.viewId, view2.token, 0, updatedHash))
      .rejects.toThrow('MCP_APP_FILE_NOT_AUTHORIZED');

    await fs.writeFile(filePath, updatedBytes);
    pluginEnabled = false;
    await expect(host.readRemoteFile('device:phone', 'task', view2.doc.viewId, view2.token, 0, updatedHash))
      .rejects.toThrow('MCP_APP_SERVER_CHANGED');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(['complete', 'unmount'] as const)('keeps plugin page calls alive past 60s and handles %s', async ending => {
  const { createPluginAppTransport, pluginAppTool } = await import('../pluginServer.js');
  const waiting = deferred<string[]>();
  const started = deferred<AbortSignal>();
  const ghost = { manifest: { schemaVersion: 3, id: 'pick-lifetime', name: 'Picker', version: '1', kind: 'chip', entry: 'main.js', pick: true, tools: [{ name: 'pick', description: 'Select' }] }, enabled: true, dir: '/picker' } as InstalledGhost;
  const dispatcher = new GhostPipeDispatcher({ getGhost: () => ghost, runtimeStateOf: () => 'running', spawn: async () => ({ ok: true }), sendToGhost: () => true });
  const imported = vi.fn(async () => ({ ok: true as const, name: 'selected' }));
  const deposit = vi.fn(() => ({ ok: false as const, message: 'unexpected' }));
  const slot = new GhostPickSlot({ getGhost: () => ghost, getMutationTarget: () => 'approved',
    showDirectoryDialog: async () => null, showFileDialog: () => waiting.promise, importFiles: imported, depositDir: deposit,
    getPendingCallSignal: (id, call) => dispatcher.getPendingCallSignal(id, call),
    holdCall: (id, call, budget) => dispatcher.holdCall(id, call, budget), releaseCall: (id, call) => dispatcher.releaseCall(id, call),
  });
  const tools = [{ name: 'pick', description: 'Select' }];
  const ui = { resources: [{
            uri: "ui://form",
            file: 'ui/form.html'
        }], tools: { pick: { resourceUri: "ui://form" } } };
  const config: AppServerConfig = { id: 'pick-lifetime', url: '', transport: 'in-process', plugin: {
    instance: 'pick-lifetime', revision: 'approved', packageSha256: 'hash', directory: '/fixture', title: 'Picker', trust: 'unverified', assetPage: () => undefined, browserFeatures: () => undefined, domains: [], assertCurrent() {},
    createTransport: () => createPluginAppTransport({ instance: 'pick-lifetime', revision: 'approved', tools, ui, assertCurrent() {}, readHtml: () => '<p>Select</p>',
      call: async (_grant, _args, signal) => {
        const dispatched = dispatcher.callGhostTool({ ghostId: 'pick-lifetime', tool: 'pick', args: {}, callId: 'page-pick', signal });
        const selected = slot.handleRequest('pick-lifetime', { mode: 'file', into: 'media', callId: 'page-pick', deposit: true });
        started.resolve(signal);
        const result = await selected;
        dispatcher.handleToolResult('pick-lifetime', { callId: 'page-pick', ...result, result: 'selected' });
        await dispatched;
        return { content: [{ type: 'text', text: result.ok ? 'selected' : 'cancelled' }] };
      } }),
  } };
  const owner = {}, connection = new AppConnection(config);
  const host = new McpAppsHost({
    localPluginEnvironment: () => undefined,
    owner: () => owner, config: () => config, connection: () => connection,
    readCard: async () => ({ version: 1, serverId: config.id, serverRevision: appServerRevision(config), resourceUri: 'ui://form', tool: pluginAppTool('pick-lifetime', tools[0], ui), arguments: {} }),
    writeCard: async () => {}, sendMessage: async () => {}, authorizeTool: async () => {},
  }); hosts.push(host);
  vi.spyOn(AppBridge.prototype, 'teardownResource').mockResolvedValue({});
  const doc = await host.open('renderer:1', 'task', 'card', {});
  vi.useFakeTimers();
  await host.dispatch('renderer:1', 'task', doc.viewId, { jsonrpc: '2.0', id: 0, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'Picker', version: '1' }, appCapabilities: {} } });
  await vi.advanceTimersByTimeAsync(0);
  await host.dispatch('renderer:1', 'task', doc.viewId, { jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  await host.dispatch('renderer:1', 'task', doc.viewId, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pick' } });
  await vi.advanceTimersByTimeAsync(0);
  const signal = await started.promise;
  await vi.advanceTimersByTimeAsync(61_000);
  expect(signal.aborted).toBe(false);
  expect((await host.poll('renderer:1', 'task', doc.viewId, 0)).some(event => event.message && 'id' in event.message && event.message.id === 1)).toBe(false);
  if (ending === 'unmount') {
    await host.teardown('renderer:1', 'task', doc.viewId);
    await vi.advanceTimersByTimeAsync(0);
    expect(signal.aborted).toBe(true);
  }
  waiting.resolve(['/selected/image.png']);
  await vi.advanceTimersByTimeAsync(0);
  if (ending === 'unmount') { expect(imported).not.toHaveBeenCalled(); expect(deposit).not.toHaveBeenCalled(); }
  if (ending === 'complete') {
    expect(imported).toHaveBeenCalledOnce();
    const messages = (await host.poll('renderer:1', 'task', doc.viewId, 0)).map(event => event.message);
    expect(messages).toContainEqual(expect.objectContaining({ id: 1, result: { content: [{ type: 'text', text: 'selected' }] } }));
  }
});

it.each(['renderer:1', 'device:phone'])('requires plugin tool approval before issuing a page ticket: %s', async caller => {
  const f = await fixture(caller, true);
  f.methods.tools.mockResolvedValue([{ ...tool, annotations: { readOnlyHint: true } }] as never);
  f.methods.callTool.mockResolvedValue({ content: [] });
  f.authorizeTool.mockRejectedValue(new Error('MCP_APP_TOOL_DENIED'));
  for (const id of [70, 71]) {
    await f.dispatch({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool.name,
      arguments: {}, _meta: { trigger: id === 70 ? 'click' : 'script' } } });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id, error: expect.anything() })));
  }
  expect(f.authorizeTool).toHaveBeenCalledTimes(2);
  expect(f.methods.callTool).not.toHaveBeenCalled();
});

it.each(['approval', 'call'] as const)('reinitializes a document and cancels its old %s without replaying card input', async phase => {
  const f = await fixture('renderer:1', false, '<script type="module">import "@modelcontextprotocol/ext-apps";</script>');
  const old = deferred<{ content: { type: 'text'; text: string }[] }>();
  let signal: AbortSignal | undefined;
  if (phase === 'approval') f.authorizeTool.mockImplementationOnce(async (_s, _t, _a, value) => { signal = value; await old.promise; });
  else f.methods.callTool.mockImplementationOnce((_p, _schema, options) => { signal = options.signal; return old.promise; });
  f.methods.callTool.mockResolvedValue({ content: [{ type: 'text', text: 'new document' }] });
  await f.dispatch({ jsonrpc: '2.0', id: 70, method: 'tools/call', params: { name: 'form' } });
  await vi.waitFor(() => expect(signal).toBeDefined());
  f.host.context('renderer:1', 'task', f.viewId, { theme: 'dark' });
  await f.dispatch({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {
    protocolVersion: '2026-01-26', appInfo: { name: 'Replacement', version: '1' }, appCapabilities: {},
  } });
  expect(signal!.aborted).toBe(true);
  await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 1, result: expect.objectContaining({ hostContext: expect.objectContaining({ theme: 'dark' }) }) })));
  await f.dispatch({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  await f.dispatch({ jsonrpc: '2.0', id: 70, method: 'tools/call', params: { name: 'form' } });
  await vi.waitFor(() => expect(f.methods.callTool).toHaveBeenCalledTimes(phase === 'call' ? 2 : 1));
  old.resolve({ content: [{ type: 'text', text: 'old document' }] });
  await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 70, result: { content: [{ type: 'text', text: 'new document' }] } })));
  const delivered = await f.poll(0);
  const messages = delivered.flatMap(e => e.message ? [e.message] : []);
  expect(f.methods.callTool).toHaveBeenCalledTimes(phase === 'call' ? 2 : 1);
  expect(f.document.sdk).toBeDefined();
  expect(messages.filter(m => 'id' in m && m.id === 70)).toEqual([{ jsonrpc: '2.0', id: 70, result: { content: [{ type: 'text', text: 'new document' }] } }]);
  expect(messages.some(m => 'method' in m && ['ui/notifications/tool-input', 'ui/notifications/tool-result', 'ui/notifications/tool-cancelled'].includes(m.method))).toBe(false);
});

it('keeps an old large remote page usable without the optional SDK', async () => {
  const html = 'x'.repeat(4 * 1024 * 1024 - 66 * 1024);
  const f = await fixture('device:phone', false, html);
  expect(f.document.html).toBe(html);
  expect(f.document.sdk).toBeUndefined();
});

it('drops an old poll snapshot when its final authorization straddles a new document', async () => {
  const f = await fixture();
  const card = await f.readCard();
  const pending = deferred<McpAppRecord>();
  f.readCard.mockClear().mockResolvedValueOnce(card).mockReturnValueOnce(pending.promise);
  const poll = f.poll(0);
  await vi.waitFor(() => expect(f.readCard).toHaveBeenCalledTimes(2));
  await f.dispatch({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {
    protocolVersion: '2026-01-26', appInfo: { name: 'Replacement', version: '1' }, appCapabilities: {},
  } });
  pending.resolve(card);
  expect(await poll).toEqual([]);
  const next = await f.poll(0);
  expect(next.some(e => e.message && 'id' in e.message && e.message.id === 1)).toBe(true);
  expect(next.every(event => event.generation === 1)).toBe(true);
  expect(next.some(e => e.message && 'method' in e.message && e.message.method === 'ui/notifications/tool-input')).toBe(false);
});

it('keeps an accepted queued ui/message after the document changes', async () => {
  let queued!: AgentInputQueuedMessage;
  const owner = {};
  const sendMessage = createAppMessageSender({ owner: () => owner, readClearBoundary: async () => null,
    restoreQueue: async () => {}, clearBoundary: () => null, shouldQueue: () => true,
    getSessionMeta: async () => ({}), buildCreateOpts: async () => ({ agentKind: 'pi' as const }),
    createClientId: () => 'queued', buildQueueItem: async params => ({ ...params, text: params.message }) as unknown as AgentInputQueuedMessage,
    enqueue: (_session, item) => { queued = item; }, sendToAgentAccepted: vi.fn(),
  });
  const f = await fixture('renderer:1', false, '<p>Form</p>', { sendMessage });
  await f.dispatch({ jsonrpc: '2.0', id: 91, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: 'Please continue' }] } });
  await vi.waitFor(() => expect(f.outgoing).toContainEqual({ jsonrpc: '2.0', id: 91, result: {} }));
  await f.dispatch({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'New', version: '1' }, appCapabilities: {} } });
  await expect(queuedAppMessageGuard(queued)!()).resolves.toBeUndefined();
  expect(queued.text).toBe('Please continue');
  f.revoke('card');
  await expect(queuedAppMessageGuard(queued)!()).rejects.toThrow();
});

it.each(['result', 'cancelled'] as const)('delivers the first pending tool %s after document replacement', async ending => {
  const f = await fixture('renderer:1', false, '<p>Pending</p>', { pendingTool: true });
  await f.dispatch({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'New', version: '1' }, appCapabilities: {} } });
  const record = await f.readCard();
  if (ending === 'result') record.result = { content: [{ type: 'text', text: 'Done' }] };
  else record.cancelled = 'Cancelled';
  await f.host.updateResult('task', 'card', record);
  expect(f.outgoing.some(m => 'method' in m && m.method === 'ui/notifications/tool-' + ending)).toBe(false);
  await f.dispatch({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  await vi.waitFor(() => expect(f.outgoing.filter(m => 'method' in m && m.method === 'ui/notifications/tool-' + ending)).toHaveLength(1));
  expect(f.outgoing.some(m => 'method' in m && m.method === 'ui/notifications/tool-input')).toBe(false);
});

it('keeps initial input and attachment projection across an initialize retry', async () => {
  const f = await fixture('renderer:1', true, '<p>Retry</p>', { uninitialized: true, pendingTool: true, attachments: true });
  for (const id of [1, 2]) {
    await f.dispatch({ jsonrpc: '2.0', id, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'Retry', version: '1' }, appCapabilities: {} } });
    await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id, result: expect.anything() })));
  }
  await f.dispatch({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ method: 'ui/notifications/tool-input' })));
  const context = f.outgoing.find(m => 'method' in m && m.method === 'ui/notifications/host-context-changed' && m.params?.toolInfo);
  expect(JSON.stringify(context)).toContain('/__cindy/files/');
});

it('keeps BOM page bytes while supplying the SDK to a remote viewer', async () => {
  const html = '\ufeff<!doctype html><html><head></head><body>Old page</body></html>';
  const f = await fixture('device:phone', false, html);
  expect(f.document.html).toBe(html);
  expect(typeof f.document.sdk?.source).toBe('string');
});

it('cancels a ui/message still preparing when its document is replaced', async () => {
  const metadata = deferred<Record<string, never>>();
  const getSessionMeta = vi.fn(() => metadata.promise);
  const enqueue = vi.fn();
  const owner = {};
  let finished = false;
  const sender = createAppMessageSender({ owner: () => owner, readClearBoundary: async () => null,
    restoreQueue: async () => {}, clearBoundary: () => null, shouldQueue: () => true,
    getSessionMeta, buildCreateOpts: async () => ({ agentKind: 'pi' as const }),
    createClientId: () => 'preparing', buildQueueItem: async params => ({ ...params, text: params.message }) as unknown as AgentInputQueuedMessage,
    enqueue, sendToAgentAccepted: vi.fn(),
  });
  const f = await fixture('renderer:1', false, '<p>Form</p>', {
    sendMessage: async (...args) => { try { await sender(...args); } finally { finished = true; } },
  });
  await f.dispatch({ jsonrpc: '2.0', id: 91, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: 'Not accepted yet' }] } });
  await vi.waitFor(() => expect(getSessionMeta).toHaveBeenCalledOnce());
  await f.dispatch({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appInfo: { name: 'New', version: '1' }, appCapabilities: {} } });
  metadata.resolve({});
  await vi.waitFor(() => expect(finished).toBe(true));
  expect(enqueue).not.toHaveBeenCalled();
});

it('keeps SDK negotiation hashes out of the initialized page hostContext', async () => {
  const f = await fixture('device:viewer');
  const sdk = f.document.sdk!;
  const addon = sdk.addons?.['cindy/view-state'];
  const hash = createHash('sha256').update(JSON.stringify([sdk.source, addon?.source ?? null, addon?.reactSource ?? null])).digest('hex');
  const doc = await handleMcpAppOperation(f.host, 'device:viewer', 'task', {
    op: 'open', clientId: 'second', sdkCacheHashes: [hash], context: { theme: 'dark' },
  }) as { viewId: string; sdkRef?: string };
  expect(doc.sdkRef).toBe(hash);
  await f.host.dispatch('device:viewer', 'task', doc.viewId, {
    jsonrpc: '2.0', id: 777, method: 'ui/initialize', params: {
      protocolVersion: '2026-01-26', appInfo: { name: 'Fixture', version: '1' }, appCapabilities: {},
    },
  });
  await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 777, result: expect.anything() })));
  const reply = f.outgoing.find(message => 'id' in message && message.id === 777);
  if (!reply || !('result' in reply)) throw new Error('Missing initialize result');
  expect(reply.result.hostContext).toMatchObject({ theme: 'dark' });
  expect(reply.result.hostContext).not.toHaveProperty('sdkCacheHashes');
  expect(reply.result.hostContext).not.toHaveProperty('sdkRef');
  expect(JSON.stringify(reply.result.hostContext)).not.toContain(hash);
});

it('delivers the hidden window context before pausing and rejects new calls until the visible context is restored', async () => {
  let visible = true;
  let changed = () => {};
  const f = await fixture('renderer:1', true, undefined, {
    localPluginEnvironment: () => ({
      read: () => ({ region: 'global', window: { visible, focused: visible } }),
      subscribe(callback) { changed = callback; return () => {}; },
    }),
  });
  const initial = await f.poll(0);
  const cursor = initial.at(-1)!.seq;
  visible = false;
  changed();
  await f.host.setSuspended('renderer:1', 'task', f.viewId, true, true);
  const retention = f.host.waitForRetentionRelease('renderer:1', 'task', f.viewId, Date.now(), true);
  const hidden = await f.poll(cursor);
  expect(hidden).toContainEqual(expect.objectContaining({ message: expect.objectContaining({
    method: 'ui/notifications/host-context-changed',
    params: expect.objectContaining({ cindy: { region: 'global', window: { visible: false, focused: false } } }),
  }) }));
  const delivered = vi.fn();
  const waiting = f.poll(hidden.at(-1)!.seq).then(events => { delivered(events); return events; });
  await f.dispatch({ jsonrpc: '2.0', id: 801, method: 'tools/call', params: { name: 'form', arguments: {} } });
  expect(delivered).not.toHaveBeenCalled();
  expect(f.methods.callTool).not.toHaveBeenCalled();
  visible = true;
  changed();
  await f.host.setSuspended('renderer:1', 'task', f.viewId, false);
  await expect(retention).resolves.toBe(false);
  const resumed = await waiting;
  expect(resumed).toContainEqual(expect.objectContaining({ message: expect.objectContaining({
    method: 'ui/notifications/host-context-changed',
    params: expect.objectContaining({ cindy: { region: 'global', window: { visible: true, focused: true } } }),
  }) }));
  expect(resumed).toContainEqual(expect.objectContaining({ message: expect.objectContaining({ id: 801, error: expect.anything() }) }));
  expect(f.methods.callTool).not.toHaveBeenCalled();
});

it.each([30_000, 60_000])('expires a hidden view after %i ms without extending an unconfirmed hidden window', async keepMs => {
  let visible = true;
  const f = await fixture('renderer:1', true, undefined, {
    localPluginEnvironment: () => ({
      read: () => ({ region: 'global', window: { visible, focused: visible } }),
      subscribe: () => () => {},
    }),
  });
  const viewId = keepMs === 30_000 ? f.viewId : (await f.host.openResource('renderer:1', 'task', {
    id: 'named', title: 'Named', serverId: f.config.id, serverRevision: appServerRevision(f.config),
    resourceUri: 'ui://form', assertCurrent() {},
  }, {})).viewId;
  await f.host.setSuspended('renderer:1', 'task', f.viewId, true, true);
  await expect(f.host.waitForRetentionRelease('renderer:1', 'task', f.viewId, Date.now(), true)).resolves.toBe(true);
  await f.host.setSuspended('renderer:1', 'task', f.viewId, false);
  visible = false;
  vi.useFakeTimers();
  await f.host.setSuspended('renderer:1', 'task', viewId, true, true);
  const released = vi.fn();
  const eviction = f.host.waitForRetentionRelease('renderer:1', 'task', viewId, Date.now(), true).then(released);
  await vi.advanceTimersByTimeAsync(keepMs - 1);
  expect(released).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await eviction;
  expect(released).toHaveBeenCalledExactlyOnceWith(true);
});

it.each(['expiry', 'eviction'])('closes a hidden view on %s and accepts only its final state save and teardown reply', async reason => {
  let visible = true;
  const save = vi.fn(async () => {});
  const f = await fixture('renderer:1', true, undefined, {
    viewState: () => ({ read: async () => null, save }),
    localPluginEnvironment: () => ({
      read: () => ({ region: 'global', window: { visible, focused: visible } }),
      subscribe: () => () => {},
    }),
  });
  vi.mocked(AppBridge.prototype.teardownResource).mockRestore();
  const initial = await f.poll(0);
  vi.useFakeTimers();
  visible = false;
  await f.host.setSuspended('renderer:1', 'task', f.viewId, true, true);
  const earliest = Date.now();
  const release = f.host.waitForRetentionRelease('renderer:1', 'task', f.viewId, earliest, true);
  const hidden = await f.poll(initial.at(-1)!.seq);
  expect(hidden.at(-1)?.message).toMatchObject({
    method: 'ui/notifications/host-context-changed', params: { cindy: { window: { visible: false } } },
  });
  const nextPoll = f.poll(hidden.at(-1)!.seq);
  if (reason === 'expiry') {
    await vi.advanceTimersByTimeAsync(30_000);
  } else {
    for (const caller of ['renderer:2', 'renderer:3', 'renderer:4', 'renderer:5']) {
      const peer = await f.host.open(caller, 'task', 'card', {});
      await f.host.setSuspended(caller, 'task', peer.viewId, true, true);
      void f.host.waitForRetentionRelease(caller, 'task', peer.viewId, earliest, true, earliest);
    }
  }
  await expect(release).resolves.toBe(true);
  const closed = vi.fn();
  const close = handleMcpAppOperation(f.host, 'renderer:1', 'task', {
    op: 'teardown', viewId: f.viewId, retentionRelease: true,
  }, { supply() {} }).then(closed);
  const [event] = await nextPoll;
  const teardown = event?.message;
  if (!teardown || !('id' in teardown) || teardown.id === undefined) throw new Error('Missing teardown request');
  expect(teardown).toMatchObject({ method: 'ui/resource-teardown' });
  await f.dispatch({ jsonrpc: '2.0', method: 'tools/call', id: 81, params: { name: 'form', arguments: {} } });
  await f.dispatch({ jsonrpc: '2.0', id: 'unrelated', result: {} });
  expect(closed).not.toHaveBeenCalled();
  const stale = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 80, params: { state: { draft: 'stale' } } };
  await expect(handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', f.viewId, {
    op: 'message', retainedTeardownId: null, message: stale,
  }, async () => {})).resolves.toEqual({ retainedSaveDeferred: true });
  await handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', f.viewId, {
    op: 'message', retainedTeardownId: 'other-teardown', message: stale,
  }, async () => {});
  expect(save).not.toHaveBeenCalled();
  await handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', f.viewId, {
    op: 'message', retainedTeardownId: teardown.id, message: { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 82, params: { state: { draft: 'last' } } },
  }, async () => {});
  await handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', f.viewId, {
    op: 'message', retainedTeardownId: teardown.id, message: { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 83, params: { state: { draft: 'second' } } },
  }, async () => {});
  await vi.advanceTimersByTimeAsync(0);
  await expect(f.poll(event.seq)).resolves.toEqual([expect.objectContaining({ message: { jsonrpc: '2.0', id: 82, result: {} } })]);
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ json: '{"draft":"last"}' }));
  expect(f.methods.callTool).not.toHaveBeenCalled();
  await f.dispatch({ jsonrpc: '2.0', id: teardown.id, result: {} });
  await vi.advanceTimersByTimeAsync(0);
  expect(closed).toHaveBeenCalledOnce();
  await close;
  await expect(f.poll(event.seq)).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
});

it.each(['empty batch', 'discarded batch'] as const)(
  'delivers retained teardown and the save receipt without retrying the client poll after a %s', async batch => {
    const caller = 'renderer:1';
    let visible = true;
    let changed = () => {};
    const save = vi.fn(async () => {});
    const f = await fixture(caller, true, undefined, {
      viewState: () => ({ read: async () => null, save }),
      localPluginEnvironment: () => ({
        read: () => ({ region: 'global', window: { visible, focused: visible } }),
        subscribe(callback) { changed = callback; return () => {}; },
      }),
    });
    vi.mocked(AppBridge.prototype.teardownResource).mockRestore();
    const initial = await f.poll(0);
    vi.useFakeTimers();
    visible = false;
    changed();
    const hidden = await f.poll(initial.at(-1)!.seq);
    expect(hidden.at(-1)?.message).toMatchObject({
      method: 'ui/notifications/host-context-changed', params: { cindy: { window: { visible: false } } },
    });

    const transport = f.host['views'].get(f.viewId)!.transport;
    const transportPoll = transport.poll.bind(transport);
    const entered = deferred<void>();
    const poll = vi.spyOn(transport, 'poll').mockImplementation(cursor => {
      const batch = transportPoll(cursor);
      entered.resolve();
      return batch;
    });
    const delivered = vi.fn();
    const cursor = hidden.at(-1)!.seq;
    const pending = f.poll(cursor).then(events => { delivered(events); return events; });
    await entered.promise;
    await f.host.setSuspended(caller, 'task', f.viewId, true, true);
    const release = f.host.waitForRetentionRelease(caller, 'task', f.viewId, Date.now(), true);
    if (batch === 'discarded batch') await transport.send({ jsonrpc: '2.0', id: 70, result: {} });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(poll).toHaveBeenCalledExactlyOnceWith(cursor);
    expect(f.host['views'].get(f.viewId)?.resumeWaiters.size).toBe(1);
    expect(delivered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(release).resolves.toBe(true);

    const teardownResource = AppBridge.prototype.teardownResource;
    const teardownReady = deferred<void>();
    vi.spyOn(AppBridge.prototype, 'teardownResource').mockImplementation(async function (
      this: AppBridge, ...args
    ) {
      await teardownReady.promise;
      return teardownResource.apply(this, args);
    });
    const close = f.host.teardown(caller, 'task', f.viewId, false, true);
    await vi.advanceTimersByTimeAsync(0);
    const discardedCursor = cursor + (batch === 'discarded batch' ? 1 : 0);
    expect(poll.mock.calls).toEqual([[cursor], [discardedCursor]]);
    await transport.send({ jsonrpc: '2.0', id: 71, result: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.mock.calls).toEqual([[cursor], [discardedCursor], [discardedCursor + 1]]);
    expect(delivered).not.toHaveBeenCalled();

    teardownReady.resolve();
    const events = await pending;
    expect(events).toHaveLength(1);
    const [event] = events;
    const teardown = event.message;
    expect(teardown).toMatchObject({ method: 'ui/resource-teardown', id: expect.anything() });
    if (!teardown || !('id' in teardown) || teardown.id === undefined) throw new Error('Missing teardown ID');

    const receipt = f.poll(event.seq);
    await transport.send({ jsonrpc: '2.0', id: 72, result: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.mock.calls.slice(-2)).toEqual([[event.seq], [event.seq + 1]]);
    await handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', f.viewId, {
      op: 'message', retainedTeardownId: teardown.id, message: { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 73, params: { state: { draft: 'last' } } },
    }, async () => {});
    await handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', f.viewId, {
      op: 'message', retainedTeardownId: teardown.id, message: { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 74, params: { state: { draft: 'duplicate' } } },
    }, async () => {});
    await expect(receipt).resolves.toEqual([expect.objectContaining({ message: { jsonrpc: '2.0', id: 73, result: {} } })]);
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ json: '{"draft":"last"}' }));
    await f.dispatch({ jsonrpc: '2.0', id: teardown.id, result: {} });
    await close;
  },
);

it('defers local tools and resource reads, pauses poll reads, and executes each once after resume', async () => {
  const f = await fixture('renderer:1', true);
  const assertPlugin = vi.spyOn(f.config.plugin!, 'assertCurrent');
  f.methods.callTool.mockResolvedValue({ content: [] });
  f.methods.readResource.mockResolvedValue({ contents: [] });
  const initial = await f.poll(0);
  await f.host.setSuspended('renderer:1', 'task', f.viewId, true);
  f.readCard.mockClear(); f.methods.tools.mockClear(); assertPlugin.mockClear();
  await f.dispatch({ jsonrpc: '2.0', id: 301, method: 'tools/call', params: { name: 'form', arguments: {} } });
  await f.dispatch({ jsonrpc: '2.0', id: 302, method: 'resources/read', params: { uri: 'data://private' } });
  const poll = f.poll(initial.at(-1)!.seq);
  f.host.context('renderer:1', 'task', f.viewId, { theme: 'dark' });
  f.notify(); f.notify();
  await Promise.resolve();
  expect(f.readCard).not.toHaveBeenCalled();
  expect(assertPlugin).not.toHaveBeenCalled();
  expect(f.methods.callTool).not.toHaveBeenCalled();
  expect(f.methods.readResource).not.toHaveBeenCalled();
  expect(f.outgoing).toEqual([]);
  await f.host.setSuspended('renderer:1', 'task', f.viewId, false);
  await vi.waitFor(() => {
    expect(f.methods.callTool).toHaveBeenCalledOnce();
    expect(f.methods.readResource).toHaveBeenCalledOnce();
    expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 301, result: { content: [] } }));
    expect(f.outgoing).toContainEqual(expect.objectContaining({ id: 302, result: { contents: [] } }));
  }, { interval: 1 });
  await poll;
  await f.host.setSuspended('renderer:1', 'task', f.viewId, false);
  expect(f.methods.callTool).toHaveBeenCalledOnce();
});

it.each([false, true])('evicts the least recently interacted with when a fifth plugin window retains a view (window hidden=%s)', async windowHidden => {
  const hiddenCallers = new Set<string>();
  const { host, viewId, peerConfigs } = await fixture('renderer:1', true, undefined, {
    uninitialized: true,
    peerPluginInstances: ['second', 'third', 'fourth', 'fifth'],
    localPluginEnvironment: caller => ({
      read: () => {
        const visible = !hiddenCallers.has(caller);
        return { region: 'global', window: { visible, focused: visible } };
      },
      subscribe: () => () => {},
    }),
  });
  vi.useFakeTimers();
  const offscreenSince = Date.now() - 100;
  const retain = async (caller: string, id: string, since: number, interaction: number) => {
    if (windowHidden) hiddenCallers.add(caller);
    await host.setSuspended(caller, 'task', id, true, windowHidden);
    return { evict: host.waitForRetentionRelease(caller, 'task', id, since, windowHidden, interaction) };
  };
  const first = await retain('renderer:1', viewId, offscreenSince, offscreenSince - 10);
  const open = (caller: string, config: AppServerConfig) => host.openResource(caller, 'task', {
    id: 'form', title: 'Form', serverId: config.id, serverRevision: appServerRevision(config),
    resourceUri: 'ui://form', assertCurrent() {},
  }, {});
  const second = await open('renderer:2', peerConfigs[0]);
  const idle = await retain('renderer:2', second.viewId, offscreenSince + 1, offscreenSince - 20);
  const third = await open('renderer:3', peerConfigs[1]);
  const thirdRetained = await retain('renderer:3', third.viewId, offscreenSince + 2, offscreenSince - 8);
  const fourth = await open('renderer:4', peerConfigs[2]);
  const fourthRetained = await retain('renderer:4', fourth.viewId, offscreenSince + 3, offscreenSince - 5);
  const fifth = await open('renderer:5', peerConfigs[3]);
  const recent = await retain('renderer:5', fifth.viewId, offscreenSince + 4, offscreenSince - 1);
  await expect(idle.evict).resolves.toBe(true);
  hiddenCallers.delete('renderer:1');
  await host.setSuspended('renderer:1', 'task', viewId, false);
  await expect(first.evict).resolves.toBe(false);
  await host.releaseCaller('renderer:3');
  await host.releaseCaller('renderer:4');
  await host.releaseCaller('renderer:5');
  await expect(thirdRetained.evict).resolves.toBe(false);
  await expect(fourthRetained.evict).resolves.toBe(false);
  await expect(recent.evict).resolves.toBe(false);
});

it('keeps custom MCP out of the host retention pool', async () => {
  const f = await fixture('renderer:1');
  await f.host.setSuspended('renderer:1', 'task', f.viewId, true);
  await expect(f.host.waitForRetentionRelease('renderer:1', 'task', f.viewId, Date.now())).resolves.toBe(false);
  await expect(f.host.assertViewAuthorized('renderer:1', 'task', f.viewId)).resolves.toBeUndefined();
});

it('reaps ordinary views after more than 60 seconds idle on the next sweep', async () => {
  vi.useFakeTimers();
  const caller = 'renderer:1';
  const disposeDocument = vi.fn();
  const { host, viewId } = await fixture(caller, true, undefined, { uninitialized: true, disposeDocument });
  const active = await host.open(caller, 'task', 'active-card', {});
  await vi.advanceTimersByTimeAsync(60_000);
  expect(disposeDocument).not.toHaveBeenCalled();
  host.context(caller, 'task', active.viewId, { theme: 'dark' });

  await vi.advanceTimersByTimeAsync(30_000);
  expect(disposeDocument).toHaveBeenCalledExactlyOnceWith(viewId);
  await expect(host.assertViewAuthorized(caller, 'task', viewId)).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');

  await vi.advanceTimersByTimeAsync(30_000);
  expect(disposeDocument).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(disposeDocument.mock.calls).toEqual([[viewId], [active.viewId]]);
  await expect(host.assertViewAuthorized(caller, 'task', active.viewId)).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
});

it('caps each device at four views and restores only the released caller’s capacity', async () => {
  const caller = 'device:phone';
  const other = 'device:tablet';
  const { host, viewId } = await fixture(caller, false, undefined, { uninitialized: true });
  for (let i = 1; i < 4; i++) await host.open(caller, 'task', String(i), {});
  await expect(host.open(caller, 'task', 'overflow', {})).rejects.toThrow('MCP_APP_VIEW_LIMIT');
  const peer = await host.open(other, 'other-task', 'card', {});
  await host.teardown(other, 'other-task', peer.viewId);
  await expect(host.open(caller, 'task', 'overflow', {})).rejects.toThrow('MCP_APP_VIEW_LIMIT');
  await host.teardown(caller, 'task', viewId);
  await expect(host.open(caller, 'task', 'replacement', {})).resolves.toHaveProperty('viewId');
  await expect(host.open(caller, 'task', 'overflow', {})).rejects.toThrow('MCP_APP_VIEW_LIMIT');
});

it.each(['timeout', 'owner switch'])('releases a retained close without replaying requests after %s', async ending => {
  let visible = true;
  const save = vi.fn(async () => {});
  const f = await fixture('renderer:1', true, undefined, {
    viewState: () => ({ read: async () => null, save }),
    localPluginEnvironment: () => ({
      read: () => ({ region: 'global', window: { visible, focused: visible } }),
      subscribe: () => () => {},
    }),
  });
  vi.mocked(AppBridge.prototype.teardownResource).mockRestore();
  const caller = 'renderer:1';
  const initial = await f.poll(0);
  vi.useFakeTimers();
  visible = false;
  await f.host.setSuspended(caller, 'task', f.viewId, true, true);
  const release = f.host.waitForRetentionRelease(caller, 'task', f.viewId, Date.now(), true);
  const hidden = await f.poll(initial.at(-1)!.seq);
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(release).resolves.toBe(true);
  const request = f.poll(hidden.at(-1)!.seq);
  const closed = vi.fn();
  const close = f.host.teardown(caller, 'task', f.viewId, false, true).then(closed);
  const events = await request;
  expect(events).toEqual([expect.objectContaining({
    message: expect.objectContaining({ method: 'ui/resource-teardown' }),
  })]);
  expect(closed).not.toHaveBeenCalled();
  const waiting = f.poll(events.at(-1)!.seq);
  const unavailable = expect(waiting).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  await vi.advanceTimersByTimeAsync(0);
  if (ending === 'owner switch') {
    f.revoke('owner');
    const reset = f.host.reset();
    await expect(f.dispatch({
      jsonrpc: '2.0', id: 33, method: 'cindy/view-state/set', params: { state: { draft: 'stale' } },
    })).rejects.toThrow(/MCP_APP_(?:OWNER_CHANGED|VIEW_UNAVAILABLE)/);
    await vi.advanceTimersByTimeAsync(1_000);
    await reset;
  } else {
    await vi.advanceTimersByTimeAsync(999);
    expect(closed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
  }
  await close;
  await unavailable;
  expect(closed).toHaveBeenCalledOnce();
  expect(f.methods.callTool).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  await expect(f.poll(0)).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  await expect(f.host.open(caller, 'task', 'replacement', {})).resolves.toHaveProperty('viewId');
});

it('a foreground plugin waits for actual teardown in its own full window even when suspension comes later', async () => {
  const { host, viewId } = await fixture('renderer:1', true, undefined, { uninitialized: true });
  const caller = 'renderer:1';
  const offscreenSince = Date.now() - 100;
  const other = await host.open('renderer:2', 'task', 'card', {});
  await host.setSuspended('renderer:2', 'task', other.viewId, true);
  const otherEvicted = host.waitForRetentionRelease('renderer:2', 'task', other.viewId, offscreenSince);
  for (let i = 1; i < 16; i++) await host.open(caller, 'task', String(i), {});
  const open = () => host.open(caller, 'task', 'foreground', {});
  await expect(open()).rejects.toThrow('MCP_APP_VIEW_LIMIT');
  const stop = host.requestRetainedViewSlot(caller);
  await host.setSuspended(caller, 'task', viewId, true);
  await expect(host.waitForRetentionRelease(caller, 'task', viewId, offscreenSince)).resolves.toBe(true);
  await expect(open()).rejects.toThrow('MCP_APP_VIEW_LIMIT');
  await host.teardown(caller, 'task', viewId);
  await expect(open()).resolves.toHaveProperty('viewId');
  stop();
  await host.setSuspended('renderer:2', 'task', other.viewId, false);
  await expect(otherEvicted).resolves.toBe(false);
});

it.each(['teardown', 'revoked-before-close', 'account', 'disabled', 'revision', 'permission'] as const)(
  'drops retained requests on %s without affecting another caller', async reason => {
    const f = await fixture('renderer:1', true);
    const runtime = createMcpAppsRuntime();
    runtime.setMcpAppsHost(f.host);
    const original = { ...f.config, plugin: { ...f.config.plugin! } };
    runtime.replacePluginAppServers(new Map([[f.config.id, () => original]]));
    const peer = await f.host.open('device:healthy', 'task', 'other-card', {});
    await f.host.setSuspended('renderer:1', 'task', f.viewId, true);
    const retention = f.host.waitForRetentionRelease('renderer:1', 'task', f.viewId, Date.now());
    await f.dispatch({ jsonrpc: '2.0', id: 401, method: 'tools/call', params: { name: 'form' } });
    if (reason === 'teardown') await f.host.teardown('renderer:1', 'task', f.viewId, true);
    else if (reason === 'revoked-before-close') {
      f.revoke('server');
      await expect(f.host.teardown('renderer:1', 'task', f.viewId)).rejects.toThrow('MCP_APP_SERVER_CHANGED');
      await expect(f.poll(0)).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
    } else if (reason === 'account') { f.revoke('owner'); runtime.resetAppServers(); }
    else {
      if (reason === 'revision') f.config.plugin!.revision = 'two';
      if (reason === 'disabled') f.revoke('server');
      if (reason === 'permission') f.config.plugin!.assertCurrent = () => { throw new Error('MCP_PLUGIN_UNAVAILABLE'); };
      runtime.replacePluginAppServers(reason === 'revision' ? new Map([[f.config.id, () => f.config]]) : new Map());
    }
    expect(f.methods.callTool).not.toHaveBeenCalled();
    await expect(f.host.setSuspended('renderer:1', 'task', f.viewId, false)).rejects.toThrow();
    await expect(retention).resolves.toBe(false);
    if (reason === 'teardown') await expect(f.host.assertViewAuthorized('device:healthy', 'task', peer.viewId)).resolves.toBeUndefined();
  },
);

it('bounds deferred page messages and denies nonlocal and foreign View suspension', async () => {
  const f = await fixture();
  await expect(f.host.setSuspended('device:phone', 'task', f.viewId, true)).rejects.toThrow('MCP_APP_OWNER_ONLY');
  await expect(f.host.setSuspended('renderer:other', 'task', f.viewId, true)).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  await f.host.setSuspended('renderer:1', 'task', f.viewId, true);
  await expect(f.host.waitForRetentionRelease('renderer:1', 'task', f.viewId, Date.now())).resolves.toBe(false);
  for (let i = 0; i < 32; i++) await f.dispatch({ jsonrpc: '2.0', id: 500 + i, method: 'tools/list' });
  await expect(f.dispatch({ jsonrpc: '2.0', id: 600, method: 'tools/list' })).rejects.toThrow('MCP_APP_BACKPRESSURE');
  await expect(f.poll(0)).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
});

it('replays one latest host context after a suspended draft changes', async () => {
  const f = await fixture('renderer:1', true);
  f.outgoing.length = 0;
  await f.host.setSuspended('renderer:1', 'task', f.viewId, true);
  f.host.context('renderer:1', 'task', f.viewId, {
    theme: 'dark',
    containerDimensions: { width: 420, height: 280 },
  });
  expect(f.outgoing).toEqual([]);
  await f.host.setSuspended('renderer:1', 'task', f.viewId, false);
  const updates = f.outgoing.filter(
    (message) => 'method' in message && message.method === 'ui/notifications/host-context-changed',
  );
  expect(updates).toHaveLength(1);
  expect(updates[0]).toMatchObject({
    params: { theme: 'dark', containerDimensions: { width: 420, height: 280 } },
  });
});

it('does not send a context update after resume when suspended context did not change', async () => {
  const f = await fixture('renderer:1', true);
  f.outgoing.length = 0;
  await f.host.setSuspended('renderer:1', 'task', f.viewId, true);
  await f.host.setSuspended('renderer:1', 'task', f.viewId, false);
  expect(
    f.outgoing.filter(
      (message) =>
        'method' in message && message.method === 'ui/notifications/host-context-changed',
    ),
  ).toHaveLength(0);
});

it('rejects a waiting poll when normal close drops queued work', async () => {
  const f = await fixture('renderer:1', true);
  const initial = await f.poll(0);
  await f.host.setSuspended('renderer:1', 'task', f.viewId, true);
  const waiting = f.poll(initial.at(-1)!.seq);
  await f.host.teardown('renderer:1', 'task', f.viewId, true);
  await expect(waiting).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  expect(f.methods.callTool).not.toHaveBeenCalled();
});

const retentionModes = [false, true].map(retentionV2 => ({ retentionV2 }));

function withRetentionModes<T extends object>(scenarios: T[]) {
  return retentionModes.flatMap(mode => scenarios.map(scenario => ({ ...scenario, ...mode })));
}

it.each(withRetentionModes([
  { windowHidden: false, resource: false, duration: 15_000 },
  { windowHidden: true, resource: false, duration: 30_000 },
  { windowHidden: true, resource: true, duration: 60_000 },
]))('matches the Host retention deadline from the original departure ($duration ms, v2=$retentionV2)', async input => {
  const disposeDocument = vi.fn();
  const caller = 'renderer:1';
  const f = await fixture(caller, true, undefined, {
    uninitialized: true, disposeDocument, retentionV2: input.retentionV2,
    localPluginEnvironment: () => ({
      read: () => ({ region: 'global', window: { visible: !input.windowHidden, focused: !input.windowHidden } }),
      subscribe: () => () => {},
    }),
  });
  const viewId = input.resource ? (await f.host.openResource(caller, 'task', {
    id: 'named', title: 'Named', serverId: f.config.id, serverRevision: appServerRevision(f.config),
    resourceUri: 'ui://form', assertCurrent() {},
  }, {})).viewId : f.viewId;
  vi.useFakeTimers();
  const offscreenSince = Date.now();
  await vi.advanceTimersByTimeAsync(700);
  await f.host.setSuspended(caller, 'task', viewId, true, input.windowHidden);
  const view = { viewId, caller, owner: 'owner', generation: 1, lastInteractionAt: 0 };
  const decision = decideMcpAppRetention([], view, { layer: 'host',
    ...input, now: Date.now(), offscreenSince, plugin: true, suspended: true,
    hiddenSuspended: input.windowHidden, resuming: false, closing: false, waitingForThisCaller: false,
  });
  const observed = vi.fn();
  const release = f.host.waitForRetentionRelease(caller, 'task', viewId, offscreenSince, input.windowHidden)
    .then(observed);
  const expiresAt = decision.retained[0].expiresAt;
  expect(expiresAt).toBe(offscreenSince + input.duration);
  const expire = () => finishMcpAppRetention(decision.retained, { ...view, now: Date.now(), event: 'timer' });
  await vi.advanceTimersByTimeAsync(expiresAt - Date.now() - 1);
  expect(expire().close).toBeUndefined();
  expect(observed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(expire().close?.entry.viewId).toBe(viewId);
  await release;
  expect(observed).toHaveBeenCalledExactlyOnceWith(true);
  expect(disposeDocument).not.toHaveBeenCalled();
  await f.host.teardown(caller, 'task', viewId, false, input.windowHidden);
  expect(disposeDocument).toHaveBeenCalledExactlyOnceWith(viewId);
});

it.each(retentionModes)('matches desktop plugin eviction and leaves custom MCP outside the Host pool (v2=$retentionV2)', async ({ retentionV2 }) => {
  const disposeDocument = vi.fn();
  const firstCaller = 'renderer:1';
  const f = await fixture(firstCaller, true, undefined, {
    uninitialized: true, peerPluginInstances: ['second', 'third', 'fourth', 'fifth'], disposeDocument, retentionV2, customMcpPeer: true,
  });
  const customConfig = f.peerConfigs[4];
  const custom = await f.host.openResource('renderer:2', 'task', {
    id: 'form', title: 'Form', serverId: customConfig.id, serverRevision: appServerRevision(customConfig),
    resourceUri: 'ui://form', assertCurrent() {},
  }, {});
  vi.useFakeTimers();
  const offscreenSince = Date.now();
  let retained: readonly McpAppRetentionEntry[] = [];
  const observed: string[] = [];
  const planned: string[] = [];
  const register = async (host: McpAppsHost, viewId: string, caller: string, plugin: boolean, lastInteractionAt: number) => {
    await host.setSuspended(caller, 'task', viewId, true);
    const decision = decideMcpAppRetention(retained, { viewId, caller, owner: 'owner', generation: 1, lastInteractionAt }, { layer: 'host',
      now: Date.now(), offscreenSince, plugin, suspended: true, hiddenSuspended: false,
      windowHidden: false, resource: false, resuming: false, closing: false, waitingForThisCaller: false,
    });
    retained = decision.retained;
    planned.push(...decision.evicted.map(entry => entry.viewId));
    const reply = host.waitForRetentionRelease(caller, 'task', viewId, offscreenSince, false, lastInteractionAt);
    void reply.then(evicted => { if (evicted) observed.push(viewId); });
    return { decision, reply };
  };
  const first = await register(f.host, f.viewId, firstCaller, true, offscreenSince - 10);
  const ignored = await register(f.host, custom.viewId, 'renderer:2', false, offscreenSince - 50);
  expect(ignored.decision.reply).toBe('resume');
  await expect(ignored.reply).resolves.toBe(false);
  const [second, third, fourth, fifth] = await Promise.all(['renderer:2', 'renderer:3', 'renderer:4', 'renderer:5'].map((caller, index) => {
    const config = f.peerConfigs[index];
    return f.host.openResource(caller, 'task', {
      id: 'form', title: 'Form', serverId: config.id, serverRevision: appServerRevision(config),
      resourceUri: 'ui://form', assertCurrent() {},
    }, {});
  }));
  const secondVisit = await register(f.host, second.viewId, 'renderer:2', true, offscreenSince - 20);
  const thirdVisit = await register(f.host, third.viewId, 'renderer:3', true, offscreenSince - 8);
  const fourthVisit = await register(f.host, fourth.viewId, 'renderer:4', true, offscreenSince - 5);
  const fifthVisit = await register(f.host, fifth.viewId, 'renderer:5', true, offscreenSince - 1);
  await expect(secondVisit.reply).resolves.toBe(true);
  expect(observed).toEqual(planned);
  expect(planned).toEqual([second.viewId]);
  expect(retained.map(entry => entry.viewId)).toEqual([f.viewId, third.viewId, fourth.viewId, fifth.viewId]);
  expect(disposeDocument).not.toHaveBeenCalled();
  await f.host.releaseCaller(firstCaller);
  await f.host.releaseCaller('renderer:3');
  await f.host.releaseCaller('renderer:4');
  await f.host.releaseCaller('renderer:5');
  await expect(first.reply).resolves.toBe(false);
  await expect(thirdVisit.reply).resolves.toBe(false);
  await expect(fourthVisit.reply).resolves.toBe(false);
  await expect(fifthVisit.reply).resolves.toBe(false);
  expect(disposeDocument.mock.calls.map(([id]) => id)).toEqual([f.viewId, third.viewId, fourth.viewId, fifth.viewId]);
});

it.each(withRetentionModes([{ caller: 'renderer:1', limit: 16 }, { caller: 'device:phone', limit: 4 }]))(
  'matches admission at the $caller limit and counts an evicted view until disposal (v2=$retentionV2)', async ({ caller, limit, retentionV2 }) => {
    const f = await fixture(caller, true, undefined, { uninitialized: true, retentionV2 });
    vi.useFakeTimers();
    const open = (id: string) => f.host.open(caller, 'task', id, {});
    const admission = (mountedForCaller: number, waiting = false) => decideMcpAppViewSlot([], {
      caller, owner: 'owner', mountedForCaller, waiting,
    }).admission;
    for (let i = 1; i < limit; i++) {
      expect(admission(i)).toBe('open');
      await expect(open(String(i))).resolves.toHaveProperty('viewId');
    }
    expect(admission(limit)).toBe('reject');
    await expect(open('foreground')).rejects.toThrow('MCP_APP_VIEW_LIMIT');
    if (caller.startsWith('renderer:')) {
      expect(admission(limit, true)).toBe('queue');
      const stop = f.host.requestRetainedViewSlot(caller);
      await f.host.setSuspended(caller, 'task', f.viewId, true);
      const since = Date.now();
      const hostDecision = decideMcpAppRetention([], {
        viewId: f.viewId, caller, owner: 'owner', generation: 1, lastInteractionAt: 0,
      }, { layer: 'host',
        now: since, offscreenSince: since, resource: false, plugin: true, windowHidden: false,
        suspended: true, hiddenSuspended: false, resuming: false, closing: false, waitingForThisCaller: true,
      });
      expect(hostDecision.consumedWaiter).toBe(true);
      await expect(f.host.waitForRetentionRelease(caller, 'task', f.viewId, since)).resolves.toBe(hostDecision.reply === 'evict');
      await expect(open('foreground')).rejects.toThrow('MCP_APP_VIEW_LIMIT');
      stop();
    }
    await f.host.teardown(caller, 'task', f.viewId);
    expect(admission(limit - 1)).toBe('open');
    await expect(open('foreground')).resolves.toHaveProperty('viewId');
  },
);

it.each(retentionModes)('evicts the least recently used retained view when the foreground asks for a slot (v2=$retentionV2)', async ({ retentionV2 }) => {
  const caller = 'renderer:1';
  const sessionId = 'task';
  const disposeDocument = vi.fn();
  const f = await fixture(caller, true, undefined, { uninitialized: true, retentionV2, disposeDocument });
  const open = (id: string) => f.host.open(caller, sessionId, id, {});
  const older = await open('older-interaction');
  for (let index = 2; index < 16; index++) await open(String(index));
  await expect(open('foreground')).rejects.toThrow('MCP_APP_VIEW_LIMIT');

  vi.useFakeTimers();
  const since = Date.now();
  const observeRelease = vi.fn();
  for (const [viewId, lastInteractionAt] of [[f.viewId, since - 1], [older.viewId, since - 10]] as const) {
    await f.host.setSuspended(caller, sessionId, viewId, true);
    void f.host.waitForRetentionRelease(caller, sessionId, viewId, since, false, lastInteractionAt)
      .then(evicted => observeRelease(viewId, evicted));
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(observeRelease).not.toHaveBeenCalled();

  const stop = f.host.requestRetainedViewSlot(caller);
  await vi.advanceTimersByTimeAsync(0);
  expect(observeRelease).toHaveBeenCalledExactlyOnceWith(older.viewId, true);
  expect(disposeDocument).not.toHaveBeenCalled();
  await expect(open('foreground')).rejects.toThrow('MCP_APP_VIEW_LIMIT');

  await f.host.teardown(caller, sessionId, older.viewId);
  expect(disposeDocument).toHaveBeenCalledExactlyOnceWith(older.viewId);
  await expect(open('foreground')).resolves.toHaveProperty('viewId');
  await f.host.setSuspended(caller, sessionId, f.viewId, false);
  expect(observeRelease.mock.calls).toEqual([[older.viewId, true], [f.viewId, false]]);
  stop();
});

it.each(withRetentionModes(['reply', 'timeout', 'owner switch'].map(ending => ({ ending }))))(
  'matches saved drafts and actual disposal during retained close with $ending (v2=$retentionV2)', async ({ ending, retentionV2 }) => {
  let visible = true;
  const caller = 'renderer:1';
  const save = vi.fn(async () => {});
  const disposeDocument = vi.fn();
  const f = await fixture(caller, true, undefined, {
    disposeDocument, retentionV2, viewState: () => ({ read: async () => null, save }),
    localPluginEnvironment: () => ({
      read: () => ({ region: 'global', window: { visible, focused: visible } }), subscribe: () => () => {},
    }),
  });
  vi.mocked(AppBridge.prototype.teardownResource).mockRestore();
  const initial = await f.poll(0);
  vi.useFakeTimers();
  visible = false;
  await f.host.setSuspended(caller, 'task', f.viewId, true, true);
  const retention = f.host.waitForRetentionRelease(caller, 'task', f.viewId, Date.now(), true);
  const hidden = await f.poll(initial.at(-1)!.seq);
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(retention).resolves.toBe(true);
  expect(disposeDocument).not.toHaveBeenCalled();
  const request = f.poll(hidden.at(-1)!.seq);
  const deadline = Date.now() + 1_000;
  const closed = f.host.teardown(caller, 'task', f.viewId, false, true);
  const [event] = await request;
  const teardown = event?.message;
  if (!teardown || !('id' in teardown) || teardown.id === undefined) throw new Error('Missing teardown request');
  let close = { generation: 1, owner: 'owner', deadline, teardownId: teardown.id, saved: false, released: false };
  let saves = 0;
  let releases = 0;
  const replay = (event: 'save' | 'reply' | 'timeout' | 'dispose', owner = 'owner', replyId?: string | number) => {
    const next = decideMcpAppRetainedClose(close, { generation: 1, now: Date.now(), event, owner, replyId });
    close = next.close;
    saves += Number(next.save);
    releases += Number(next.release);
  };
  const message = (id: number) => ({ jsonrpc: '2.0' as const, method: 'cindy/view-state/set', id, params: { state: { id } } });
  if (ending === 'owner switch') {
    f.revoke('owner');
    const resetting = f.host.reset();
    replay('save', 'next-owner');
    await expect(f.dispatch(message(82))).rejects.toThrow(/MCP_APP_(?:OWNER_CHANGED|VIEW_UNAVAILABLE)/);
    replay('dispose', 'next-owner');
    await vi.advanceTimersByTimeAsync(1_000);
    await resetting;
  } else if (ending === 'timeout') {
    await vi.advanceTimersByTimeAsync(999);
    replay('timeout');
    expect(disposeDocument).toHaveBeenCalledTimes(releases);
    await vi.advanceTimersByTimeAsync(1);
    replay('timeout');
  } else {
    replay('reply', 'owner', 'unrelated');
    await f.dispatch({ jsonrpc: '2.0', id: 'unrelated', result: {} });
    expect(disposeDocument).toHaveBeenCalledTimes(releases);
    for (const id of [82, 83]) {
      replay('save');
      await handleMcpAppFrameOperation(f.host, caller, 'task', f.viewId, {
        op: 'message', retainedTeardownId: teardown.id, message: message(id),
      }, async () => {});
    }
    await vi.advanceTimersByTimeAsync(0);
    replay('reply', 'owner', teardown.id);
    await f.dispatch({ jsonrpc: '2.0', id: teardown.id, result: {} });
  }
  await closed;
  expect(save).toHaveBeenCalledTimes(saves);
  expect(disposeDocument).toHaveBeenCalledTimes(releases);
  expect(releases).toBe(1);
});

it.each(retentionModes)('matches the single latest buffered save on ordinary offscreen teardown (v2=$retentionV2)', async ({ retentionV2 }) => {
  const caller = 'renderer:1';
  const save = vi.fn(async () => {});
  const disposeDocument = vi.fn();
  const f = await fixture(caller, true, undefined, { disposeDocument, retentionV2, viewState: () => ({ read: async () => null, save }) });
  vi.useFakeTimers();
  await f.host.setSuspended(caller, 'task', f.viewId, true);
  const drafts = [{ draft: 'first' }, { draft: 'latest' }];
  for (const [index, state] of drafts.entries()) {
    await f.dispatch({ jsonrpc: '2.0', method: 'cindy/view-state/set', id: 82 + index, params: { state } });
  }
  expect(save).not.toHaveBeenCalled();
  const planned = chooseMcpAppSuspendedSave(drafts, false);
  const closed = f.host.teardown(caller, 'task', f.viewId, true);
  await vi.advanceTimersByTimeAsync(0);
  await closed;
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ json: JSON.stringify(planned) }));
  expect(planned).toEqual(drafts[1]);
  expect(chooseMcpAppSuspendedSave(drafts, true)).toBeUndefined();
  expect(disposeDocument).toHaveBeenCalledExactlyOnceWith(f.viewId);
});

it('rejects ui/message while suspended and never replays it on resume', async () => {
  const sendMessage = vi.fn(async () => {});
  const f = await fixture('renderer:1', true, '<p>Card</p>', { sendMessage });
  const initial = await f.poll(0);
  await f.host.setSuspended('renderer:1', 'task', f.viewId, true);
  await f.dispatch({
    jsonrpc: '2.0', id: 901, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: 'Hidden' }] },
  });
  expect(sendMessage).not.toHaveBeenCalled();
  await f.host.setSuspended('renderer:1', 'task', f.viewId, false);
  const events = await f.poll(initial.at(-1)!.seq);
  expect(events.map(event => event.message)).toContainEqual({
    jsonrpc: '2.0', id: 901, error: { code: -32000, message: 'MCP_APP_VIEW_UNAVAILABLE' },
  });
  expect(sendMessage).not.toHaveBeenCalled();
});

it('serializes in-flight ui/message per View and enforces per-view and per-session rate limits', async () => {
  let releaseFirst!: () => void;
  let blockFirst = true;
  const sendMessage = vi.fn(async () => {
    if (!blockFirst) return;
    blockFirst = false;
    await new Promise<void>(resolve => { releaseFirst = resolve; });
  });
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await fixture('renderer:1', true, '<p>Card</p>', { sendMessage });
  const msg = (id: number, text = `m-${id}`): JSONRPCMessage => ({
    jsonrpc: '2.0', id, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text }] },
  });

  const first = f.dispatch(msg(1));
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
  await f.dispatch(msg(2));
  await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({
    id: 2, error: expect.objectContaining({ message: expect.stringContaining('MCP_APP_MESSAGE_RATE_LIMITED') }),
  })));
  releaseFirst();
  await first;
  await vi.waitFor(() => expect(f.outgoing).toContainEqual({ jsonrpc: '2.0', id: 1, result: {} }));

  for (let id = 3; id <= 7; id++) {
    await f.dispatch(msg(id));
    await vi.waitFor(() => expect(f.outgoing).toContainEqual({ jsonrpc: '2.0', id, result: {} }));
  }
  await f.dispatch(msg(8));
  await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({
    id: 8, error: expect.objectContaining({ message: expect.stringContaining('MCP_APP_MESSAGE_RATE_LIMITED') }),
  })));
  expect(sendMessage).toHaveBeenCalledTimes(6);

  const openReadyView = async (sessionId: string, cardId: string) => {
    const doc = await f.host.open('renderer:1', sessionId, cardId, {});
    await f.host.dispatch('renderer:1', sessionId, doc.viewId, {
      jsonrpc: '2.0', id: 1, method: 'ui/initialize',
      params: { protocolVersion: '2026-01-26', appInfo: { name: 'App', version: '1' }, appCapabilities: {} },
    });
    await f.host.dispatch('renderer:1', sessionId, doc.viewId, { jsonrpc: '2.0', method: 'ui/notifications/initialized' });
    return doc.viewId;
  };
  const secondView = await openReadyView('task', 'card-2');
  for (let id = 10; id < 16; id++) {
    await f.host.dispatch('renderer:1', 'task', secondView, msg(id));
    await vi.waitFor(() => expect(f.outgoing).toContainEqual({ jsonrpc: '2.0', id, result: {} }));
  }
  const thirdView = await openReadyView('task', 'card-3');
  await f.host.dispatch('renderer:1', 'task', thirdView, msg(20));
  await vi.waitFor(() => expect(f.outgoing).toContainEqual(expect.objectContaining({
    id: 20, error: expect.objectContaining({ message: expect.stringContaining('MCP_APP_MESSAGE_RATE_LIMITED') }),
  })));
  expect(sendMessage).toHaveBeenCalledTimes(12);

  const otherSessionView = await openReadyView('other-task', 'card-other');
  await f.host.dispatch('renderer:1', 'other-task', otherSessionView, msg(21));
  await vi.waitFor(() => expect(f.outgoing).toContainEqual({ jsonrpc: '2.0', id: 21, result: {} }));
  expect(sendMessage).toHaveBeenCalledTimes(13);

  now += 60_001;
  await f.dispatch(msg(22));
  await vi.waitFor(() => expect(f.outgoing).toContainEqual({ jsonrpc: '2.0', id: 22, result: {} }));
  expect(sendMessage).toHaveBeenCalledTimes(14);
});

it('retains session ui/message rate tracking when a sweep runs during async admission validation', async () => {
  const sendMessage = vi.fn(async () => {});
  const f = await fixture('renderer:1', true, '<p>Card</p>', { sendMessage });
  const card = await f.readCard();
  const delayedCard = deferred<McpAppRecord>();
  f.readCard.mockImplementationOnce(async () => card).mockImplementationOnce(() => delayedCard.promise);
  vi.useFakeTimers();

  const msg = (id: number): JSONRPCMessage => ({
    jsonrpc: '2.0', id, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: `m-${id}` }] },
  });
  const first = f.dispatch(msg(1));
  await vi.advanceTimersByTimeAsync(30_000);
  delayedCard.resolve(card);
  await first;
  await vi.advanceTimersByTimeAsync(0);
  expect(f.outgoing).toContainEqual({ jsonrpc: '2.0', id: 1, result: {} });

  const openReadyView = async (cardId: string) => {
    const doc = await f.host.open('renderer:1', 'task', cardId, {});
    await f.host.dispatch('renderer:1', 'task', doc.viewId, {
      jsonrpc: '2.0', id: 1, method: 'ui/initialize',
      params: { protocolVersion: '2026-01-26', appInfo: { name: 'App', version: '1' }, appCapabilities: {} },
    });
    await f.host.dispatch('renderer:1', 'task', doc.viewId, { jsonrpc: '2.0', method: 'ui/notifications/initialized' });
    await vi.advanceTimersByTimeAsync(0);
    return doc.viewId;
  };
  const secondView = await openReadyView('card-sweep-2');
  const thirdView = await openReadyView('card-sweep-3');
  for (let id = 2; id <= 7; id++) {
    await f.host.dispatch('renderer:1', 'task', secondView, msg(id));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.outgoing).toContainEqual({ jsonrpc: '2.0', id, result: {} });
  }
  for (let id = 8; id <= 12; id++) {
    await f.host.dispatch('renderer:1', 'task', thirdView, msg(id));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.outgoing).toContainEqual({ jsonrpc: '2.0', id, result: {} });
  }
  await f.host.dispatch('renderer:1', 'task', thirdView, msg(13));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.outgoing).toContainEqual(expect.objectContaining({
    id: 13, error: expect.objectContaining({ message: expect.stringContaining('MCP_APP_MESSAGE_RATE_LIMITED') }),
  }));
  expect(sendMessage).toHaveBeenCalledTimes(12);
});
