import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import path from 'node:path';
import { McpAppsHost, type McpAppResourceBinding } from '../host.js';
import { handleMcpAppOperation } from '../operations.js';
import { sharedPluginConnectionCount, type AppConnection, type AppServerConfig } from '../connection.js';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { pluginAppResult } from '../pluginCards.js';
import { PluginAppFiles } from '../pluginFiles.js';
import { createPluginAppTransport, PLUGIN_PAGE_TICKET } from '../pluginServer.js';
import {
  createPageProgressRelay,
  restorePluginPageSession,
  withPluginPageTicket,
  type PluginPageCall,
} from '../pluginPageCall.js';
import { createSessionOptionsReconciler, type SessionExecutionRow } from '../../maker-ipc/sessionOptionsReconciler.js';
import type { MakerSessionCreateOpts } from '../../maker-ipc/sessionRequest.js';

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});
const tools = ['open', 'save', 'model_only'].map((name) => ({
  name,
  description: name,
  parameters: { type: 'object' as const },
}));
const ui = {
    resources: [{
            uri: "ui://planner",
            file: 'ui/planner.html',
            csp: { connectDomains: ['https://api.example.com'] },
            prefersBorder: true,
            domain: "retained.example", permissions: { camera: {} }
        }],
    tools: { open: { resourceUri: "ui://planner" }, save: { visibility: ['app' as const] } }
};
async function fixture() {
  let current = true;
  let finish: (() => void) | undefined;
  let called: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    called = resolve;
  });
  const events: Array<string | null> = [];
  const grants: PluginPageCall[] = [];
  const assertCurrent = () => {
    if (!current) throw new Error('MCP_APP_SERVER_CHANGED');
  };
  const client = new Client(
    { name: 'host', version: '1' },
    { capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } },
  );
  clients.push(client);
  await client.connect(
    createPluginAppTransport({
      instance: 'demo',
      revision: 'v1',
      tools,
      ui,
      hosts: ['api.example.com'],
      assertCurrent,
      readHtml: (html) => `<html>${html}</html>`,
      call: async (grant, args) => {
        events.push(grant.sessionId);
        grants.push(grant);
        called?.();
        if (args.wait)
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
        return { content: [{ type: 'text', text: JSON.stringify(args) }] };
      },
    }),
  );
  const grant: PluginPageCall = {
    instance: 'demo',
    revision: 'v1',
    tool: 'save',
    sessionId: 'task-a',
    clientId: 'card-a',
    assertCurrent: async () => assertCurrent(),
  };
  return {
    client,
    grant,
    events,
    grants,
    started,
    revoke: () => {
      current = false;
    },
    finish: () => finish?.(),
  };
}
describe('plugin virtual App server', () => {
  it.each([null, 'task', 'plugin-task'])('opens and calls a named plugin page outside legacy page approval (%s)', async sessionId => {
    const pageSession = sessionId === 'plugin-task';
    const caller = pageSession ? 'device:browser-provider' : 'renderer:1';
    const { client, grant, events, grants } = await fixture();
    const config: AppServerConfig = { id: 'plugin-source', url: '', transport: 'in-process',
      plugin: { instance: grant.instance, revision: grant.revision, domains: ['https://api.example.com'],
        directory: '/installed/fixture', title: 'Named', trust: 'unverified', packageSha256: 'fixture',
        createTransport: () => { throw new Error('Use the fixture connection'); },
        browserFeatures: uri => sessionId && uri === 'ui://planner' ? ['worker', 'wasm'] : undefined,
        assetPage: () => sessionId === 'task' ? { file: 'ui/planner.html', assetRoot: 'ui' } : undefined,
        assertCurrent() {} } };
    const authorizeTool = vi.fn(async () => { throw new Error('Agent approval must not run'); });
    const host = new McpAppsHost({
      localPluginEnvironment: () => undefined,
      owner: () => owner, config: () => undefined,
      readCard: vi.fn(), writeCard: vi.fn(), sendMessage: vi.fn(), authorizeTool,
      pluginFiles: { describe: async () => null, read: async () => new Response(null, { status: 404 }) },
      connection: () => ({ tools: async () => (await client.listTools()).tools, getClient: async () => client,
        resource: async (uri: string) => ({ result: await client.readResource({ uri }), meta: {} }),
        listen: () => () => {}, close: async () => {} }) as unknown as AppConnection });
    const owner = {};
    try {
      const binding: McpAppResourceBinding = { config, id: 'named', title: 'Named',
        serverId: config.id, serverRevision: host.serverRevision(config), resourceUri: 'ui://planner', assertCurrent: grant.assertCurrent,
        readyWhen: 'document-load', ...(pageSession ? { pluginSession: true } : {}) };
      if (sessionId === 'task') {
        await expect(handleMcpAppOperation(host, 'device:viewer', sessionId, { op: 'open-session', context: {} },
          undefined, async () => binding))
          .rejects.toThrow('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
      }
      const document = await host.openResource(caller, sessionId, binding, {});
      expect(document.readyWhen).toBe(pageSession ? 'document-load' : undefined);
      await host.dispatch(caller, sessionId, document.viewId, { jsonrpc: '2.0', id: 1, method: 'ui/initialize',
        params: { protocolVersion: '2026-01-26', appInfo: { name: 'Named', version: '1' }, appCapabilities: {} } });
      const initial = await host.poll(caller, sessionId, document.viewId, 0);
      const response = initial.map(event => event.message).find(message => message && 'id' in message && message.id === 1);
      const advertised = response && 'result' in response ? response.result.hostCapabilities : undefined;
      expect(advertised).toBeDefined();
      if (sessionId === 'task') {
        expect(advertised).toMatchObject({ experimental: {
          'cindy/package-assets': { version: 1 },
          'cindy/browser-features': { version: 1, worker: true, wasm: true },
        } });
        expect(document.csp).toContain('worker-src blob:');
        expect(document.csp).toContain("'wasm-unsafe-eval'");
      } else {
        expect(advertised).not.toHaveProperty(['experimental', 'cindy/package-assets']);
        expect(advertised).not.toHaveProperty(['experimental', 'cindy/browser-features']);
        expect(document.csp).toContain("worker-src 'none'");
        expect(document.csp).not.toContain("'wasm-unsafe-eval'");
      }
      expect(document.csp).not.toContain("'unsafe-eval'");
      await host.dispatch(caller, sessionId, document.viewId, { jsonrpc: '2.0', method: 'ui/notifications/initialized' });
      await host.dispatch(caller, sessionId, document.viewId, { jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'save', arguments: { value: 'saved' } } });
      await vi.waitFor(() => expect(events).toEqual([sessionId]));
      const result = await host.poll(caller, sessionId, document.viewId, initial.at(-1)!.seq);
      expect(result).toContainEqual(expect.objectContaining({ message: expect.objectContaining({ id: 2,
        result: { content: [{ type: 'text', text: '{"value":"saved"}' }] } }) }));
      expect(grants[0]?.pluginSession).toBe(pageSession ? true : undefined);
      expect(authorizeTool).not.toHaveBeenCalled();
    } finally { await host.reset(); }
  });
  it.each([null, 'task'])('runs a native action without Agent approval and preserves its source ticket (%s)', async sessionId => {
    const { client, grants } = await fixture();
    const owner = {};
    const config: AppServerConfig = { id: 'plugin-source', url: '', transport: 'in-process',
      plugin: { instance: 'demo', revision: 'v1' } as AppServerConfig['plugin'] };
    const authorizeTool = vi.fn(async () => { throw new Error('Agent approval must not run'); });
    const host = new McpAppsHost({
      localPluginEnvironment: () => undefined,
      owner: () => owner, config: () => undefined,
      connection: () => ({ tools: async () => (await client.listTools()).tools, getClient: async () => client }) as AppConnection,
      authorizeTool, readCard: vi.fn(), writeCard: vi.fn(), sendMessage: vi.fn() });
    const args = { attachment: { name: 'input.pdf', size: 5, mimeType: 'application/pdf' } };
    const result = await host.callPluginAction('renderer:1', sessionId, { config, id: 'parse', title: 'Parse',
      attachmentBytes: new Uint8Array(5), assertCurrent() {} }, 'save', args, new AbortController().signal);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(args);
    expect(grants[0]).toMatchObject({ sessionId, attachmentBytes: new Uint8Array(5) });
    expect(authorizeTool).not.toHaveBeenCalled();
    await host.reset();
  });
  it('registers sharedPluginConnection opened via callPluginAction so revokePluginConnections closes and evicts it', async () => {
    const owner = {};
    const config: AppServerConfig = {
      id: 'plugin-action-reclaim',
      url: '',
      transport: 'in-process',
      plugin: {
        instance: 'demo-reclaim',
        revision: 'v1',
        packageSha256: 'sha',
        directory: '/tmp/demo',
        title: 'Demo',
        trust: 'approved',
        assetPage: () => undefined,
        browserFeatures: () => undefined,
        domains: [],
        assertCurrent() {},
        createTransport: () =>
          createPluginAppTransport({
            instance: 'demo-reclaim',
            revision: 'v1',
            tools,
            ui,
            hosts: ['api.example.com'],
            assertCurrent() {},
            readHtml: () => '<html></html>',
            call: async (_grant, args) => ({ content: [{ type: 'text', text: JSON.stringify(args) }] }),
          }),
      },
    };
    const host = new McpAppsHost({
      localPluginEnvironment: () => undefined,
      owner: () => owner,
      config: () => undefined,
      authorizeTool: vi.fn(async () => {}),
      readCard: vi.fn(),
      writeCard: vi.fn(),
      sendMessage: vi.fn(),
    });
    try {
      const result = await host.callPluginAction(
        'renderer:1',
        'task',
        { config, id: 'parse', title: 'Parse', assertCurrent() {} },
        'save',
        { ok: true },
        new AbortController().signal,
      );
      expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({ ok: true });
      expect(sharedPluginConnectionCount(owner)).toBe(1);
      await host.revokePluginConnections('demo-reclaim');
      expect(sharedPluginConnectionCount(owner)).toBe(0);
    } finally {
      await host.reset();
    }
  });
  it('projects shared pages and visibility into standard MCP tools and resource metadata', async () => {
    const { client } = await fixture();
    expect((await client.listTools()).tools.map((tool) => tool._meta?.ui)).toEqual([
      { resourceUri: 'ui://planner' },
      { visibility: ['app'] },
      { visibility: ['model'] },
    ]);
    const resource = (await client.readResource({ uri: 'ui://planner' })).contents[0];
    expect(resource).toEqual({
      uri: 'ui://planner',
      mimeType: RESOURCE_MIME_TYPE,
      text: '<html>ui/planner.html</html>',
      _meta: { ui: { csp: ui.resources[0].csp, prefersBorder: true, domain: "retained.example", permissions: { camera: {} } } },
    });
    await expect(client.readResource({ uri: 'ui://other/planner' })).rejects.toThrow(
      'MCP_APP_RESOURCE_NOT_FOUND',
    );
  });
  it('requires a ticket and refuses model-only tools before invoking main.js', async () => {
    const { client, grant, events } = await fixture();
    await expect(client.callTool({ name: 'save' })).rejects.toThrow('MCP_APP_CALL_NOT_AUTHORIZED');
    await withPluginPageTicket({ ...grant, tool: 'model_only' }, async (ticket) => {
      await expect(
        client.callTool({ name: 'model_only', _meta: { [PLUGIN_PAGE_TICKET]: ticket } }),
      ).rejects.toThrow('MCP_APP_TOOL_NOT_VISIBLE');
    });
    expect(events).toEqual([]);
  });
  it('binds one-use authority to instance, version and tool and keeps its task context', async () => {
    const { client, grant, events } = await fixture();
    for (const changed of [{ instance: 'other' }, { revision: 'v2' }, { tool: 'open' }]) {
      await withPluginPageTicket({ ...grant, ...changed }, async (ticket) => {
        await expect(
          client.callTool({ name: 'save', _meta: { [PLUGIN_PAGE_TICKET]: ticket } }),
        ).rejects.toThrow('MCP_APP_CALL_NOT_AUTHORIZED');
      });
    }
    await withPluginPageTicket(grant, async (ticket) => {
      const params = {
        name: 'save',
        arguments: { plan: 42 },
        _meta: { [PLUGIN_PAGE_TICKET]: ticket },
      };
      expect(await client.callTool(params)).toEqual({
        content: [{ type: 'text', text: '{"plan":42}' }],
      });
      await expect(client.callTool(params)).rejects.toThrow('MCP_APP_CALL_NOT_AUTHORIZED');
    });
    expect(events).toEqual(['task-a']);
  });
  it('rejects late results and subsequent resource reads after revocation', async () => {
    const { client, grant, started, finish, revoke } = await fixture();
    const result = withPluginPageTicket(grant, (ticket) =>
      client.callTool({
        name: 'save',
        arguments: { wait: true },
        _meta: { [PLUGIN_PAGE_TICKET]: ticket },
      }),
    );
    const rejected = expect(result).rejects.toThrow('MCP_APP_SERVER_CHANGED');
    await started;
    revoke();
    finish();
    await rejected;
    await expect(client.readResource({ uri: 'ui://planner' })).rejects.toThrow(
      'MCP_APP_SERVER_CHANGED',
    );
  });
});

