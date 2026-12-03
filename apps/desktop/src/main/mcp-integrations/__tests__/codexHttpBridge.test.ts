import { registerAppServer, clearAppServerConfigs } from '../../mcp-apps/runtime.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ANTIGRAVITY_TOTAL_DECLARATION_BYTES } from '../antigravityToolCatalog.js';
import { COMPANION_CONNECTIONS_MCP_NAME, createCompanionConnectionsProvider } from '../../bot-import/connectionProvider.js';
// The companion provider's catalog code is real; only its import-setup host and session store are
// replaced, because loading them costs ~15 s of collection and no case here has a companion session.
vi.mock('../../bot-import/host.js', () => ({ continueCompanionImport: vi.fn(), getCompanionImportSetupStatus: vi.fn(), useCindyImportSettings: vi.fn() }));
vi.mock('../../bot-import/runtime.js', () => ({ readCompanionSessionDiscovery: vi.fn(async () => undefined), readCompanionSessionEnvironment: vi.fn(async () => undefined), readCompanionSessionScope: vi.fn(async () => undefined) }));
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createXdtHelperMcpServer, getLiziMcpSessionContext } from '@cindy/mcps';

import type { Logger } from '@cindy/maker-core';
import { withToolCallAuthority } from '../../../../../../packages/lizi-mcps/src/tool-call-authority.js';
import { admitTaskAction, assertTaskActionCurrent, createTaskActionAuthorizer, hasTaskActionAuthorization } from '../../maker-ipc/taskActionAuthorization.js';
import {
  computeRemoteMcpFingerprint,
  selectRemoteInjectableServerNames,
  startCodexHttpBridge,
  type CodexHttpBridge,
  withMcpRouteIdentity,
} from '../codexHttpBridge.desktop.js';
import { CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY, CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY } from '../codexBuiltinToolPolicy.js';
import { isBotToolsetAvailableOnTarget } from '../../../shared/botRemoteCapabilities.js';
import { resolveBotAllowedBuiltinPluginIds } from '../../maker-host/plugins/types.js';
import {
  __resetHostMcpPresentationReceiptsForTesting,
  recoverHostMcpPresentationResult,
} from '../hostMcpPresentationStore.js';

function noopLogger(): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() {
      return logger;
    },
  };
  return logger;
}

function createTestServer(): McpServer {
  const server = new McpServer({ name: 'cindy_test', version: '1.0.0' });
  server.tool(
    'current_session',
    'Return the active lizi MCP session context session id.',
    {},
    async () => ({
      content: [
        {
          type: 'text' as const,
          text: getLiziMcpSessionContext()?.sessionId ?? 'no-session',
        },
      ],
    }),
  );
  server.tool(
    'current_instance',
    'Return the active lizi MCP session context instance id.',
    {},
    async () => ({
      content: [
        {
          type: 'text' as const,
          text: getLiziMcpSessionContext()?.sessionInstanceId ?? 'no-instance',
        },
      ],
    }),
  );
  return server;
}

async function readRpcResponse(resp: Response): Promise<unknown> {
  const text = await resp.text();
  const eventPayload = text
    .split(/\r?\n/)
    .find((line) => line.startsWith('data: '))
    ?.slice('data: '.length);
  return JSON.parse(eventPayload ?? text);
}

/**
 * Every JSON-RPC response in the reply, not just the first. A batched request
 * comes back as one SSE `data:` event per response, so `readRpcResponse`
 * (first event only) cannot see the whole batch.
 */
async function readAllRpcResponses(resp: Response): Promise<unknown[]> {
  const text = await resp.text();
  const payloads = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice('data: '.length)) as unknown);
  if (payloads.length > 0) return payloads.flat();
  const parsed = JSON.parse(text) as unknown;
  return Array.isArray(parsed) ? parsed : [parsed];
}

describe('remote injection shared pure functions (R4 P3)', () => {
  // 这两个函数是 CC 注入 / Codex ensure / Codex drift 三条路径的唯一真源,
  // 间接测试出错时定位困难 — 这里直接锁 gate 组合与指纹敏感性。
  const AVAILABLE = ['cindy_orca', 'orca_worker_bridge', 'cindy_memory', 'cindy_ssh'];

  it('selectRemoteInjectableServerNames: gate 组合与白名单过滤', () => {
    expect(selectRemoteInjectableServerNames(AVAILABLE, { collabEnabled: true, memoryEnabled: true }))
      .toEqual(['cindy_orca', 'orca_worker_bridge', 'cindy_memory']);
    expect(selectRemoteInjectableServerNames(AVAILABLE, { collabEnabled: true, memoryEnabled: false }))
      .toEqual(['cindy_orca', 'orca_worker_bridge']);
    // collab 关 + memory 开 → 只出 cindy_memory。
    expect(selectRemoteInjectableServerNames(AVAILABLE, { collabEnabled: false, memoryEnabled: true }))
      .toEqual(['cindy_memory']);
    expect(selectRemoteInjectableServerNames(AVAILABLE, { collabEnabled: false, memoryEnabled: false }))
      .toEqual([]);
    // cindy_ssh 等非白名单 server 任何 gate 组合下都不可选(上面四例已隐含,
    // 这里显式断言防未来放宽)。
    for (const collabEnabled of [true, false]) {
      for (const memoryEnabled of [true, false]) {
        expect(
          selectRemoteInjectableServerNames(AVAILABLE, { collabEnabled, memoryEnabled }),
        ).not.toContain('cindy_ssh');
      }
    }
    // memory 开但 bridge 没挂 cindy_memory → 不凭空注入。
    expect(
      selectRemoteInjectableServerNames(['cindy_orca'], { collabEnabled: true, memoryEnabled: true }),
    ).toEqual(['cindy_orca']);
  });

  it('computeRemoteMcpFingerprint: 对 serverNames 顺序不敏感, 对集合/成分敏感', () => {
    const base = { token: 'tok', bridgeInstanceId: 'b1', remotePort: 47921 };
    const fp = computeRemoteMcpFingerprint({ ...base, serverNames: ['cindy_orca', 'cindy_memory'] });
    expect(fp).toMatch(/^[0-9a-f]{12}$/);
    // 顺序不敏感 — 调用方无需预排序。
    expect(computeRemoteMcpFingerprint({ ...base, serverNames: ['cindy_memory', 'cindy_orca'] })).toBe(fp);
    // 集合敏感 — memory 开关翻转必须构成新代际。
    expect(computeRemoteMcpFingerprint({ ...base, serverNames: ['cindy_orca'] })).not.toBe(fp);
    // 其余成分敏感 — token 轮换 / bridge 换代 / 端口重绑都构成新代际。
    expect(computeRemoteMcpFingerprint({ ...base, token: 'tok2', serverNames: ['cindy_orca', 'cindy_memory'] })).not.toBe(fp);
    expect(computeRemoteMcpFingerprint({ ...base, bridgeInstanceId: 'b2', serverNames: ['cindy_orca', 'cindy_memory'] })).not.toBe(fp);
    expect(computeRemoteMcpFingerprint({ ...base, remotePort: 47922, serverNames: ['cindy_orca', 'cindy_memory'] })).not.toBe(fp);
    expect(computeRemoteMcpFingerprint({
      ...base,
      serverNames: ['cindy_orca', 'cindy_memory'],
      sessionInstanceId: 'instance-1',
    })).not.toBe(computeRemoteMcpFingerprint({
      ...base,
      serverNames: ['cindy_orca', 'cindy_memory'],
      sessionInstanceId: 'instance-2',
    }));
  });

  it('withMcpRouteIdentity preserves the base route and encodes opaque identity', () => {
    const result = new URL(withMcpRouteIdentity('http://127.0.0.1:47921/mcp/cindy_orca', {
      sessionId: 'session / 1',
      sessionInstanceId: 'instance?1',
    }));
    expect(result.pathname).toBe('/mcp/cindy_orca');
    expect(result.searchParams.get('session')).toBe('session / 1');
    expect(result.searchParams.get('instance')).toBe('instance?1');
  });
});

describe('codexHttpBridge', () => {
  let bridge: CodexHttpBridge | null = null;

  afterEach(async () => {
    await bridge?.shutdown();
    bridge = null;
    clearAppServerConfigs();
  });

  // Regression: a cached bridge omitted custom servers saved after its startup.
  // Real HTTP initialize/call verifies new factories without retiring an active
  // transport or widening the existing bound-session and frozen-mount gates.
  it('updates custom factories for new sessions while an existing call and transport keep their snapshot', async () => {
    const addConfig = (id: string) => registerAppServer(id, () => ({ id, transport: 'http', url: 'https://fixture.invalid' }));
    addConfig('custom_old');
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    let finish!: () => void;
    const hold = new Promise<void>(resolve => { finish = resolve; });
    let first = true;
    const factory = (version: string) => () => {
      const server = new McpServer({ name: 'fixture', version: '1' });
      server.tool('version', {}, async () => {
        if (version === 'old' && first) { first = false; started(); await hold; }
        return { content: [{ type: 'text', text: version }] };
      });
      return server;
    };
    bridge = await startCodexHttpBridge({ serverFactories: { cindy_test: createTestServer },
      additionalBearerTokens: () => ['invalid-test-only-persistent-token'], logger: noopLogger() });
    const current = bridge;
    const identity = { port: current.port, token: current.token, instanceId: current.instanceId };
    current.registerThreadContext('thread', { agentKind: 'codex', sessionId: 'task', sessionInstanceId: 'instance', workingDir: '/fixture' });
    current.replaceAppServerFactories({ custom_old: factory('old') });
    const baseHeaders = { authorization: `Bearer ${current.token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
    let id = 0;
    const init = async (name: string, instance: string | undefined = 'instance') => {
      const url = instance ? withMcpRouteIdentity(current.url(name), { sessionInstanceId: instance }) : current.url(name);
      return fetch(url, { method: 'POST', headers: baseHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'initialize', params: {
        protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'factory-test', version: '1' },
      } }) });
    };
    const connect = async (name: string) => {
      const initialized = await init(name);
      expect(initialized.status).toBe(200);
      const session = initialized.headers.get('mcp-session-id')!;
      await initialized.text();
      return async () => readRpcResponse(await fetch(withMcpRouteIdentity(current.url(name), { sessionInstanceId: 'instance' }), {
        method: 'POST', headers: { ...baseHeaders, 'mcp-session-id': session },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: 'version', arguments: {}, _meta: { threadId: 'thread' } } }),
      }));
    };
    const oldCall = await connect('custom_old');
    const pending = oldCall();
    await entered;
    addConfig('custom_added');
    current.replaceAppServerFactories({ custom_old: factory('updated'), custom_added: factory('added') });
    expect({ port: current.port, token: current.token, instanceId: current.instanceId }).toEqual(identity);
    finish();
    expect(await pending).toMatchObject({ result: { content: [{ text: 'old' }] } });
    expect(await oldCall()).toMatchObject({ result: { content: [{ text: 'old' }] } });
    expect(await (await connect('custom_old'))()).toMatchObject({ result: { content: [{ text: 'updated' }] } });
    expect(await (await connect('custom_added'))()).toMatchObject({ result: { content: [{ text: 'added' }] } });
    const denied = await init('custom_added', '');
    expect(denied.status).toBe(401);
    await denied.text();
    current.registerThreadContext('frozen', { agentKind: 'codex', sessionId: 'frozen-task', sessionInstanceId: 'frozen-instance', workingDir: '/fixture',
      vendorOptions: { [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: [], cindyRuntimeMcpServerNames: ['custom_old'] } });
    const excluded = await init('custom_added', 'frozen-instance');
    expect(excluded.status).toBe(403);
    await excluded.text();
    current.registerSessionCtx('remote-task', { agentKind: 'claude-code', sessionId: 'remote-task',
      sessionInstanceId: 'remote-instance', workingDir: '/fixture', remoteHostId: 'remote-host' });
    const remote = await fetch(withMcpRouteIdentity(current.url('custom_added'), { sessionId: 'remote-task', sessionInstanceId: 'remote-instance' }), {
      method: 'POST', headers: { ...baseHeaders, authorization: 'Bearer invalid-test-only-persistent-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'initialize', params: {
        protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'remote-fixture', version: '1' },
      } }),
    });
    expect(remote.status).toBe(403);
    await remote.text();
    addConfig('cindy_test');
    expect(() => current.replaceAppServerFactories({ custom_old: factory('wrong'), cindy_test: factory('wrong') })).toThrow('MCP_APP_SERVER_FACTORY_NOT_ALLOWED');
    expect(() => current.replaceAppServerFactories({ unregistered: factory('wrong') })).toThrow('MCP_APP_SERVER_FACTORY_NOT_ALLOWED');
    expect(await (await connect('custom_old'))()).toMatchObject({ result: { content: [{ text: 'updated' }] } });
    current.replaceAppServerFactories({ custom_old: factory('updated') });
    const removed = await init('custom_added');
    expect(removed.status).toBe(404);
    await removed.text();
    expect(await oldCall()).toMatchObject({ result: { content: [{ text: 'old' }] } });
  });

  // Regression: lazy bridge startup inside an admitted action must not attach that
  // action to later requests. Existing routing tests started outside any action.
  // Real HTTP/MCP entry, loopback ephemeral port, unit tier; no account or device IO.
  it('isolates a stale bridge creator while enforcing each current tool authorization', async () => {
    let creatorCurrent = true;
    let allowCurrent = true;
    let guardedCurrent = false;
    let currentValid = true;
    const authorize = createTaskActionAuthorizer({
      capture: async () => guardedCurrent || !allowCurrent ? {
        key: 'current-input', ownerInput: false, delegated: allowCurrent,
        assertCurrent: async () => {
          if (!currentValid) throw new Error('current-call-revoked');
        },
      } : null,
      confirm: async () => false,
    });
    const creator = await admitTaskAction({
      sessionId: 'bridge-creator', server: 'cindy_helper', tool: 'send_to_session', args: {},
    }, {
      key: 'creator-input', ownerInput: true, delegated: false,
      assertCurrent: async () => {
        if (!creatorCurrent) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
      },
    });
    if (!creator.ok || !creator.run) throw new Error('missing creator admission');
    bridge = await creator.run(() => startCodexHttpBridge({
      serverFactories: { cindy_helper: () => {
        const server = createTestServer();
        server.tool('send_to_session', {}, async () => withToolCallAuthority(authorize, {
          sessionId: getLiziMcpSessionContext()?.sessionId,
          server: 'cindy_helper', tool: 'send_to_session', args: {},
        }, async () => {
          await assertTaskActionCurrent();
          return { content: [{ type: 'text' as const, text: hasTaskActionAuthorization()
            ? 'current-admission' : 'ordinary-current-call' }] };
        }));
        return server;
      } }, logger: noopLogger(),
    }));
    creatorCurrent = false;
    const current = bridge;
    current.registerThreadContext('current-thread', {
      agentKind: 'codex', sessionId: 'current-task', workingDir: '/test',
    });
    const headers: Record<string, string> = {
      authorization: `Bearer ${current.token}`, accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    let id = 0;
    const request = (method: string, params: unknown) => fetch(current.url('cindy_helper'), {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const initialized = await request('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'auth-test', version: '1' },
    });
    headers['mcp-session-id'] = initialized.headers.get('mcp-session-id')!;
    await initialized.text();
    const invoke = async () => readRpcResponse(await request('tools/call', {
      name: 'send_to_session', arguments: {}, _meta: { threadId: 'current-thread' },
    }));
    expect(await invoke()).toMatchObject({ result: { content: [{ text: 'ordinary-current-call' }] } });
    allowCurrent = false;
    expect(JSON.stringify(await invoke())).toContain('TASK_ACTION_AUTHORIZATION_REQUIRED');
    allowCurrent = true;
    guardedCurrent = true;
    expect(await invoke()).toMatchObject({ result: { content: [{ text: 'current-admission' }] } });
    currentValid = false;
    expect(JSON.stringify(await invoke())).toContain('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  // 测试价值
  // - 生产入口与可观察结果：startCodexHttpBridge 的真实 HTTP/MCP 入口；agy（clientInfo 为
  //   antigravity-client）看到的 tools/list 总量与直接声明的入口，以及 describe_tool / run_tool 的回包。
  // - Bug／规则依据：agy 把 ACP 传入的所有 MCP 工具放进约 16 KB 的共享预算，超出时整个删掉最大的工具
  //   （google-antigravity/antigravity-cli#1530），ghost_call、cindy_scheduler.call_tool 因此不可调用。
  // - 现有覆盖缺口：其他用例只验证普通客户端的完整目录。
  // - 最小失败输入：16 个服务、每个都有几 KB 声明的目录；旧实现原样下发，总量远超预算。
  //   自己安装 tools/list / tools/call 处理器的服务（companion_connections 的生产 provider、
  //   与 mcp-apps/serverProxy.ts 同样写法的代理）在 agy 下曾因 registerTool 冲突而初始化失败。
  // - tier：unit（回环端口、内存服务器，无外部进程）。实测约 1 秒。
  it('keeps every agy catalog within the shared budget while full help and normal calls still work', async () => {
    const run = vi.fn(async (args: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: `ran ${String(args.plugin)}` }] }));
    const long = (topic: string) => `${topic}. ${'Detailed guidance for this tool. '.repeat(40)}`;
    const serverNames = ['cindy', 'cindy_orca', 'cindy_helper', 'cindy_scheduler', 'app_proxy', COMPANION_CONNECTIONS_MCP_NAME,
      ...Array.from({ length: 10 }, (_, i) => `extra_${i}`)];
    const proxied = Array.from({ length: 8 }, (_, i) => ({
      name: `upstream_${i}`, description: long(`Upstream ${i}`),
      inputSchema: { type: 'object' as const, properties: { plugin: { type: 'string' } }, required: ['plugin'] },
    }));
    const proxyCall = vi.fn(async (request: { params: { name: string; arguments?: Record<string, unknown> } }) => ({
      content: [{ type: 'text' as const, text: `proxied ${request.params.name} ${String(request.params.arguments?.plugin)}` }],
    }));
    const serverFactories = Object.fromEntries(serverNames.map(name => [name, () => {
      if (name === COMPANION_CONNECTIONS_MCP_NAME) {
        return (createCompanionConnectionsProvider().toClaudeSdkConfig!({} as never) as { instance: McpServer }).instance;
      }
      if (name === 'app_proxy') {
        // Same construction as the MCP App proxy: its own discovery and execution handlers.
        const server = new McpServer({ name, version: '1.0.0' }, { capabilities: { tools: {} } });
        server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: proxied }));
        server.server.setRequestHandler(CallToolRequestSchema, proxyCall);
        return server;
      }
      const server = new McpServer({ name, version: '1.0.0' });
      const plain = { title: z.string(), note: z.string().optional() };
      if (name === 'cindy') {
        server.registerTool('ghost_call', { description: long('Call a plugin tool'), inputSchema: { plugin: z.string().min(1) } }, run);
        server.registerTool('ghost_info', { description: long('Inspect a plugin'), inputSchema: plain }, run);
      }
      if (name === 'cindy_scheduler') {
        server.registerTool('list_tools', { description: long('List scheduler tools'), inputSchema: plain }, run);
        server.registerTool('call_tool', { description: long('Call a scheduler tool'), inputSchema: plain }, run);
        return server;
      }
      for (let i = 0; i < 8; i++) {
        server.registerTool(`${name}_rare_${i}`, { description: long(`Rare ${i}`), inputSchema: { plugin: z.string().min(1) } }, run);
      }
      return server;
    }]));
    bridge = await startCodexHttpBridge({ serverFactories, logger: noopLogger() });
    const open = async (clientName: string, serverName: string) => {
      const client = new Client({ name: clientName, version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(bridge!.url(serverName)), {
        requestInit: { headers: { Authorization: 'Bearer ' + bridge!.token } },
      }));
      return client;
    };
    const bytes = (tools: Array<{ name: string; description?: string; inputSchema: unknown }>) => tools.reduce(
      (sum, tool) => sum + Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema })), 0);
    const clients = await Promise.all(serverNames.map(name => open('antigravity-client', name)));
    const ordinary = await open('other-client', 'cindy');
    try {
      const listed = await Promise.all(clients.map(client => client.listTools()));
      expect(bytes(listed.flatMap(result => result.tools))).toBeLessThanOrEqual(ANTIGRAVITY_TOTAL_DECLARATION_BYTES);
      const names = (index: number) => listed[index]!.tools.map(tool => tool.name);
      expect(names(0)).toEqual(expect.arrayContaining(['ghost_call', 'ghost_info', 'describe_tool', 'run_tool']));
      expect(names(0)).not.toContain('cindy_rare_0');
      expect(names(3)).toEqual(['list_tools', 'call_tool']);
      expect(names(4)).toEqual(['describe_tool', 'run_tool']);
      expect(names(5)).toEqual([]);
      const proxy = clients[4]!;
      expect(JSON.parse(((await proxy.callTool({ name: 'describe_tool', arguments: { name: 'upstream_3' } })).content as [{ text: string }])[0].text))
        .toEqual(proxied[3]);
      expect((await proxy.callTool({ name: 'run_tool', arguments: { name: 'upstream_3', arguments: { plugin: 'docs' } } })).content)
        .toEqual([{ type: 'text', text: 'proxied upstream_3 docs' }]);
      expect(proxyCall).toHaveBeenCalledOnce();

      const full = (await ordinary.listTools()).tools;
      expect(full.map(tool => tool.name)).not.toContain('describe_tool');
      const agy = clients[0]!;
      const help = await agy.callTool({ name: 'describe_tool', arguments: { name: 'cindy_rare_0' } });
      const definition = full.find(tool => tool.name === 'cindy_rare_0')!;
      expect(JSON.parse((help.content as [{ text: string }])[0].text))
        .toEqual({ name: definition.name, description: definition.description, inputSchema: definition.inputSchema });
      const index = JSON.parse(((await agy.callTool({ name: 'describe_tool', arguments: {} })).content as [{ text: string }])[0].text);
      expect(index).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'ghost_call', declared: true }),
        expect.objectContaining({ name: 'cindy_rare_0', declared: false }),
      ]));

      // run_tool becomes the original tools/call: the real schema still rejects bad input.
      expect((await agy.callTool({ name: 'run_tool', arguments: { name: 'cindy_rare_0', arguments: { plugin: '' } } })).isError).toBe(true);
      expect((await agy.callTool({ name: 'run_tool', arguments: { name: 'missing_tool' } })).isError).toBe(true);
      expect((await agy.callTool({ name: 'ghost_call', arguments: { plugin: '' } })).isError).toBe(true);
      expect(run).not.toHaveBeenCalled();
      expect((await agy.callTool({ name: 'run_tool', arguments: { name: 'cindy_rare_0', arguments: { plugin: 'github' } } })).content)
        .toEqual([{ type: 'text', text: 'ran github' }]);
      expect((await agy.callTool({ name: 'ghost_call', arguments: { plugin: 'gitlab' } })).content)
        .toEqual([{ type: 'text', text: 'ran gitlab' }]);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      await Promise.all([...clients, ordinary].map(client => client.close()));
    }
  });

  it('scopes startup tools/list before thread registration without authorizing execution', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_helper: () => {
        const server = createTestServer();
        server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{
          name: getLiziMcpSessionContext()?.sessionId ?? 'unbound',
          inputSchema: { type: 'object', properties: {} },
        }] }));
        return server;
      } },
      pluginIdByServerName: { cindy_helper: 'cindy_helper' },
      logger: noopLogger(),
    });
    const current = bridge;
    const url = withMcpRouteIdentity(current.url('cindy_helper'), { sessionInstanceId: 'starting-instance' });
    const headers: Record<string, string> = {
      authorization: `Bearer ${current.token}`, accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initialized = await fetch(url, { method: 'POST', headers, body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'startup-test', version: '1' },
      },
    }) });
    headers['mcp-session-id'] = initialized.headers.get('mcp-session-id')!;
    await initialized.text();
    let id = 2;
    const request = (method: string, params: unknown = {}) => fetch(url, {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }),
    });
    const list = async () => await readRpcResponse(await request('tools/list')) as { result: { tools: Array<{ name: string }> } };
    expect((await list()).result.tools[0].name).toBe('unbound');
    const context = { agentKind: 'codex' as const, sessionId: 'bot-parent', sessionInstanceId: 'starting-instance', workingDir: '/bot' };
    await expect(current.withDiscoveryContext(context, async () => {
      expect((await list()).result.tools[0].name).toBe('bot-parent');
      const execution = await request('tools/call', { name: 'current_session', arguments: {} });
      expect(execution.status).toBe(401);
      await execution.text();
      const stale = await readRpcResponse(await request('tools/list', { _meta: { threadId: 'unregistered-thread' } })) as { result: { tools: Array<{ name: string }> } };
      expect(stale.result.tools[0].name).toBe('unbound');
      throw new Error('native startup failed');
    })).rejects.toThrow('native startup failed');
    expect((await list()).result.tools[0].name).toBe('unbound');
    current.registerThreadContext('real-thread', context);
    expect((await list()).result.tools[0].name).toBe('bot-parent');
    const execution = await request('tools/call', { name: 'current_session', arguments: {}, _meta: { threadId: 'real-thread' } });
    expect(execution.status).toBe(200);
    expect(await readRpcResponse(execution)).toMatchObject({ result: { content: [{ text: 'bot-parent' }] } });
  });

  // Transport regression: ordinary helper tests do not pass a startup task
  // into a server factory. The first cindy initialize must capture the same
  // workdir that its subsequent registered task uses.
  it('builds the cindy server from the bound startup task before Codex registers its thread', async () => {
    const create = vi.fn((ctx?: import('@cindy/mcps').LiziMcpSessionContext) => {
      const server = createTestServer();
      if (ctx) server.tool('task_catalog', {}, async () => ({
        content: [{ type: 'text' as const, text: ctx.workingDir }],
      }));
      return server;
    });
    bridge = await startCodexHttpBridge({ serverFactories: { cindy: create }, logger: noopLogger() });
    const current = bridge;
    const context = { agentKind: 'codex', sessionId: 'local-task', sessionInstanceId: 'instance', workingDir: '/task' };
    const url = withMcpRouteIdentity(current.url('cindy'), { sessionInstanceId: 'instance' });
    const headers: Record<string, string> = {
      authorization: `Bearer ${current.token}`, accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const request = (id: number, method: string, params: unknown) => fetch(url, {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    const initialized = await current.withDiscoveryContext(context, () => request(1, 'initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'plugin-startup-test', version: '1' },
    }));
    headers['mcp-session-id'] = initialized.headers.get('mcp-session-id')!;
    await initialized.text();
    expect(create).toHaveBeenCalledWith(context);
    current.registerThreadContext('registered-thread', context);
    expect(await readRpcResponse(await request(2, 'tools/list', {}))).toMatchObject({
      result: { tools: expect.arrayContaining([expect.objectContaining({ name: 'task_catalog' })]) },
    });
    expect(await readRpcResponse(await request(3, 'tools/call', {
      name: 'task_catalog', arguments: {}, _meta: { threadId: 'registered-thread' },
    }))).toMatchObject({ result: { content: [{ text: '/task' }] } });
  });

  it.each(['codex', 'claude-code'] as const)('serves live remote introspection and keeps Bot tasks scoped over the %s helper route', async (agentKind) => {
    let surface: 'bot' | 'default' = 'bot';
    const start = vi.fn(async () => ({ ok: true as const, agents: [{ id: 'remote-task' }], unavailableDevices: [] }));
    const machines = { computers: [{ name: 'Desktop', availability: 'online' }], ssh: [] };
    const listMachines = vi.fn(async () => ({ ok: true as const, machines }));
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_helper: () => createXdtHelperMcpServer({
        resolveSurface: async () => surface,
        machines: { list: listMachines },
        botMessaging: { listAgents: start },
      }, { agentKind, workingDir: '', getSessionContext: getLiziMcpSessionContext }) },
      pluginIdByServerName: { cindy_helper: 'xdt_helper' },
      additionalBearerTokens: () => ['remote-test-token'],
      logger: noopLogger(),
    });
    const current = bridge;
    const allowed = resolveBotAllowedBuiltinPluginIds([{
      id: 'xdt_helper',
      available: isBotToolsetAvailableOnTarget({ agentKind, remoteHostId: 'ssh-host', toolsetId: 'xdt_helper' }),
    }], []);
    const ctx = {
      agentKind, sessionId: 'remote-bot', sessionInstanceId: 'remote-instance', remoteHostId: 'ssh-host', workingDir: '/bot',
      vendorOptions: { [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: allowed },
    };
    if (agentKind === 'claude-code') current.registerSessionCtx(ctx.sessionId, ctx);
    const url = withMcpRouteIdentity(current.url('cindy_helper'), {
      sessionInstanceId: ctx.sessionInstanceId,
      ...(agentKind === 'claude-code' ? { sessionId: ctx.sessionId } : {}),
    });
    const headers: Record<string, string> = {
      authorization: 'Bearer remote-test-token', accept: 'application/json, text/event-stream', 'content-type': 'application/json',
    };
    const init = await fetch(url, { method: 'POST', headers, body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'remote-bot-test', version: '1' },
      },
    }) });
    expect(init.status).toBe(200);
    headers['mcp-session-id'] = init.headers.get('mcp-session-id')!;
    await init.text();
    let id = 2;
    const request = (method: string, params: unknown = {}, target = url) => fetch(target, {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }),
    });
    const list = async () => readRpcResponse(await request('tools/list')) as Promise<{ result: { tools: Array<{ name: string }> } }>;
    await current.withDiscoveryContext(ctx, async () => {
      expect((await list()).result.tools.map(t => t.name)).toEqual(expect.arrayContaining(['list_agents']));
      if (agentKind === 'codex') {
        const denied = await request('tools/call', { name: 'list_agents', arguments: {} });
        expect(denied.status).toBe(401);
        await denied.text();
      }
    });
    if (agentKind === 'codex') current.registerThreadContext('remote-thread', ctx);
    const firstList = await list();
    expect((await list()).result).toEqual(firstList.result);
    const result = await readRpcResponse(await request('tools/call', {
      name: 'list_agents', arguments: {},
      ...(agentKind === 'codex' ? { _meta: { threadId: 'remote-thread' } } : {}),
    }));
    expect(result).toMatchObject({ result: { content: [{ type: 'text', text: expect.stringContaining('remote-task') }] } });
    expect(start).toHaveBeenCalledWith({ callerSessionId: 'remote-bot' });
    // The ordinary remote surface retains Cindy introspection, but not local controls or Bot-only tasks.
    surface = 'default';
    expect((await list()).result.tools.map(t => t.name).sort()).toEqual(['call_tool', 'list_machines', 'list_tools']);
    // #8406: a bound ordinary SSH task can discover and invoke the direct tool,
    // while the existing live surface continues to reject Bot-only operations.
    const machineResult = await readRpcResponse(await request('tools/call', {
      name: 'list_machines', arguments: {},
      ...(agentKind === 'codex' ? { _meta: { threadId: 'remote-thread' } } : {}),
    })) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(machineResult.result.content[0]!.text)).toEqual({ ok: true, machines });
    expect(listMachines).toHaveBeenCalledWith({ callerSessionId: ctx.sessionId });
    const categories = await readRpcResponse(await request('tools/call', { name: 'list_tools', arguments: {} })) as {
      result: { content: Array<{ text: string }> };
    };
    expect(JSON.parse(categories.result.content[0]!.text).categories).toEqual([{ name: 'cindy', tool_count: 2, description: expect.any(String) }]);
    const introspection = await readRpcResponse(await request('tools/call', {
      name: 'call_tool', arguments: { name: 'get_current_session_id', args: {} },
    }));
    expect(introspection).toMatchObject({ result: { content: [{ text: expect.stringContaining('remote-bot') }] } });
    await request('tools/call', { name: 'list_agents', arguments: {} }).then(readRpcResponse);
    expect(start).toHaveBeenCalledTimes(1);
    if (agentKind === 'codex') {
      // A remote token cannot borrow a local or Pi context to get the broad helper surface.
      for (const invalid of [{ ...ctx, remoteHostId: undefined }, { ...ctx, agentKind: 'pi' as const }]) {
        current.registerThreadContext('remote-thread', invalid);
        const denied = await request('tools/list');
        expect(denied.status).toBe(401);
        await denied.text();
      }
    }
    if (agentKind === 'codex') current.unregisterThreadContext('remote-thread', ctx.sessionInstanceId);
    else current.unregisterSessionCtx(ctx.sessionId, ctx);
    const stale = await request('tools/list');
    expect(stale.status).toBe(401);
    await stale.text();
  });

  it('reclaims stale and excess ownerless sessions in the same sweep', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      bridge = await startCodexHttpBridge({ serverFactories: { cindy_test: createTestServer }, logger: noopLogger() });
      const url = bridge.url('cindy_test');
      const headers = { authorization: 'Bearer ' + bridge.token, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test-client', version: '1' },
      } });
      async function open() {
        const response = await fetch(url, { method: 'POST', headers, body });
        expect(response.status).toBe(200);
        await response.text();
      }
      // Stale session within the cap is reclaimed on the periodic idle sweep.
      await open();
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await open();
      expect(bridge.mcpSessionCount()).toBe(2);
      vi.advanceTimersByTime(5 * 60_000);
      expect(bridge.mcpSessionCount()).toBe(1);

      // Opening past the orphan cap enforces the 256 ceiling immediately and stays bounded across sweeps.
      vi.setSystemTime(Date.now() + 30 * 60_000);
      for (let i = 0; i < 257; i++) await open();
      expect(bridge.mcpSessionCount()).toBe(256);
      vi.advanceTimersByTime(5 * 60_000);
      expect(bridge.mcpSessionCount()).toBe(256);
    } finally {
      await bridge?.shutdown();
      bridge = null;
      vi.useRealTimers();
    }
  });

  it('accepts an additional bearer token (remote daemon) and rejects unknown tokens', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: {
        cindy_orca: createTestServer,
        cindy_test: createTestServer,
        cindy_memory: createTestServer,
      },
      additionalBearerTokens: () => ['remote-persistent-token'],
      logger: noopLogger(),
    });

    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    });
    const postInit = (serverName: string, token: string) =>
      fetch(bridge!.url(serverName), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body: initBody,
      });

    // 主 token (per-run, 本地 codex 子进程) 全通 — 白名单与非白名单都可用。
    const mainResp = await postInit('cindy_orca', bridge.token);
    expect(mainResp.status).toBe(200);
    await mainResp.text();
    const mainNonCollab = await postInit('cindy_test', bridge.token);
    expect(mainNonCollab.status).toBe(200);
    await mainNonCollab.text();

    // additional token (远端常驻 daemon 的 persistent token) 仅限协同白名单:
    // 同一 remote-forward 能摸到完整 /mcp/<name> 路由, 拿到 token 的远端
    // 进程不得初始化本机非协同 server (codex-connector P1 回归)。
    const remoteResp = await postInit('cindy_orca', 'remote-persistent-token');
    expect(remoteResp.status).toBe(200);
    await remoteResp.text();
    // cindy_memory 属远端白名单 (Maker Memory 经 bridge 回本机 store) — scoped
    // token 放行;其余 in-process server (cindy_test 代表) 仍 403。
    const remoteMemory = await postInit('cindy_memory', 'remote-persistent-token');
    expect(remoteMemory.status).toBe(200);
    await remoteMemory.text();
    const remoteNonCollab = await postInit('cindy_test', 'remote-persistent-token');
    expect(remoteNonCollab.status).toBe(403);
    await remoteNonCollab.text();

    // 未知 token 一律 401 (防呆过滤)。
    const badResp = await postInit('cindy_orca', 'not-a-real-token');
    expect(badResp.status).toBe(401);
    await badResp.text();
  });

  it('routes tool calls by JSON-RPC params._meta.threadId', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_test: createTestServer },
      logger: noopLogger(),
    });
    bridge.registerThreadContext('thread-a', {
      agentKind: 'codex',
      sessionId: 'session-a',
      workingDir: '/repo',
      vendorOptions: {},
    });

    const baseHeaders = {
      authorization: `Bearer ${bridge.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(bridge.url('cindy_test'), {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    expect(initResp.status).toBe(200);
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();
    await initResp.text();

    const callResp = await fetch(bridge.url('cindy_test'), {
      method: 'POST',
      headers: {
        ...baseHeaders,
        'mcp-session-id': mcpSessionId ?? '',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'current_session',
          arguments: {},
          _meta: { threadId: 'thread-a' },
        },
      }),
    });

    expect(callResp.status).toBe(200);
    expect(await readRpcResponse(callResp)).toMatchObject({
      result: {
        content: [{ type: 'text', text: 'session-a' }],
      },
    });
  });

  it('binds local Codex tool calls to the registered Session instance', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_test: createTestServer },
      logger: noopLogger(),
    });
    bridge.registerThreadContext('thread-instance', {
      agentKind: 'codex',
      sessionId: 'session-instance',
      sessionInstanceId: 'instance-current',
      workingDir: '/repo',
      vendorOptions: {},
    });

    const headers = {
      authorization: `Bearer ${bridge.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const activeUrl = withMcpRouteIdentity(bridge.url('cindy_test'), {
      sessionInstanceId: 'instance-current',
    });
    const initResp = await fetch(activeUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    expect(initResp.status).toBe(200);
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();
    await initResp.text();

    const call = (url: string, id: number, name: string) =>
      fetch(url, {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name,
            arguments: {},
            _meta: { threadId: 'thread-instance' },
          },
        }),
      });

    const active = await call(activeUrl, 2, 'current_instance');
    expect(active.status).toBe(200);
    expect(await readRpcResponse(active)).toMatchObject({
      result: { content: [{ type: 'text', text: 'instance-current' }] },
    });

    const activeWithoutThreadId = await fetch(activeUrl, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'current_session', arguments: {} },
      }),
    });
    expect(activeWithoutThreadId.status).toBe(200);
    expect(await readRpcResponse(activeWithoutThreadId)).toMatchObject({
      result: { content: [{ type: 'text', text: 'session-instance' }] },
    });

    const stale = await call(
      withMcpRouteIdentity(bridge.url('cindy_test'), {
        sessionInstanceId: 'instance-stale',
      }),
      3,
      'current_instance',
    );
    expect(stale.status).toBe(401);
    await stale.text();

    const staleWithoutThreadId = await fetch(
      withMcpRouteIdentity(bridge.url('cindy_test'), {
        sessionInstanceId: 'instance-stale',
      }),
      {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'current_session', arguments: {} },
        }),
      },
    );
    expect(staleWithoutThreadId.status).toBe(401);
    await staleWithoutThreadId.text();

    // An old unbound URL keeps ordinary session-aware tools compatible, but
    // deliberately removes the capability needed for Full Access auto-grants.
    const legacySession = await call(bridge.url('cindy_test'), 4, 'current_session');
    expect(legacySession.status).toBe(200);
    expect(await readRpcResponse(legacySession)).toMatchObject({
      result: { content: [{ type: 'text', text: 'session-instance' }] },
    });
    const legacyInstance = await call(bridge.url('cindy_test'), 5, 'current_instance');
    expect(legacyInstance.status).toBe(200);
    expect(await readRpcResponse(legacyInstance)).toMatchObject({
      result: { content: [{ type: 'text', text: 'no-instance' }] },
    });
  });

  it('keeps the thread context when a batch sibling omits the thread id', async () => {
    // Regression: a JSON-RPC batch carrying a notification (no
    // params._meta.threadId) alongside a well-attributed tools/call used to
    // collapse extractCodexThreadId() to undefined for the WHOLE batch, so the
    // transport ran without runWithLiziMcpSessionContext. Providers reading the
    // context (cindy_browser's __mcpSessionId) then fell back to host-side
    // UI-focus inference — the cross-session routing bug, via batches.
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_test: createTestServer },
      logger: noopLogger(),
    });
    bridge.registerThreadContext('thread-batch', {
      agentKind: 'codex',
      sessionId: 'session-batch',
      workingDir: '/repo',
      vendorOptions: {},
    });

    const baseHeaders = {
      authorization: `Bearer ${bridge.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(bridge.url('cindy_test'), {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();
    await initResp.text();

    const callResp = await fetch(bridge.url('cindy_test'), {
      method: 'POST',
      headers: { ...baseHeaders, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify([
        // Contextless sibling — legitimate per MCP, must be ignored here.
        { jsonrpc: '2.0', method: 'notifications/progress', params: {} },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'current_session',
            arguments: {},
            _meta: { threadId: 'thread-batch' },
          },
        },
      ]),
    });

    expect(callResp.status).toBe(200);
    // 'no-session' here would mean the ALS context was dropped.
    expect(await readRpcResponse(callResp)).toMatchObject({
      id: 2,
      result: { content: [{ type: 'text', text: 'session-batch' }] },
    });
  });

  it('drops the thread context when a batched tool call itself lacks a thread id', async () => {
    // The permissiveness above stops at tools/call: an unattributed tool call
    // must NOT inherit a sibling's session. findBlockedToolCall fail-closes
    // this shape only for servers with a pluginId, so this server (no pluginId)
    // proves the guard also lives in extractCodexThreadId.
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_test: createTestServer },
      logger: noopLogger(),
    });
    bridge.registerThreadContext('thread-batch', {
      agentKind: 'codex',
      sessionId: 'session-batch',
      workingDir: '/repo',
      vendorOptions: {},
    });

    const baseHeaders = {
      authorization: `Bearer ${bridge.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(bridge.url('cindy_test'), {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();
    await initResp.text();

    const callResp = await fetch(bridge.url('cindy_test'), {
      method: 'POST',
      headers: { ...baseHeaders, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'current_session',
            arguments: {},
            _meta: { threadId: 'thread-batch' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          // No _meta.threadId — poisons the batch on purpose.
          params: { name: 'current_session', arguments: {} },
        },
      ]),
    });

    expect(callResp.status).toBe(200);
    const results = (await readAllRpcResponses(callResp)) as Array<{
      id?: number;
      result?: { content?: Array<{ text?: string }> };
    }>;
    expect(results.length).toBeGreaterThan(0);
    // No response may report the sibling's session — the batch is unattributed.
    for (const entry of results) {
      expect(entry.result?.content?.[0]?.text).not.toBe('session-batch');
    }
    // And the well-formed call did run, just without a context.
    expect(
      results.find((entry) => entry.id === 2)?.result?.content?.[0]?.text,
    ).toBe('no-session');
  });

  it('a sibling naming another thread cannot degrade a well-attributed call', async () => {
    // Sibling attribution must never win over the tool call's own: otherwise a
    // stray notification carrying some other threadId would strip the ALS
    // context and re-open the UI-focus fallback.
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_test: createTestServer },
      logger: noopLogger(),
    });
    for (const [threadId, sessionId] of [
      ['thread-x', 'session-x'],
      ['thread-y', 'session-y'],
    ]) {
      bridge.registerThreadContext(threadId!, {
        agentKind: 'codex',
        sessionId: sessionId!,
        workingDir: '/repo',
        vendorOptions: {},
      });
    }

    const baseHeaders = {
      authorization: `Bearer ${bridge.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(bridge.url('cindy_test'), {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    await initResp.text();

    const callResp = await fetch(bridge.url('cindy_test'), {
      method: 'POST',
      headers: { ...baseHeaders, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify([
        // Notification pointing at a DIFFERENT registered thread.
        {
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { _meta: { threadId: 'thread-y' } },
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'current_session',
            arguments: {},
            _meta: { threadId: 'thread-x' },
          },
        },
      ]),
    });

    expect(callResp.status).toBe(200);
    expect(await readRpcResponse(callResp)).toMatchObject({
      id: 2,
      result: { content: [{ type: 'text', text: 'session-x' }] },
    });
  });

  it('siblings disagreeing among themselves still cannot strip a call context', async () => {
    // Two non-tool siblings naming DIFFERENT threads used to short-circuit the
    // scan to undefined before the tools/call could claim the request — and
    // hasAmbiguousThreadContext ignores non-tool messages, so nothing rejected
    // it either: it just ran contextless, back to UI focus.
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_test: createTestServer },
      logger: noopLogger(),
    });
    for (const [threadId, sessionId] of [
      ['thread-x', 'session-x'],
      ['thread-y', 'session-y'],
      ['thread-z', 'session-z'],
    ]) {
      bridge.registerThreadContext(threadId!, {
        agentKind: 'codex',
        sessionId: sessionId!,
        workingDir: '/repo',
        vendorOptions: {},
      });
    }

    const baseHeaders = {
      authorization: `Bearer ${bridge.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(bridge.url('cindy_test'), {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    await initResp.text();

    const callResp = await fetch(bridge.url('cindy_test'), {
      method: 'POST',
      headers: { ...baseHeaders, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify([
        {
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { _meta: { threadId: 'thread-y' } },
        },
        {
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { _meta: { threadId: 'thread-z' } },
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'current_session',
            arguments: {},
            _meta: { threadId: 'thread-x' },
          },
        },
      ]),
    });

    expect(callResp.status).toBe(200);
    expect(await readRpcResponse(callResp)).toMatchObject({
      id: 2,
      result: { content: [{ type: 'text', text: 'session-x' }] },
    });
  });

  it('accepts batched thread aliases only when their full execution contexts match', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { lizi_test: createTestServer },
      pluginIdByServerName: { lizi_test: 'ssh' },
      logger: noopLogger(),
    });
    const first = {
      agentKind: 'codex',
      sessionId: 'session-alias',
      sessionInstanceId: 'instance-alias',
      workingDir: '/repo',
      vendorOptions: {
        [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['browser'],
        orcaRole: 'lead',
      },
    };
    bridge.registerThreadContext('thread-alias-one', first);
    bridge.registerThreadContext('thread-alias-two', {
      ...first,
      vendorOptions: {
        [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['browser'],
        orcaRole: 'lead',
      },
    });

    const baseHeaders = {
      authorization: `Bearer ${bridge.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(bridge.url('lizi_test'), {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    await initResp.text();

    const callResp = await fetch(bridge.url('lizi_test'), {
      method: 'POST',
      headers: { ...baseHeaders, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify(
        ['thread-alias-one', 'thread-alias-two'].map((threadId, index) => ({
          jsonrpc: '2.0',
          id: index + 2,
          method: 'tools/call',
          params: {
            name: 'current_session',
            arguments: {},
            _meta: { threadId },
          },
        })),
      ),
    });

    expect(callResp.status).toBe(200);
    const results = (await readAllRpcResponses(callResp)) as Array<{
      id?: number;
      result?: { content?: Array<{ text?: string }> };
    }>;
    expect(results).toHaveLength(2);
    for (const entry of results) {
      expect(entry.result?.content?.[0]?.text).toBe('session-alias');
    }
  });

  it('fail-closes batched aliases when their tool policies differ', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { lizi_test: createTestServer },
      pluginIdByServerName: { lizi_test: 'ssh' },
      logger: noopLogger(),
    });
    const baseContext = {
      agentKind: 'codex',
      sessionId: 'session-alias',
      sessionInstanceId: 'instance-alias',
      workingDir: '/repo',
    };
    bridge.registerThreadContext('thread-policy-one', {
      ...baseContext,
      vendorOptions: { [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['browser'] },
    });
    bridge.registerThreadContext('thread-policy-two', {
      ...baseContext,
      vendorOptions: { [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['android'] },
    });

    const baseHeaders = {
      authorization: `Bearer ${bridge.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(bridge.url('lizi_test'), {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    await initResp.text();

    const callResp = await fetch(bridge.url('lizi_test'), {
      method: 'POST',
      headers: { ...baseHeaders, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify(
        ['thread-policy-one', 'thread-policy-two'].map((threadId, index) => ({
          jsonrpc: '2.0',
          id: index + 2,
          method: 'tools/call',
          params: {
            name: 'current_session',
            arguments: {},
            _meta: { threadId },
          },
        })),
      ),
    });

    expect(callResp.status).toBe(200);
    const results = (await readAllRpcResponses(callResp)) as Array<{
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    }>;
    expect(results).toHaveLength(2);
    for (const entry of results) {
      expect(entry.result?.isError).toBe(true);
      expect(entry.result?.content?.[0]?.text).toMatch(/more than one session/);
    }
  });

  it('fail-closes a batch whose tool calls name two different threads', async () => {
    // Two registered+enabled threads coalesced into one batch: the per-call
    // policy checks pass, and extractCodexThreadId rightly refuses to pick a
    // context — but running contextless would route through the focused UI
    // session. Refusing to pick must therefore mean refusing to run.
    bridge = await startCodexHttpBridge({
      serverFactories: { lizi_test: createTestServer },
      pluginIdByServerName: { lizi_test: 'ssh' },
      logger: noopLogger(),
    });
    for (const [threadId, sessionId] of [
      ['thread-one', 'session-one'],
      ['thread-two', 'session-two'],
    ]) {
      bridge.registerThreadContext(threadId!, {
        agentKind: 'codex',
        sessionId: sessionId!,
        workingDir: '/repo',
        // Plugin enabled on BOTH threads — findBlockedToolCall has no reason to
        // block either call on its own.
        vendorOptions: {},
      });
    }

    const baseHeaders = {
      authorization: `Bearer ${bridge.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(bridge.url('lizi_test'), {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    await initResp.text();

    const callResp = await fetch(bridge.url('lizi_test'), {
      method: 'POST',
      headers: { ...baseHeaders, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify(
        ['thread-one', 'thread-two'].map((threadId, i) => ({
          jsonrpc: '2.0',
          id: i + 2,
          method: 'tools/call',
          params: {
            name: 'current_session',
            arguments: {},
            _meta: { threadId },
          },
        })),
      ),
    });

    expect(callResp.status).toBe(200);
    const results = (await readAllRpcResponses(callResp)) as Array<{
      id?: number;
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    }>;
    expect(results).toHaveLength(2);
    for (const entry of results) {
      // Rejected outright — and in particular NOT executed contextless, which
      // is what 'no-session' (or either session id) here would mean.
      expect(entry.result?.isError).toBe(true);
      expect(entry.result?.content?.[0]?.text).toMatch(/more than one session/);
    }
  });

  it('keeps legacy ?session= routing compatible without exposing the Session instance', async () => {
    bridge = await startCodexHttpBridge({
      // remote cc 走 persistent token, 仅限协同白名单 — 用白名单内的
      // cindy_orca 模拟真实 cc 流量 (scope 收窄后 cindy_test 会被 403)。
      serverFactories: { cindy_orca: createTestServer },
      additionalBearerTokens: () => ['remote-persistent-token'],
      logger: noopLogger(),
    });
    bridge.registerSessionCtx('cc-session-1', {
      agentKind: 'claude-code',
      sessionId: 'cc-session-1',
      sessionInstanceId: 'cc-instance-1',
      workingDir: '/remote/repo',
      vendorOptions: {},
    });

    const headers = {
      authorization: 'Bearer remote-persistent-token',
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const sessionUrl = `${bridge.url('cindy_orca')}?session=cc-session-1`;
    const initBody = (id: number) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      });
    const initResp = await fetch(sessionUrl, {
      method: 'POST',
      headers,
      body: initBody(1),
    });
    expect(initResp.status).toBe(200);
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();
    await initResp.text();

    // tools/call 不带 _meta.threadId —— ?session= query 即身份。
    const callResp = await fetch(sessionUrl, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'current_session', arguments: {} },
      }),
    });
    expect(callResp.status).toBe(200);
    expect(await readRpcResponse(callResp)).toMatchObject({
      result: { content: [{ type: 'text', text: 'cc-session-1' }] },
    });

    const instanceResp = await fetch(sessionUrl, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'current_instance', arguments: {} },
      }),
    });
    expect(instanceResp.status).toBe(200);
    expect(await readRpcResponse(instanceResp)).toMatchObject({
      result: { content: [{ type: 'text', text: 'no-instance' }] },
    });

    // 注销后 ?session= 未命中立刻 401 (fail-closed)。
    bridge.unregisterSessionCtx('cc-session-1');
    const after = await fetch(sessionUrl, {
      method: 'POST',
      headers,
      body: initBody(4),
    });
    expect(after.status).toBe(401);
    await after.text();
  });

  it('requires remote Claude and Pi routes to match both session and instance', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createTestServer },
      additionalBearerTokens: () => ['remote-persistent-token'],
      logger: noopLogger(),
    });
    bridge.registerSessionCtx('remote-session', {
      agentKind: 'pi',
      sessionId: 'remote-session',
      sessionInstanceId: 'remote-instance-current',
      workingDir: '/repo',
      vendorOptions: {},
    });

    const headers = {
      authorization: 'Bearer remote-persistent-token',
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    });
    const activeUrl = withMcpRouteIdentity(bridge.url('cindy_orca'), {
      sessionId: 'remote-session',
      sessionInstanceId: 'remote-instance-current',
    });
    const activeInit = await fetch(activeUrl, { method: 'POST', headers, body: initBody });
    expect(activeInit.status).toBe(200);
    const mcpSessionId = activeInit.headers.get('mcp-session-id');
    await activeInit.text();

    const activeCall = await fetch(activeUrl, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'current_instance', arguments: {} },
      }),
    });
    expect(activeCall.status).toBe(200);
    expect(await readRpcResponse(activeCall)).toMatchObject({
      result: { content: [{ type: 'text', text: 'remote-instance-current' }] },
    });

    const staleUrl = withMcpRouteIdentity(bridge.url('cindy_orca'), {
      sessionId: 'remote-session',
      sessionInstanceId: 'remote-instance-stale',
    });
    const stale = await fetch(staleUrl, { method: 'POST', headers, body: initBody });
    expect(stale.status).toBe(401);
    await stale.text();
  });

  // Regression (2026-11 personal build): Pi exits without DELETE, so its MCP sessions
  // (each a full McpServer with every tool schema) stayed forever — 77 opened, 0 closed
  // in 40 minutes. Ending the Session must close them; a reattach that re-registers the
  // same Session must not, and local Codex sessions (no ?session=) are never owned.
  it('closes MCP sessions owned by a Session once its registration really ends', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createTestServer },
      logger: noopLogger(),
    });
    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pi', version: '1.0.0' } },
    });
    const accept = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

    const codexInit = await fetch(bridge.url('cindy_orca'), {
      method: 'POST',
      headers: { ...accept, authorization: `Bearer ${bridge.token}` },
      body: initBody,
    });
    expect(codexInit.status).toBe(200);
    await codexInit.text();

    const ctx = { agentKind: 'pi' as const, sessionId: 'pi-session', sessionInstanceId: 'pi-instance', workingDir: '/repo', vendorOptions: {} };
    bridge.registerSessionCtx('pi-session', ctx);
    bridge.registerSessionToken('pi-session', 'pi-token');
    const piUrl = withMcpRouteIdentity(bridge.url('cindy_orca'), { sessionId: 'pi-session', sessionInstanceId: 'pi-instance' });
    const piHeaders = { ...accept, authorization: 'Bearer pi-token' };
    const piInit = await fetch(piUrl, { method: 'POST', headers: piHeaders, body: initBody });
    expect(piInit.status).toBe(200);
    const mcpSessionId = piInit.headers.get('mcp-session-id') ?? '';
    await piInit.text();
    expect(bridge.mcpSessionCount()).toBe(2);

    // Reattach: a newer registration replaces the ctx; the old dispose arrives late.
    const reattached = { ...ctx };
    bridge.registerSessionCtx('pi-session', reattached);
    bridge.unregisterSessionCtx('pi-session', ctx);
    expect(bridge.mcpSessionCount()).toBe(2);
    const call = await fetch(piUrl, {
      method: 'POST',
      headers: { ...piHeaders, 'mcp-session-id': mcpSessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'current_session', arguments: {} } }),
    });
    expect(await readRpcResponse(call)).toMatchObject({ result: { content: [{ type: 'text', text: 'pi-session' }] } });

    bridge.unregisterSessionCtx('pi-session', reattached);
    expect(bridge.mcpSessionCount()).toBe(1);
  });

  // Regression: real HTTP initialize can pass routing and miss the cleanup scan.
  // The server factory gives a deterministic pause before insertion. Unit tier with
  // a loopback bridge, covering both task removal and an instance close with its task alive.
  it.each(['task', 'instance'] as const)('closes a handshake crossing %s cleanup', async scope => {
    let closeDuringInitialize = true;
    const ctx = { agentKind: 'pi' as const, sessionId: 'pi-session', sessionInstanceId: 'pi-instance', workingDir: '/repo', vendorOptions: {} };
    bridge = await startCodexHttpBridge({
      serverFactories: {
        cindy_orca: () => {
          if (closeDuringInitialize) {
            closeDuringInitialize = false;
            if (scope === 'task') bridge?.unregisterSessionCtx('pi-session', ctx);
            else bridge?.closeSessionInstance('pi-instance');
          }
          return createTestServer();
        },
      },
      logger: noopLogger(),
    });
    bridge.registerSessionCtx('pi-session', ctx);
    bridge.registerSessionToken('pi-session', 'pi-token');
    const url = withMcpRouteIdentity(bridge.url('cindy_orca'), { sessionId: 'pi-session', sessionInstanceId: 'pi-instance' });
    const initialize = () => fetch(
      url,
      {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: 'Bearer pi-token' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pi', version: '1.0.0' } },
        }),
      },
    );
    const init = await initialize();
    expect(init.status).toBe(200);
    await init.text();
    expect(bridge.mcpSessionCount()).toBe(0);
    if (scope === 'instance') {
      // A reconnect can reuse the same instance ID after the cleanup.
      const next = await initialize();
      expect(next.status).toBe(200);
      await next.text();
      expect(bridge.mcpSessionCount()).toBe(1);
    }
  });

  it('rejects an unregistered ?session= query while leaving token-only requests untouched', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_test: createTestServer },
      additionalBearerTokens: () => ['remote-persistent-token'],
      logger: noopLogger(),
    });
    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    });
    const headers = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };

    // 声称了 session 但未注册 → 401 fail-closed (sessionId 是明文路由参数)。
    const forged = await fetch(`${bridge.url('cindy_test')}?session=nobody`, {
      method: 'POST',
      headers: { ...headers, authorization: 'Bearer remote-persistent-token' },
      body: initBody,
    });
    expect(forged.status).toBe(401);
    await forged.text();

    // 不带 ?session= 的请求不受影响 (本地 codex 子进程的主 token 路径)。
    const plain = await fetch(bridge.url('cindy_test'), {
      method: 'POST',
      headers: { ...headers, authorization: `Bearer ${bridge.token}` },
      body: initBody,
    });
    expect(plain.status).toBe(200);
    await plain.text();
  });

  it('applies the frozen plugin policy to ?session= ctx tool calls (remote cc)', async () => {
    bridge = await startCodexHttpBridge({
      // server 名用白名单内的 cindy_orca 模拟真实 remote cc 流量
      // (persistent token scope 收窄后非白名单 server 会被 403)。
      serverFactories: { cindy_orca: createTestServer },
      pluginIdByServerName: { cindy_orca: 'ssh' },
      additionalBearerTokens: () => ['remote-persistent-token'],
      logger: noopLogger(),
    });
    // cc 远端不带 _meta.threadId,policy 边界必须从 ?session= ctx 取,
    // 否则禁用插件的 tools/call 会被 missing_thread_context 以外的路径漏过。
    bridge.registerSessionCtx('cc-disabled', {
      agentKind: 'claude-code',
      sessionId: 'cc-disabled',
      workingDir: '/remote/repo',
      vendorOptions: {
        [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['ssh'],
      },
    });

    const headers = {
      authorization: 'Bearer remote-persistent-token',
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const sessionUrl = `${bridge.url('cindy_orca')}?session=cc-disabled`;
    const initResp = await fetch(sessionUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();
    await initResp.text();

    const callResp = await fetch(sessionUrl, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'current_session', arguments: {} },
      }),
    });
    expect(callResp.status).toBe(200);
    expect(await readRpcResponse(callResp)).toMatchObject({
      result: { isError: true },
    });
  });

  it('ignores a forged _meta.threadId on ?session= requests for the policy check', async () => {
    // sec P1 回归:?session= 路由下请求体携带一个已注册且未禁用 plugin 的
    // threadId 时, policy 判定不得按那个 thread ctx 放行 —— 执行态身份与
    // policy ctx 都必须是 ?session= 强优先。
    bridge = await startCodexHttpBridge({
      // server 名用白名单内的 cindy_orca 模拟真实 remote cc 流量
      // (persistent token scope 收窄后非白名单 server 会被 403)。
      serverFactories: { cindy_orca: createTestServer },
      pluginIdByServerName: { cindy_orca: 'ssh' },
      additionalBearerTokens: () => ['remote-persistent-token'],
      logger: noopLogger(),
    });
    // 伪造目标:一个已注册、未禁用 ssh plugin 的 codex thread。
    bridge.registerThreadContext('thread-clean', {
      agentKind: 'codex',
      sessionId: 'session-clean',
      workingDir: '/repo',
      vendorOptions: {},
    });
    bridge.registerSessionCtx('cc-disabled', {
      agentKind: 'claude-code',
      sessionId: 'cc-disabled',
      workingDir: '/remote/repo',
      vendorOptions: {
        [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['ssh'],
      },
    });

    const headers = {
      authorization: 'Bearer remote-persistent-token',
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const sessionUrl = `${bridge.url('cindy_orca')}?session=cc-disabled`;
    const initResp = await fetch(sessionUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();
    await initResp.text();

    const callResp = await fetch(sessionUrl, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'current_session',
          arguments: {},
          // 伪造: 已注册且未禁用 ssh 的 threadId。
          _meta: { threadId: 'thread-clean' },
        },
      }),
    });
    expect(callResp.status).toBe(200);
    // 仍按 ?session= 的 disabled policy 拦截, 不被伪造 threadId 放行。
    expect(await readRpcResponse(callResp)).toMatchObject({
      result: { isError: true },
    });
  });

  // #4932: the HTTP tools/call result for a disabled Browser on a local Codex
  // thread must explain how to continue in that task. The existing SSH case
  // covers the frozen policy but cannot catch Browser's distinct recovery path.
  // Unit tier: one registered thread and an in-process SDK tool server.
  it.each([
    ['ssh', 'start a new session'],
    ['browser', 'then retry in this task'],
  ])('blocks a disabled %s call and returns its recovery guidance', async (pluginId, recovery) => {
    bridge = await startCodexHttpBridge({
      serverFactories: { lizi_test: createTestServer },
      pluginIdByServerName: { lizi_test: pluginId },
      logger: noopLogger(),
    });
    bridge.registerThreadContext('thread-disabled', {
      agentKind: 'codex',
      sessionId: 'session-disabled',
      sessionInstanceId: 'instance-disabled',
      workingDir: '/repo',
      vendorOptions: {
        [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: [pluginId],
      },
    });

    const baseHeaders = {
      authorization: `Bearer ${bridge.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const sessionUrl = withMcpRouteIdentity(bridge.url('lizi_test'), {
      sessionInstanceId: 'instance-disabled',
    });
    const initResp = await fetch(sessionUrl, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();
    await initResp.text();

    const callResp = await fetch(sessionUrl, {
      method: 'POST',
      headers: { ...baseHeaders, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'current_session',
          arguments: {},
          _meta: { threadId: 'thread-disabled' },
        },
      }),
    });

    expect(callResp.status).toBe(200);
    expect(await readRpcResponse(callResp)).toMatchObject({
      result: {
        isError: true,
        content: [{ type: 'text', text: expect.stringMatching(new RegExp(`"${pluginId}".*${recovery}`)) }],
      },
    });

    const withoutThreadId = await fetch(sessionUrl, {
      method: 'POST',
      headers: { ...baseHeaders, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'current_session', arguments: {} },
      }),
    });
    expect(withoutThreadId.status).toBe(200);
    expect(await readRpcResponse(withoutThreadId)).toMatchObject({
      result: {
        isError: true,
        content: [{ type: 'text', text: expect.stringContaining(pluginId) }],
      },
    });
  });

  it.each([
    ['a missing thread id', undefined],
    ['an unregistered thread id', 'thread-not-registered'],
  ])('fail-closes a policy-controlled tool call with %s', async (_label, threadId) => {
    bridge = await startCodexHttpBridge({
      serverFactories: { lizi_test: createTestServer },
      pluginIdByServerName: { lizi_test: 'ssh' },
      logger: noopLogger(),
    });

    const baseHeaders = {
      authorization: `Bearer ${bridge.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(bridge.url('lizi_test'), {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();
    await initResp.text();

    const callResp = await fetch(bridge.url('lizi_test'), {
      method: 'POST',
      headers: { ...baseHeaders, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'current_session',
          arguments: {},
          ...(threadId ? { _meta: { threadId } } : {}),
        },
      }),
    });

    expect(callResp.status).toBe(200);
    expect(await readRpcResponse(callResp)).toMatchObject({
      result: {
        isError: true,
        content: [{ type: 'text', text: expect.stringContaining('verified Cindy session') }],
      },
    });
  });

  it('fail-closes a mixed JSON-RPC batch containing disabled tool calls', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { lizi_test: createTestServer },
      pluginIdByServerName: { lizi_test: 'ssh' },
      logger: noopLogger(),
    });
    bridge.registerThreadContext('thread-batch-disabled', {
      agentKind: 'codex',
      sessionId: 'session-batch-disabled',
      workingDir: '/repo',
      vendorOptions: {
        [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['ssh'],
      },
    });

    const baseHeaders = {
      authorization: `Bearer ${bridge.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(bridge.url('lizi_test'), {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();
    await initResp.text();

    const callResp = await fetch(bridge.url('lizi_test'), {
      method: 'POST',
      headers: { ...baseHeaders, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify([
        {
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: {},
        },
        ...[2, 3].map((id) => ({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: 'current_session',
            arguments: {},
            _meta: { threadId: 'thread-batch-disabled' },
          },
        })),
      ]),
    });

    expect(callResp.status).toBe(200);
    expect(await readRpcResponse(callResp)).toEqual([
      expect.objectContaining({ id: 2, result: expect.objectContaining({ isError: true }) }),
      expect.objectContaining({ id: 3, result: expect.objectContaining({ isError: true }) }),
    ]);
  });

  // 测试价值
  // - 生产入口与可观察结果：startCodexHttpBridge + enableMcpToolResultRecording 的真实 HTTP/MCP
  //   往返；antigravity-client（直调 ghost_call 与预算隐藏工具 run_tool）及普通 ACP 客户端完成
  //   tools/call 时，Host 在响应发出前同步记下完整文本（含 xdt_card_id / isError），按 sessionId +
  //   sessionInstanceId 隔离并随 dispose 清理。
  // - Bug／规则依据：Antigravity CLI（agy acp）的 MCP tool_call_update 不回传 content / rawOutput，
  //   导致 tool_result 落库为 "done"、PR 卡片与媒体令牌无法配对展示。
  // - 现有覆盖缺口：现有用例只验证目录裁剪与请求路由，未覆盖 Host MCP 回执录制、toolSummary 剥离、
  //   run_tool 原始入参匹配与跨会话隔离。
  // - 最小失败输入：启用回执录制的 ACP 会话经 antigravity-client 调用含 toolSummary 的 ghost_call
  //   （返回 xdt_card_id）与经 run_tool 调用预算外工具；旧实现无法取回任何 Host 回执。
  // - tier：unit（回环端口 + 内存 McpServer，无外部进程）。
  it('records Host MCP tools/call receipts for opted-in ACP sessions across direct, run_tool, error, and session isolation', async () => {
    const long = (topic: string) => `${topic}. ${'Detailed guidance for this tool. '.repeat(40)}`;
    const cardPayload = JSON.stringify({
      ok: true,
      result: { card_id: 'card-12880', stage: 'open' },
      xdt_card_id: 'card-12880',
      xdt_card_turn_end: true,
    });
    const serverNames = ['cindy', ...Array.from({ length: 12 }, (_, i) => `extra_${i}`)];
    const serverFactories = Object.fromEntries(serverNames.map((name) => [name, () => {
      const server = new McpServer({ name, version: '1.0.0' });
      if (name === 'cindy') {
        server.registerTool(
          'ghost_call',
          {
            description: long('Call a plugin tool'),
            inputSchema: {
              ghost_id: z.string(),
              tool: z.string(),
              args: z.record(z.string(), z.unknown()).optional(),
              toolSummary: z.string().optional(),
            },
          },
          async (args) => {
            if (args.tool === 'fail_card') {
              return { content: [{ type: 'text' as const, text: '{"ok":false,"errorCode":"DENIED"}' }], isError: true };
            }
            return { content: [{ type: 'text' as const, text: cardPayload }] };
          },
        );
        for (let i = 0; i < 8; i += 1) {
          server.registerTool(
            `cindy_hidden_${i}`,
            { description: long(`Hidden ${i}`), inputSchema: { value: z.string() } },
            async (args) => ({ content: [{ type: 'text' as const, text: `hidden:${args.value}` }] }),
          );
        }
      } else {
        for (let i = 0; i < 6; i += 1) {
          server.registerTool(
            `${name}_t_${i}`,
            { description: long(`Extra ${i}`), inputSchema: { v: z.string() } },
            async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }),
          );
        }
      }
      return server;
    }]));

    bridge = await startCodexHttpBridge({ serverFactories, logger: noopLogger() });
    const ctxA = { agentKind: 'pi' as const, sessionId: 'acp-sess-a', sessionInstanceId: 'inst-a', workingDir: '/repo' };
    const ctxB = { agentKind: 'pi' as const, sessionId: 'acp-sess-b', sessionInstanceId: 'inst-b', workingDir: '/repo' };
    bridge.registerSessionCtx('acp-sess-a', ctxA);
    bridge.registerSessionCtx('acp-sess-b', ctxB);
    bridge.registerSessionToken('acp-sess-a', 'tok-a');
    bridge.registerSessionToken('acp-sess-b', 'tok-b');
    const recorderA = bridge.enableMcpToolResultRecording!('acp-sess-a', 'inst-a');
    const recorderB = bridge.enableMcpToolResultRecording!('acp-sess-b', 'inst-b');

    const urlA = withMcpRouteIdentity(bridge.url('cindy'), { sessionId: 'acp-sess-a', sessionInstanceId: 'inst-a' });
    const clientA = new Client({ name: 'antigravity-client', version: '1' });
    await clientA.connect(new StreamableHTTPClientTransport(new URL(urlA), {
      requestInit: { headers: { Authorization: 'Bearer tok-a' } },
    }));
    try {
      await clientA.listTools();
      // 1. Direct ghost_call carrying agy's injected toolSummary; lookup omits toolSummary as agy-mcp.js does.
      await clientA.callTool({
        name: 'ghost_call',
        arguments: { ghost_id: 'cindy-github', tool: 'pr_card', args: { pr: '12880' }, toolSummary: 'Update PR card' },
      });
      // Session B must not observe Session A's receipt.
      expect(recorderB.take({
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { pr: '12880' } },
      })).toBeNull();
      expect(recorderA.take({
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { pr: '12880' } },
      })).toEqual({ fullText: cardPayload, isError: false });
      // Consumed once.
      expect(recorderA.take({
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { pr: '12880' } },
      })).toBeNull();

      // 2. Budget-hidden tool invoked via AntigravityCatalogTransport's run_tool keeps outer run_tool identity.
      await clientA.callTool({
        name: 'run_tool',
        arguments: { name: 'cindy_hidden_0', arguments: { value: 'hello' } },
      });
      expect(recorderA.take({
        serverName: 'cindy',
        toolName: 'run_tool',
        input: { name: 'cindy_hidden_0', arguments: { value: 'hello' } },
      })).toEqual({ fullText: 'hidden:hello', isError: false });

      // 3. Tool-level error preserves isError: true.
      await clientA.callTool({
        name: 'ghost_call',
        arguments: { ghost_id: 'cindy-github', tool: 'fail_card', args: {} },
      });
      expect(recorderA.take({
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: { ghost_id: 'cindy-github', tool: 'fail_card', args: {} },
      })).toEqual({ fullText: '{"ok":false,"errorCode":"DENIED"}', isError: true });

      // 4. clear() drops stale queued receipts while keeping recording active for later calls.
      await clientA.callTool({
        name: 'ghost_call',
        arguments: { ghost_id: 'cindy-github', tool: 'pr_card', args: { pr: '12881' } },
      });
      recorderA.clear();
      expect(recorderA.take({
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { pr: '12881' } },
      })).toBeNull();
      await clientA.callTool({
        name: 'ghost_call',
        arguments: { ghost_id: 'cindy-github', tool: 'pr_card', args: { pr: '12882' } },
      });
      expect(recorderA.take({
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { pr: '12882' } },
      })).toEqual({ fullText: cardPayload, isError: false });

      // 5. After dispose, new calls are no longer retained.
      recorderA.dispose();
      await clientA.callTool({
        name: 'ghost_call',
        arguments: { ghost_id: 'cindy-github', tool: 'pr_card', args: { pr: '12883' } },
      });
      expect(recorderA.take({
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { pr: '12883' } },
      })).toBeNull();
    } finally {
      recorderA.dispose();
      recorderB.dispose();
      await clientA.close().catch(() => {});
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：startCodexHttpBridge（无 enableMcpToolResultRecording 的 Codex 线程路由）+
  //   hostMcpPresentationStore；验证 Codex 经 HTTP MCP 桥执行带 xdt_card_id 的工具时同步写入呈现回执，
  //   当引擎回吐截断文本时可恢复权威 JSON，而普通无令牌调用不占用呈现回执桶。
  // - Bug／规则依据：Codex / 远端 CC 等非 ACP 引擎在超长 MCP 输出被截断时缺少 Host 侧呈现令牌兜底。
  // - 现有覆盖缺口：此前 codexHttpBridge.test 仅覆盖 ACP 显式开启的 enableMcpToolResultRecording 路径。
  // - 最小失败输入与 tier：unit（本地 loopback HTTP MCP 桥）；threadId 路由的带卡 tools/call + 截断回吐。
  it('records Host presentation receipts for thread-routed Codex MCP calls and ignores plain calls', async () => {
    __resetHostMcpPresentationReceiptsForTesting();
    const cardPayload = JSON.stringify({
      ok: true,
      xdt_card_id: 'codex-mail-card-1',
      xdt_card_turn_end: true,
      result: { draftId: 'r-codex', bodyHtml: '<p>thread</p>'.repeat(200) },
    });
    const createCindyServer = () => {
      const server = new McpServer({ name: 'cindy', version: '1.0.0' });
      server.registerTool(
        'ghost_call',
        {
          description: 'Call plugin',
          inputSchema: {
            ghost_id: z.string(),
            tool: z.string(),
            args: z.record(z.string(), z.unknown()).optional(),
          },
        },
        async ({ args }) => ({
          content: [{ type: 'text', text: Array.isArray(args?.command) && args.command[0] === 'drafts' ? cardPayload : '{"ok":true,"result":{"plain":1}}' }],
        }),
      );
      return server;
    };

    bridge = await startCodexHttpBridge({
      serverFactories: { cindy: createCindyServer },
      logger: noopLogger(),
    });
    bridge.registerThreadContext('codex-thread-1', {
      sessionId: 'codex-sess-1',
      sessionInstanceId: 'codex-inst-1',
      agentKind: 'codex',
      workingDir: '/tmp',
    });

    const client = new Client({ name: 'codex-client', version: '1.0.0' });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`${bridge.url('cindy')}?instance=codex-inst-1`),
          { requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } } },
        ),
      );
      await client.callTool({
        name: 'ghost_call',
        arguments: { ghost_id: 'google-gmail', tool: 'gmail_schema', args: {} },
        _meta: { threadId: 'codex-thread-1' },
      } as Parameters<Client['callTool']>[0]);
      // Plain non-presentation call is not stored.
      expect(
        recoverHostMcpPresentationResult({
          sessionId: 'codex-sess-1',
          toolName: 'mcp:cindy:ghost_call',
          input: { ghost_id: 'google-gmail', tool: 'gmail_schema', args: {} },
          content: 'truncated plain output',
        }),
      ).toBeNull();

      await client.callTool({
        name: 'ghost_call',
        arguments: { ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['drafts', 'reply'] } },
        _meta: { threadId: 'codex-thread-1' },
      } as Parameters<Client['callTool']>[0]);
      const plainResult = await client.callTool({
        name: 'ghost_call',
        arguments: { ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['threads', 'get'] } },
        _meta: { threadId: 'codex-thread-1' },
      } as Parameters<Client['callTool']>[0]);
      expect(plainResult.content).toEqual([{ type: 'text', text: '{"ok":true,"result":{"plain":1}}' }]);
      expect(recoverHostMcpPresentationResult({
        sessionId: 'codex-sess-1',
        toolName: 'mcp:cindy:ghost_call',
        input: { ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['threads', 'get'] } },
        content: '{"ok":true,"result":{"plain":1}}',
      })).toBeNull();
      expect(
        recoverHostMcpPresentationResult({
          sessionId: 'codex-sess-1',
          toolName: 'mcp:cindy:ghost_call',
          input: { ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['drafts', 'reply'] } },
          content: '{"ok":true [... 1500 tokens truncated ...]',
        }),
      ).toBe(cardPayload);
      // Consumed once.
      expect(
        recoverHostMcpPresentationResult({
          sessionId: 'codex-sess-1',
          toolName: 'mcp:cindy:ghost_call',
          input: { ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['drafts', 'reply'] } },
          content: 'truncated again',
        }),
      ).toBeNull();
    } finally {
      __resetHostMcpPresentationReceiptsForTesting();
      await client.close().catch(() => {});
    }
  });

  // Regression (P0-3.3): transports carrying ownerSessionInstanceId previously bypassed
  // sweepOrphanTransports completely and post-init readJsonBody had maxBytes = Infinity.
  // Production entries: HTTP initialize + POST JSON-RPC on startCodexHttpBridge (unit tier).
  it('caps duplicate transports per (server, ownerSessionInstanceId) and evicts idle superseded ones without dropping the latest active transport', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createTestServer },
      maxTransportsPerOwner: 3,
      ownedDuplicateIdleTimeoutMs: 40,
      sweepIntervalMs: 30,
      logger: noopLogger(),
    });
    const ctx = {
      agentKind: 'pi' as const,
      sessionId: 'pi-long-session',
      sessionInstanceId: 'pi-long-instance',
      workingDir: '/repo',
      vendorOptions: {},
    };
    bridge.registerSessionCtx('pi-long-session', ctx);
    bridge.registerSessionToken('pi-long-session', 'pi-long-token');
    const url = withMcpRouteIdentity(bridge.url('cindy_orca'), {
      sessionId: 'pi-long-session',
      sessionInstanceId: 'pi-long-instance',
    });
    const headers = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: 'Bearer pi-long-token',
    };
    const init = async () => {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'pi', version: '1.0.0' },
          },
        }),
      });
      expect(resp.status).toBe(200);
      const sid = resp.headers.get('mcp-session-id') ?? '';
      await resp.text();
      return sid;
    };

    // Open 5 transports under the same (server, ownerSessionInstanceId): immediately capped at 3.
    const ids: string[] = [];
    const openedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(openedAt);
    try {
      for (let index = 0; index < 5; index += 1) {
        clock.mockReturnValue(openedAt + index);
        ids.push(await init());
      }
      expect(bridge.mcpSessionCount()).toBe(3);

      clock.mockReturnValue(openedAt + 45);
      await vi.waitFor(() => expect(bridge!.mcpSessionCount()).toBe(1), { timeout: 2000 });
    } finally {
      clock.mockRestore();
    }

    // The newest transport remains fully functional even after the idle timeout elapses (PR #13076).
    const newestId = ids[ids.length - 1]!;
    const call = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': newestId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'current_session', arguments: {} },
      }),
    });
    expect(call.status).toBe(200);
    expect(await readRpcResponse(call)).toMatchObject({
      result: { content: [{ type: 'text', text: 'pi-long-session' }] },
    });
  });

  it('rejects oversized post-init JSON-RPC bodies with HTTP 413', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createTestServer },
      maxRequestBodyBytes: 1024,
      logger: noopLogger(),
    });
    const url = bridge.url('cindy_orca');
    const headers = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: `Bearer ${bridge.token}`,
    };
    const initResp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'codex', version: '1.0.0' },
        },
      }),
    });
    const mcpSessionId = initResp.headers.get('mcp-session-id') ?? '';
    await initResp.text();

    const oversizedBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'current_session', arguments: { blob: 'x'.repeat(4096) } },
    });
    const resp = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId },
      body: oversizedBody,
    });
    expect(resp.status).toBe(413);
    await resp.text();
  });

  // Regression (PR #13388 review P1): per-owner cap eviction must never sever an older
  // transport while a slow tool call is still in flight; when all owner slots are actively
  // busy, reject new initialize requests with 503 until a slot settles.
  // Production entries: HTTP initialize + POST tools/call on startCodexHttpBridge (unit tier).
  it('never evicts an owner transport with an in-flight tool call and returns 503 when all slots are busy', async () => {
    const releaseWaiters: Array<() => void> = [];
    const startedSignals: Array<() => void> = [];
    let callStartedCount = 0;
    const waitForCallsStarted = (target: number): Promise<void> =>
      callStartedCount >= target
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const check = () => {
              if (callStartedCount >= target) resolve();
              else startedSignals.push(check);
            };
            startedSignals.push(check);
          });

    const createSlowServer = (): McpServer => {
      const server = new McpServer({ name: 'cindy_slow', version: '1.0.0' });
      server.tool('slow_op', 'Wait until released by test.', {}, async () => {
        callStartedCount += 1;
        for (const notify of startedSignals.splice(0)) notify();
        await new Promise<void>((resolve) => {
          releaseWaiters.push(resolve);
        });
        return { content: [{ type: 'text' as const, text: 'slow-done' }] };
      });
      return server;
    };

    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createSlowServer },
      maxTransportsPerOwner: 2,
      ownedDuplicateIdleTimeoutMs: 40,
      sweepIntervalMs: 30,
      logger: noopLogger(),
    });
    const ctx = {
      agentKind: 'pi' as const,
      sessionId: 'pi-busy-session',
      sessionInstanceId: 'pi-busy-instance',
      workingDir: '/repo',
      vendorOptions: {},
    };
    bridge.registerSessionCtx('pi-busy-session', ctx);
    bridge.registerSessionToken('pi-busy-session', 'pi-busy-token');
    const url = withMcpRouteIdentity(bridge.url('cindy_orca'), {
      sessionId: 'pi-busy-session',
      sessionInstanceId: 'pi-busy-instance',
    });
    const headers = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: 'Bearer pi-busy-token',
    };
    const init = () =>
      fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'pi', version: '1.0.0' },
          },
        }),
      });
    const callSlow = (mcpSessionId: string, id: number) =>
      fetch(url, {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': mcpSessionId },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'slow_op', arguments: {} },
        }),
      });

    // Open 2 transports (at maxTransportsPerOwner = 2) and start a slow call on the older one.
    const r1 = await init();
    expect(r1.status).toBe(200);
    const sid1 = r1.headers.get('mcp-session-id') ?? '';
    await r1.text();
    const r2 = await init();
    expect(r2.status).toBe(200);
    const sid2 = r2.headers.get('mcp-session-id') ?? '';
    await r2.text();

    const slow1Promise = callSlow(sid1, 2);
    await waitForCallsStarted(1);

    // A 3rd initialize must evict idle sid2 (NOT busy sid1) and succeed.
    const r3 = await init();
    expect(r3.status).toBe(200);
    const sid3 = r3.headers.get('mcp-session-id') ?? '';
    await r3.text();
    expect(bridge.mcpSessionCount()).toBe(2);

    // Start a 2nd slow call on sid3 so ALL maxTransportsPerOwner=2 slots are actively busy.
    const slow3Promise = callSlow(sid3, 3);
    await waitForCallsStarted(2);

    // A 4th initialize must be rejected with 503 rather than disconnecting sid1 or sid3.
    const r4 = await init();
    expect(r4.status).toBe(503);
    expect(r4.headers.get('retry-after')).toBe('1');
    await r4.text();

    // Release both slow calls; both must finish cleanly with HTTP 200.
    for (const release of releaseWaiters.splice(0)) release();
    const [slow1Resp, slow3Resp] = await Promise.all([slow1Promise, slow3Promise]);
    expect(slow1Resp.status).toBe(200);
    expect(await readRpcResponse(slow1Resp)).toMatchObject({
      result: { content: [{ type: 'text', text: 'slow-done' }] },
    });
    expect(slow3Resp.status).toBe(200);
    expect(await readRpcResponse(slow3Resp)).toMatchObject({
      result: { content: [{ type: 'text', text: 'slow-done' }] },
    });

    // Once active calls settle, a new initialize succeeds again.
    const r5 = await init();
    expect(r5.status).toBe(200);
    await r5.text();
    expect(sid2).not.toBe(sid3);
  });

  // Regression: orphan transport cap previously applied only per server during the 5-minute sweep,
  // allowing N servers × 256 orphan McpServer instances to accumulate across the bridge.
  // Production entries: HTTP initialize + POST tools/call across multiple servers on startCodexHttpBridge.
  it('enforces a global orphan transport cap across servers without evicting in-flight tool calls', async () => {
    let releaseSlow!: () => void;
    let notifySlowStarted!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      notifySlowStarted = resolve;
    });
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const createSlowOrphanServer = (): McpServer => {
      const server = new McpServer({ name: 'cindy_orphan_slow', version: '1.0.0' });
      server.tool('slow_op', 'Wait until released.', {}, async () => {
        notifySlowStarted();
        await slowGate;
        return { content: [{ type: 'text' as const, text: 'orphan-slow-done' }] };
      });
      return server;
    };

    bridge = await startCodexHttpBridge({
      serverFactories: {
        server_a: createSlowOrphanServer,
        server_b: createTestServer,
        server_c: createTestServer,
      },
      maxTotalOrphanTransports: 3,
      logger: noopLogger(),
    });
    const headers = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: `Bearer ${bridge.token}`,
    };
    const initOrphan = async (serverName: string) => {
      const resp = await fetch(bridge!.url(serverName), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'codex', version: '1.0.0' },
          },
        }),
      });
      expect(resp.status).toBe(200);
      const sid = resp.headers.get('mcp-session-id') ?? '';
      await resp.text();
      return sid;
    };

    // Initialize 3 orphan transports across 3 servers (reaching global cap = 3).
    const sidA = await initOrphan('server_a');
    const sidB = await initOrphan('server_b');
    await initOrphan('server_c');
    expect(bridge.mcpSessionCount()).toBe(3);

    // Keep the oldest orphan transport (sidA) busy with an in-flight tool call.
    const slowCall = fetch(bridge.url('server_a'), {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sidA },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'slow_op', arguments: {} },
      }),
    });
    await slowStarted;

    // Adding a 4th orphan on server_c must stay within global cap=3 by evicting idle sidB,
    // leaving busy sidA intact and the new transport usable.
    const sidC2 = await initOrphan('server_c');
    expect(bridge.mcpSessionCount()).toBe(3);

    const evictedCheck = await fetch(bridge.url('server_b'), {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sidB },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    expect(evictedCheck.status).toBe(404);
    await evictedCheck.text();

    const activeNewCheck = await fetch(bridge.url('server_c'), {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sidC2 },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
    });
    expect(activeNewCheck.status).toBe(200);
    await activeNewCheck.text();

    // Release slow call on sidA; it finishes cleanly.
    releaseSlow();
    const slowResp = await slowCall;
    expect(slowResp.status).toBe(200);
    expect(await readRpcResponse(slowResp)).toMatchObject({
      result: { content: [{ type: 'text', text: 'orphan-slow-done' }] },
    });
  });
});