it('coalesces progress and drops queued updates after call completion', async () => {
  vi.useFakeTimers();
  try {
    const send = vi.fn(async () => {}), relay = createPageProgressRelay(send);
    relay.update({ progress: 1 }); relay.update({ progress: 2 }); relay.update({ progress: 1 });
    await vi.advanceTimersByTimeAsync(199);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledExactlyOnceWith({ progress: 2 }, expect.any(AbortSignal));
    relay.update({ progress: 3 }); relay.close();
    await vi.advanceTimersByTimeAsync(200);
    expect(send).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it('issues opaque per-View file URLs and rejects other plugin references and stale reads', async () => {
  let current = true, exists = true;
  const uri = 'library:images/photo.png';
  let readSignal: AbortSignal | undefined;
  const access = {
    describe: async (instance: string, ref: string) => instance === 'plugin' && ref === uri && exists ? { size: 12, mimeType: 'image/png' } : null,
    read: async (_instance: string, _ref: string, request: Request) => {
      readSignal = request.signal;
      return new Response(exists ? 'image' : null, { status: exists ? 200 : 404 });
    },
  };
  const assertCurrent = async () => { if (!current) throw new Error('revoked'); };
  const files = new PluginAppFiles('card-a', 'plugin', access, assertCurrent);
  const another = new PluginAppFiles('card-b', 'plugin', access, assertCurrent);
  const input = { content: [{ type: 'resource_link', name: 'Photo', uri }] };
  const result = await files.project(input);
  const link = result.content[0] as typeof input.content[0] & { _meta: Record<string, { url: string }> };
  const url = link._meta['cindy/file'].url;
  expect(url).toMatch(/^cindy-mcp-app:\/\/card-a-view\/__cindy\/files\/[a-f0-9-]+$/);
  expect(input.content[0]).not.toHaveProperty('_meta');
  const token = url.split('/').pop()!;
  expect((await another.read(token, new Request(url))).status).toBe(404);
  expect((await files.read('forged', new Request(url))).status).toBe(404);
  await expect(files.project({ type: 'resource_link', uri: 'library:../other/file' })).rejects.toThrow('MCP_APP_FILE_NOT_AUTHORIZED');
  expect(await (await files.read(token, new Request(url))).text()).toBe('image');
  exists = false;
  expect((await files.read(token, new Request(url))).status).toBe(404);
  current = false;
  await expect(files.read(token, new Request(url))).rejects.toThrow('revoked');
  files.close();
  expect(readSignal?.aborted).toBe(true);
  current = true;
  await expect(files.read(token, new Request(url))).rejects.toThrow();
  another.close();
});

it('signs live handoff copies and keeps unavailable attachments unsigned', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { GhostHandoffStore } = await import('../../cindy-brain/handoffStore.js');
  const { createPluginFileAccess } = await import('../pluginFileAccess.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-handoff-page-'));
  try {
    const store = new GhostHandoffStore({ root: () => root });
    const [own, deleted] = await store.import('plugin', [
      { name: 'a.csv', bytes: new TextEncoder().encode('a,b') },
      { name: 'gone.csv', bytes: new TextEncoder().encode('x') },
    ], () => {});
    const [foreign] = await store.import('other', [{ name: 'b.csv', bytes: new TextEncoder().encode('y') }], () => {});
    await store.delete('plugin', deleted!.ref);
    const access = createPluginFileAccess({ libraryPath: async () => null, libraryMime: () => 'application/octet-stream',
      openHandoff: (instance, ref) => store.openForPage(instance, ref) });
    const files = new PluginAppFiles('card', 'plugin', access, async () => {});
    const link = (file: typeof own) => ({ type: 'resource_link', name: file!.name, uri: file!.ref, mimeType: file!.mimeType, size: file!.size });
    const [signed, missing, other] = await files.project([link(own), link(deleted), link(foreign)]) as Array<{ _meta?: { 'cindy/file': { url: string } } }>;
    expect(missing).toEqual(link(deleted));
    expect(other).toEqual(link(foreign));
    const url = signed!._meta!['cindy/file'].url;
    expect(await (await files.read(url.split('/').pop()!, new Request(url))).text()).toBe('a,b');
    expect(await files.project({ content: [link(deleted)] })).toEqual({ content: [link(deleted)] });
    expect(await files.project([{ ...link(deleted), _meta: { 'cindy/file': { url: 'stale' }, note: 1 } }]))
      .toEqual([{ ...link(deleted), _meta: { note: 1 } }]);
    await expect(files.project([{ type: 'resource_link', name: 'x', uri: 'library:missing.csv' }])).rejects.toThrow('MCP_APP_FILE_NOT_AUTHORIZED');
    files.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('renews handoff copies on page use and drops the link after 7 unused days', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { GhostHandoffStore } = await import('../../cindy-brain/handoffStore.js');
  const { createPluginFileAccess } = await import('../pluginFileAccess.js');
  const day = 24 * 60 * 60_000;
  const clock = { now: 0 };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-handoff-renew-'));
  try {
    const store = new GhostHandoffStore({ root: () => root, now: () => clock.now });
    const [used, idle] = await store.import('plugin', [
      { name: 'used.csv', bytes: new TextEncoder().encode('a,b') },
      { name: 'idle.csv', bytes: new TextEncoder().encode('x') },
    ], () => {});
    const access = createPluginFileAccess({ libraryPath: async () => null, libraryMime: () => 'application/octet-stream',
      openHandoff: (instance, ref) => store.openForPage(instance, ref) });
    const files = new PluginAppFiles('card', 'plugin', access, async () => {});
    const link = (file: typeof used) => ({ type: 'resource_link', name: file!.name, uri: file!.ref, mimeType: file!.mimeType, size: file!.size });
    const signedUrl = async (file: typeof used) =>
      ((await files.project([link(file)])) as Array<{ _meta?: { 'cindy/file': { url: string } } }>)[0]!._meta?.['cindy/file'].url;

    clock.now = 6 * day;
    expect(await signedUrl(used)).toBeTypeOf('string');
    const expiry = async () => Object.fromEntries((await store.list('plugin')).map((file) => [file.name, file.expiresAt]));
    expect(await expiry()).toEqual({ 'used.csv': 13 * day, 'idle.csv': 7 * day });

    clock.now = 7 * day;
    expect(await signedUrl(idle)).toBeUndefined();
    clock.now = 12 * day;
    const url = (await signedUrl(used))!;
    expect(await (await files.read(url.split('/').pop()!, new Request(url))).text()).toBe('a,b');
    expect(await expiry()).toEqual({ 'used.csv': 19 * day });
    files.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const legacyBusinessResult = { content: [{ id: 1 }], count: 1 };
const standardPageResult = { content: [{ type: 'text', text: 'public' }], _meta: { page: 'private' } };
it.each([
  { business: legacyBusinessResult, expected: { content: [{ type: 'text', text: JSON.stringify(legacyBusinessResult) }] } },
  { business: standardPageResult, expected: standardPageResult },
])(
  'preserves business JSON or standard page metadata through the page tool transport: %j', async ({ business, expected }) => {
    const client = new Client({ name: 'legacy-page', version: '1' }); clients.push(client);
    await client.connect(createPluginAppTransport({ instance: 'demo', revision: 'v1', tools, ui, hosts: ['api.example.com'],
      assertCurrent() {}, readHtml: () => '<html></html>', call: async () => pluginAppResult(business) }));
    const grant: PluginPageCall = { instance: 'demo', revision: 'v1', tool: 'save', sessionId: 'task', clientId: 'card', assertCurrent: async () => {} };
    const result = await withPluginPageTicket(grant, ticket => client.callTool({ name: 'save', _meta: { [PLUGIN_PAGE_TICKET]: ticket } }));
    expect(result).toEqual(expected);
  },
);

// Regression (docs/dev-rules/acp-plugin-harness.md §2, §6): a cold plugin-page restore
// starts from queued createOpts where plugin engines ('acp') were collapsed to 'claude-code'
// and providerId was omitted. Reconciling via createSessionOptionsReconciler must restore the
// persisted engine kind, providerId (including ~suffix and three-state null/undefined), and
// execution fields before bootstrap, without regressing builtin engines or failing open.
describe('restorePluginPageSession reconciliation', () => {
  it.each([
    {
      label: 'plugin engine (acp) with account-suffixed providerId',
      queuedAgentKind: 'claude-code' as const,
      row: {
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:antigravity:agy~a1b2c3d4',
        sdkSessionId: 'acp-native-1',
        effort: 'high',
        fastMode: false,
        permissionMode: 'bypassPermissions',
        planModeEnabled: false,
        agentDeviceId: null,
        remoteHostId: null,
      } satisfies SessionExecutionRow,
      expectedAgentKind: 'acp',
      expectedProviderId: 'acp-plugin:antigravity:agy~a1b2c3d4',
    },
    {
      label: 'builtin claude-code with explicit custom providerId',
      queuedAgentKind: 'claude-code' as const,
      row: {
        agentKind: 'cc',
        model: 'claude-sonnet-4-6',
        providerId: 'custom-claude',
        sdkSessionId: 'cc-native-1',
        effort: 'medium',
        fastMode: true,
        permissionMode: 'ask',
        planModeEnabled: true,
        agentDeviceId: null,
        remoteHostId: null,
      } satisfies SessionExecutionRow,
      expectedAgentKind: 'claude-code',
      expectedProviderId: 'custom-claude',
    },
    {
      label: 'builtin codex with explicit null providerId',
      queuedAgentKind: 'codex' as const,
      row: {
        agentKind: 'codex',
        model: 'gpt-5.4',
        providerId: null,
        sdkSessionId: 'codex-native-1',
        effort: undefined,
        fastMode: false,
        permissionMode: 'bypassPermissions',
        planModeEnabled: false,
        agentDeviceId: null,
        remoteHostId: null,
      } satisfies SessionExecutionRow,
      expectedAgentKind: 'codex',
      expectedProviderId: null,
    },
    {
      label: 'builtin pi with undefined providerId',
      queuedAgentKind: 'pi' as const,
      row: {
        agentKind: 'pi',
        model: 'pi-default',
        providerId: undefined,
        sdkSessionId: 'pi-native-1',
        effort: undefined,
        fastMode: false,
        permissionMode: 'ask',
        planModeEnabled: false,
        agentDeviceId: null,
        remoteHostId: null,
      } satisfies SessionExecutionRow,
      expectedAgentKind: 'pi',
      expectedProviderId: undefined,
    },
  ])('reconciles queued options from DB before bootstrap for $label', async ({
    queuedAgentKind,
    row,
    expectedAgentKind,
    expectedProviderId,
  }) => {
    const reconcile = createSessionOptionsReconciler({
      log: { warn: vi.fn() },
      readSession: async () => row,
    });
    const bootstrapped: MakerSessionCreateOpts[] = [];
    const restored = await restorePluginPageSession('s-page-1', {
      getSession: () => undefined,
      getMeta: async () => ({ workDir: '/tmp/workspace' }),
      buildCreateOpts: async (_id, meta) => ({
        agentKind: queuedAgentKind,
        workingDir: meta.workDir,
        model: 'stale-model',
        resumeSessionId: 'stale-sdk-id',
        permissionMode: 'ask' as const,
      }),
      reconcileCreateOpts: async (id, opts) => {
        const co: MakerSessionCreateOpts = { ...opts };
        await reconcile(id, co);
        return co;
      },
      bootstrap: async (opts) => {
        bootstrapped.push(opts);
        return { id: opts.id, agentKind: opts.agentKind, providerId: opts.providerId };
      },
      assertCurrent: async () => {},
    });

    expect(bootstrapped).toHaveLength(1);
    expect(bootstrapped[0]).toMatchObject({
      id: 's-page-1',
      agentKind: expectedAgentKind,
      model: row.model,
      resumeSessionId: row.sdkSessionId,
      planMode: row.planModeEnabled,
    });
    expect(bootstrapped[0]!.providerId).toBe(expectedProviderId);
    expect(restored).toEqual({
      id: 's-page-1',
      agentKind: expectedAgentKind,
      providerId: expectedProviderId,
    });
  });

  it('fails closed without bootstrapping when DB reconciliation throws or grant expires after reconcile', async () => {
    const failingReconcile = createSessionOptionsReconciler({
      log: { warn: vi.fn() },
      readSession: async () => { throw new Error('db unavailable'); },
    });
    const bootstrap = vi.fn(async (opts: MakerSessionCreateOpts) => ({ id: opts.id! }));
    await expect(restorePluginPageSession('s-fail', {
      getSession: () => undefined,
      getMeta: async () => ({ workDir: '/tmp/workspace' }),
      buildCreateOpts: async (_id, meta) => ({ agentKind: 'claude-code' as const, workingDir: meta.workDir, model: 'stale-model' }),
      reconcileCreateOpts: async (id, opts) => {
        const co: MakerSessionCreateOpts = { ...opts };
        await failingReconcile(id, co);
        return co;
      },
      bootstrap,
      assertCurrent: async () => {},
    })).rejects.toThrow('db unavailable');
    expect(bootstrap).not.toHaveBeenCalled();

    let current = true;
    await expect(restorePluginPageSession('s-stale', {
      getSession: () => undefined,
      getMeta: async () => ({ workDir: '/tmp/workspace' }),
      buildCreateOpts: async (_id, meta) => ({ agentKind: 'claude-code' as const, workingDir: meta.workDir, model: 'stale-model' }),
      reconcileCreateOpts: async (_id, opts) => {
        current = false;
        return { ...opts, agentKind: 'acp' as const, providerId: 'acp-plugin:antigravity:agy' };
      },
      bootstrap,
      assertCurrent: async () => { if (!current) throw new Error('MCP_APP_CALL_NOT_AUTHORIZED'); },
    })).rejects.toThrow('MCP_APP_CALL_NOT_AUTHORIZED');
    expect(bootstrap).not.toHaveBeenCalled();
  });
});
