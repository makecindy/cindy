import http from 'node:http';
import { registerAppServer, clearAppServerConfigs } from '../../mcp-apps/runtime.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ANTIGRAVITY_TOTAL_DECLARATION_BYTES } from '../antigravityToolCatalog.js';
import { COMPANION_CONNECTIONS_MCP_NAME, createCompanionConnectionsProvider } from '../../bot-import/connectionProvider.js';
vi.mock('../../bot-import/host.js', () => ({ continueCompanionImport: vi.fn(), getCompanionImportSetupStatus: vi.fn(), useCindyImportSettings: vi.fn() }));
vi.mock('../../bot-import/runtime.js', () => ({ readCompanionSessionDiscovery: vi.fn(async () => undefined), readCompanionSessionEnvironment: vi.fn(async () => undefined), readCompanionSessionScope: vi.fn(async () => undefined) }));
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createXdtHelperMcpServer, getLiziMcpSessionContext, type LiziMcpSessionContext } from '@cindy/mcps';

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
  recordHostMcpPresentationReceipt,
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
  const AVAILABLE = ['cindy_orca', 'orca_worker_bridge', 'cindy_memory', 'cindy_ssh'];

  it('selectRemoteInjectableServerNames: gate 组合与白名单过滤', () => {
    expect(selectRemoteInjectableServerNames(AVAILABLE, { collabEnabled: true, memoryEnabled: true }))
      .toEqual(['cindy_orca', 'orca_worker_bridge', 'cindy_memory']);
    expect(selectRemoteInjectableServerNames(AVAILABLE, { collabEnabled: true, memoryEnabled: false }))
      .toEqual(['cindy_orca', 'orca_worker_bridge']);
    expect(selectRemoteInjectableServerNames(AVAILABLE, { collabEnabled: false, memoryEnabled: true }))
      .toEqual(['cindy_memory']);
    expect(selectRemoteInjectableServerNames(AVAILABLE, { collabEnabled: false, memoryEnabled: false }))
      .toEqual([]);
    for (const collabEnabled of [true, false]) {
      for (const memoryEnabled of [true, false]) {
        expect(
          selectRemoteInjectableServerNames(AVAILABLE, { collabEnabled, memoryEnabled }),
        ).not.toContain('cindy_ssh');
      }
    }
    expect(
      selectRemoteInjectableServerNames(['cindy_orca'], { collabEnabled: true, memoryEnabled: true }),
    ).toEqual(['cindy_orca']);
  });

  it('computeRemoteMcpFingerprint: 对 serverNames 顺序不敏感, 对集合/成分敏感', () => {
    const base = { token: 'tok', bridgeInstanceId: 'b1', remotePort: 47921 };
    const fp = computeRemoteMcpFingerprint({ ...base, serverNames: ['cindy_orca', 'cindy_memory'] });
    expect(fp).toMatch(/^[0-9a-f]{12}$/);
    expect(computeRemoteMcpFingerprint({ ...base, serverNames: ['cindy_memory', 'cindy_orca'] })).toBe(fp);
    expect(computeRemoteMcpFingerprint({ ...base, serverNames: ['cindy_orca'] })).not.toBe(fp);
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
  });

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

  it('logs only boolean and numeric antigravity catalog diagnostics matching the actual tools/list responses', async () => {
    const logEntries: Array<{ level: 'debug' | 'info'; message: string; fields: Record<string, unknown> }> = [];
    const recordingLogger: Logger = {
      trace() {},
      debug(message, fields) { logEntries.push({ level: 'debug', message, fields: fields ?? {} }); },
      info(message, fields) { logEntries.push({ level: 'info', message, fields: fields ?? {} }); },
      warn() {},
      error() {},
      fatal() {},
      child() { return recordingLogger; },
    };
    const schema: Tool['inputSchema'] = {
      type: 'object', properties: { plugin: { type: 'string' } }, required: ['plugin'],
    };
    const longDescription = (label: string) => `${label}. ${'Detailed guidance for this tool. '.repeat(40)}`;
    const bigTools: Tool[] = Array.from({ length: 8 }, (_, i) => ({
      name: `big_tool_${i}`, description: longDescription(`Big tool ${i}`), inputSchema: schema,
    }));
    const smallTools: Tool[] = [{ name: 'small_tool', description: 'Small tool.', inputSchema: schema }];
    const skipTools: Tool[] = [
      {
        name: 'describe_tool', description: longDescription('Describe tool'),
        inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
      },
      {
        name: 'run_tool', description: longDescription('Run tool'),
        inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
      },
      { name: 'skipped_tool', description: longDescription('Skipped tool'), inputSchema: schema },
    ];
    const makeServer = (name: string, tools: Tool[]): McpServer => {
      const server = new McpServer({ name, version: '1' }, { capabilities: { tools: {} } });
      server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
      return server;
    };
    const serverFactories: Record<string, () => McpServer> = {
      big_server: () => makeServer('big_server', bigTools),
      small_server: () => makeServer('small_server', smallTools),
      skip_server: () => makeServer('skip_server', skipTools),
    };
    for (const name of Array.from({ length: 18 }, (_, i) => `extra_${i}`)) {
      serverFactories[name] = () => makeServer(name, []);
    }
    bridge = await startCodexHttpBridge({ serverFactories, logger: recordingLogger });
    const current = bridge;
    const open = async (clientName: string, serverName: string): Promise<Client> => {
      const client = new Client({ name: clientName, version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(current.url(serverName)), {
        requestInit: { headers: { Authorization: `Bearer ${current.token}` } },
      }));
      return client;
    };
    const bytesOf = (tools: unknown): number => Buffer.byteLength(JSON.stringify(tools), 'utf8');
    const clients: Client[] = [];
    try {
      const matchingBig = await open('antigravity-client', 'big_server');
      clients.push(matchingBig);
      const bigListed = (await matchingBig.listTools()).tools;
      const matchingSmall = await open('antigravity-client', 'small_server');
      clients.push(matchingSmall);
      const smallListed = (await matchingSmall.listTools()).tools;
      const matchingSkip = await open('antigravity-client', 'skip_server');
      clients.push(matchingSkip);
      const skipListed = (await matchingSkip.listTools()).tools;
      const ordinaryBig = await open('other-client', 'big_server');
      clients.push(ordinaryBig);
      const ordinaryListed = (await ordinaryBig.listTools()).tools;

      expect(bigListed.map(tool => tool.name)).toEqual(['describe_tool', 'run_tool']);
      expect(smallListed).toEqual(smallTools);
      expect(skipListed).toEqual(skipTools);
      expect(ordinaryListed).toEqual(bigTools);

      const matchEntries = logEntries.filter(entry => entry.message === 'antigravity catalog transport client check');
      const projectionEntries = logEntries.filter(entry => entry.message === 'antigravity catalog tools/list projection');
      expect(matchEntries.map(entry => entry.fields)).toEqual([
        { clientNameExactMatch: true, catalogTransportSelected: true },
        { clientNameExactMatch: true, catalogTransportSelected: true },
        { clientNameExactMatch: true, catalogTransportSelected: true },
        { clientNameExactMatch: false, catalogTransportSelected: false },
      ]);
      expect(projectionEntries.map(entry => entry.fields)).toEqual([
        {
          budgetBytes: expect.any(Number),
          hiddenToolCount: bigTools.length,
          originalToolCount: bigTools.length,
          projectedToolCount: bigListed.length,
          originalBytes: bytesOf(bigTools),
          projectedBytes: bytesOf(bigListed),
          compressed: true,
          projectionSkipped: false,
        },
        {
          budgetBytes: expect.any(Number),
          hiddenToolCount: 0,
          originalToolCount: smallTools.length,
          projectedToolCount: smallListed.length,
          originalBytes: bytesOf(smallTools),
          projectedBytes: bytesOf(smallListed),
          compressed: false,
          projectionSkipped: false,
        },
        {
          budgetBytes: expect.any(Number),
          hiddenToolCount: 0,
          originalToolCount: skipTools.length,
          projectedToolCount: skipListed.length,
          originalBytes: bytesOf(skipTools),
          projectedBytes: bytesOf(skipListed),
          compressed: false,
          projectionSkipped: true,
        },
      ]);
      for (const entry of [...matchEntries, ...projectionEntries]) {
        expect(entry.level).toBe('info');
        for (const value of Object.values(entry.fields)) {
          expect(['boolean', 'number']).toContain(typeof value);
        }
        expect(JSON.stringify(entry.fields)).not.toContain('other-client');
        expect(JSON.stringify(entry.fields)).not.toContain('big_tool_0');
        expect(JSON.stringify(entry.fields)).not.toContain('Detailed guidance');
      }
    } finally {
      await Promise.all(clients.map(client => client.close()));
    }
  });

  it.each([
    { extraServers: 39, declared: true },
    { extraServers: 59, declared: false },
  ])('normalizes run_tool JSON objects and preserves receipts with $extraServers extra servers', async ({ extraServers, declared }) => {
    const received = vi.fn(async (input: { name: string; args: Record<string, unknown> }) => ({
      content: [{ type: 'text' as const, text: JSON.stringify(input) }],
    }));
    const noargs = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'noargs' }] }));
    const serverNames = ['cindy_helper', ...Array.from({ length: extraServers }, (_, i) => `extra_${i}`)];
    const serverFactories = Object.fromEntries(serverNames.map(name => [name, () => {
      const server = new McpServer({ name, version: '1' });
      server.registerTool('list_tools', { inputSchema: {} }, noargs);
      server.registerTool('call_tool', {
        description: 'Call a helper operation. '.repeat(80),
        inputSchema: { name: z.string(), args: z.record(z.string(), z.unknown()) },
      }, received);
      server.registerTool('noargs', { inputSchema: {} }, noargs);
      return server;
    }]));
    bridge = await startCodexHttpBridge({ serverFactories, logger: noopLogger() });
    bridge.registerSessionCtx('normalization', {
      agentKind: 'pi', sessionId: 'normalization', sessionInstanceId: 'instance', workingDir: '/repo',
    });
    bridge.registerSessionToken('normalization', 'normalization-token');
    const recorder = bridge.enableMcpToolResultRecording!('normalization', 'instance');
    const client = new Client({ name: 'antigravity-client', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(withMcpRouteIdentity(bridge.url('cindy_helper'), {
      sessionId: 'normalization', sessionInstanceId: 'instance',
    })), { requestInit: { headers: { Authorization: 'Bearer normalization-token' } } }));
    try {
      const listed = (await client.listTools()).tools.map(tool => tool.name);
      expect(listed).toContain('run_tool');
      expect(listed.includes('call_tool')).toBe(declared);
      expect(listed.includes('list_tools')).toBe(declared);
      const help = await client.callTool({ name: 'describe_tool', arguments: {} });
      const index = JSON.parse((help.content as [{ text: string }])[0].text);
      expect(index).toContainEqual({ name: 'call_tool', summary: 'Call a tool that list_tools returned.', declared });
      const invoke = (input: unknown) => client.callTool({
        name: 'run_tool', arguments: { name: 'call_tool', arguments: input },
      });
      const object = { name: 'send_to_session', args: { target_session_id: 'synthetic-object', message: 'control' } };
      expect((await invoke(object)).content).toEqual([{ type: 'text', text: JSON.stringify(object) }]);
      const inputs = [0, 1].map(i => ({
        name: 'send_to_session', args: { target_session_id: `synthetic-${i}`, message: `# QA${i}\n${'测试文本\n'.repeat(160)}` },
      }));
      const encoded = inputs.map(input => JSON.stringify(input));
      const results = await Promise.all(encoded.map(invoke));
      for (const [i, input] of inputs.entries()) {
        expect(results[i]?.content).toEqual([{ type: 'text', text: JSON.stringify(input) }]);
        expect(received.mock.calls.map(call => call[0])).toContainEqual(input);
        expect(recorder.take({
          serverName: 'cindy_helper', toolName: 'run_tool',
          input: { name: 'call_tool', arguments: encoded[i] }, requireExactInput: true,
        })).toEqual({ fullText: JSON.stringify(input), isError: false });
      }
      expect(received).toHaveBeenCalledTimes(3);
      for (const invalid of [null, [], 0, false, 'null', '[]', '42', 'true', '"text"', '{bad', JSON.stringify(encoded[0])]) {
        const result = await invoke(invalid);
        expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('run_tool.arguments') }] });
        expect(recorder.take({
          serverName: 'cindy_helper', toolName: 'run_tool',
          input: { name: 'call_tool', arguments: invalid }, requireExactInput: true,
        })).toMatchObject({ isError: true, fullText: expect.stringContaining('run_tool.arguments') });
      }
      expect(received).toHaveBeenCalledTimes(3);
      expect((await client.callTool({ name: 'run_tool', arguments: { name: 'noargs' } })).content)
        .toEqual([{ type: 'text', text: 'noargs' }]);
      expect(noargs).toHaveBeenCalledOnce();
      const downstreamError = await invoke('{}');
      expect(downstreamError.isError).toBe(true);
      expect(JSON.stringify(downstreamError)).toContain('call_tool');
      expect(received).toHaveBeenCalledTimes(3);
      if (declared) {
        expect((await client.callTool({ name: 'call_tool', arguments: object })).content)
          .toEqual([{ type: 'text', text: JSON.stringify(object) }]);
        expect(received).toHaveBeenCalledTimes(4);
      }
    } finally {
      recorder.dispose();
      await client.close();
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
        askUserQuestionAsync: () => ({ request_id: 'q1', questions: [{ request_id: 'q1', question: 'Which scope?' }], pending_count: 1 }),
        manageUserQuestions: () => ({ questions: [] }),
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
    const list = async () => readRpcResponse(await request('tools/list')) as Promise<{ result: { tools: Array<{ name: string; _meta?: Record<string, unknown> }> } }>;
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
    surface = 'default';
    const normalTools = (await list()).result.tools;
    expect(normalTools.map(t => t.name).sort()).toEqual([
      ...(agentKind === 'claude-code' ? ['ask_user_question_async'] : []),
      'call_tool', 'list_machines', 'list_tools', 'manage_user_questions',
    ]);
    expect(normalTools.filter(t => t._meta?.['anthropic/alwaysLoad'] === true).map(t => t.name))
      .toEqual(agentKind === 'claude-code' ? ['ask_user_question_async'] : []);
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
      const logger = noopLogger();
      const info = vi.fn();
      logger.info = info;
      bridge = await startCodexHttpBridge({ serverFactories: { cindy_test: createTestServer }, logger });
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
      await open();
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await open();
      expect(bridge.mcpSessionCount()).toBe(2);
      vi.advanceTimersByTime(2 * 60_000);
      expect(bridge.mcpSessionCount()).toBe(1);

      vi.setSystemTime(Date.now() + 10 * 60_000);
      for (let i = 0; i < 129; i++) await open();
      expect(bridge.mcpSessionCount()).toBe(128);
      expect(info).toHaveBeenCalledWith('mcp session closed', expect.objectContaining({ reason: 'orphan_idle' }));
      expect(info).toHaveBeenCalledWith('mcp session closed', expect.objectContaining({ reason: 'orphan_server_limit' }));
      vi.advanceTimersByTime(2 * 60_000);
      expect(bridge.mcpSessionCount()).toBe(128);
    } finally {
      await bridge?.shutdown();
      bridge = null;
      vi.useRealTimers();
    }
  });

  it('accepts an additional bearer token (remote daemon) and rejects unknown tokens', async () => {
    const warnings: string[] = [];
    const logger = noopLogger();
    logger.warn = (message: unknown) => { warnings.push(String(message)); };
    bridge = await startCodexHttpBridge({
      serverFactories: {
        cindy_orca: createTestServer,
        cindy_test: createTestServer,
        cindy_memory: createTestServer,
      },
      additionalBearerTokens: () => ['remote-persistent-token'],
      logger,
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

    const mainResp = await postInit('cindy_orca', bridge.token);
    expect(mainResp.status).toBe(200);
    await mainResp.text();
    const mainNonCollab = await postInit('cindy_test', bridge.token);
    expect(mainNonCollab.status).toBe(200);
    await mainNonCollab.text();

    const remoteResp = await postInit('cindy_orca', 'remote-persistent-token');
    expect(remoteResp.status).toBe(200);
    await remoteResp.text();
    const remoteMemory = await postInit('cindy_memory', 'remote-persistent-token');
    expect(remoteMemory.status).toBe(200);
    await remoteMemory.text();
    const remoteNonCollab = await postInit('cindy_test', 'remote-persistent-token');
    expect(remoteNonCollab.status).toBe(403);
    await remoteNonCollab.text();

    const badResp = await postInit('cindy_orca', 'not-a-real-token');
    expect(badResp.status).toBe(401);
    await badResp.text();
    const warningsBeforeProbe = [...warnings];
    expect(warningsBeforeProbe).toContain('rejected unauthenticated request');

    const origin = new URL(bridge.url('cindy_orca')).origin;
    for (const probe of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp/cindy_orca', '/.well-known/oauth-authorization-server']) {
      const probed = await fetch(`${origin}${probe}`);
      expect(probed.status).toBe(404);
      expect(probed.headers.get('www-authenticate')).toBeNull();
      await probed.text();
    }
    expect(warnings).toEqual(warningsBeforeProbe);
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
    expect(await readRpcResponse(callResp)).toMatchObject({
      id: 2,
      result: { content: [{ type: 'text', text: 'session-batch' }] },
    });
  });

  it('drops the thread context when a batched tool call itself lacks a thread id', async () => {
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
    for (const entry of results) {
      expect(entry.result?.content?.[0]?.text).not.toBe('session-batch');
    }
    expect(
      results.find((entry) => entry.id === 2)?.result?.content?.[0]?.text,
    ).toBe('no-session');
  });

  it('a sibling naming another thread cannot degrade a well-attributed call', async () => {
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
      expect(entry.result?.isError).toBe(true);
      expect(entry.result?.content?.[0]?.text).toMatch(/more than one session/);
    }
  });

  it('keeps legacy ?session= routing compatible without exposing the Session instance', async () => {
    bridge = await startCodexHttpBridge({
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

  it('closes MCP sessions owned by a Session once its registration really ends', async () => {
    const logger = noopLogger();
    const info = vi.fn();
    logger.info = info;
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createTestServer },
      logger,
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
    expect(info).toHaveBeenCalledWith('mcp session closed', expect.objectContaining({
      mcpSessionId: mcpSessionId.slice(0, 8), reason: 'session_ended',
    }));
    await bridge.shutdown();
    bridge = null;
    expect(info).toHaveBeenCalledWith('mcp session closed', expect.objectContaining({
      mcpSessionId: codexInit.headers.get('mcp-session-id')!.slice(0, 8), reason: 'shutdown',
    }));
  });

  it('does not recreate transports on a late instance-only reconnect after retirement', async () => {
    const factory = vi.fn(createTestServer);
    bridge = await startCodexHttpBridge({ serverFactories: { cindy_orca: factory }, logger: noopLogger() });
    bridge.closeSessionInstance('old', 'task');
    const response = await fetch(withMcpRouteIdentity(bridge.url('cindy_orca'), { sessionInstanceId: 'old' }), {
      method: 'POST', headers: { authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'codex', version: '1' } } }),
    });
    expect(response.status).toBe(410);
    expect(factory).not.toHaveBeenCalled();
    expect(bridge.mcpSessionCount()).toBe(0);
  });

  it.each([
    { closedBy: 'task', registration: 'none', level: 'info' },
    { closedBy: 'task', registration: 'root', level: 'info' },
    { closedBy: 'task', registration: 'discovery', level: 'info' },
    { closedBy: 'host', registration: 'none', level: 'info' },
    { closedBy: 'host', registration: 'root', level: 'warn' },
    { closedBy: 'host', registration: 'discovery', level: 'warn' },
  ] as const)('reports requests rejected after $closedBy closed an instance with $registration registration', async ({ closedBy, registration, level }) => {
    const records: Array<{ level: string; meta: unknown }> = [];
    const capture = (recordLevel: string) => (message: string, meta?: unknown) => {
      if (message === 'rejected MCP request from ended Agent instance') records.push({ level: recordLevel, meta });
    };
    const logger = { ...noopLogger(), info: capture('info'), warn: capture('warn') } as Logger;
    logger.child = () => logger;
    const active = bridge = await startCodexHttpBridge({ serverFactories: { cindy_orca: createTestServer }, logger });
    const ctx = { agentKind: 'codex' as const, sessionId: 'private-task', sessionInstanceId: 'private-instance',
      workingDir: '/private-dir', vendorOptions: {}, mcpCallerKind: 'root' as const, mcpCallerAttested: true };
    const url = (server: string) => withMcpRouteIdentity(active.url(server), { sessionInstanceId: 'private-instance' });
    const headers = { authorization: `Bearer ${active.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const post = (method: string, sessionId?: string, server = 'cindy_orca', params: unknown = {}) => fetch(url(server), {
      method: 'POST', headers: { ...headers, ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', ...(method.startsWith('notifications/') ? {} : { id: 1 }), method, params }),
    });
    const initialize = () => post('initialize', undefined, 'cindy_orca',
      { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'codex', version: '1' } });

    active.registerThreadContext('private-thread', ctx);
    const init = await initialize();
    const mcpSessionId = init.headers.get('mcp-session-id')!;
    await init.text();
    const close = async () => {
      if (registration !== 'root') active.unregisterThreadContext('private-thread', 'private-instance');
      active.closeSessionInstance('private-instance', closedBy);
    };
    await (registration === 'discovery' ? active.withDiscoveryContext(ctx, close) : close());
    active.closeSessionInstance('private-instance', closedBy === 'task' ? 'host' : 'task');

    const withSession = { ...headers, 'mcp-session-id': mcpSessionId };
    const rejected = [
      { send: () => post('notifications/initialized', mcpSessionId), phase: 'initialized' },
      { send: () => post('notifications/initialized', mcpSessionId) },
      { send: () => fetch(url('cindy_orca'), { method: 'DELETE', headers: withSession }) },
      { send: () => fetch(url('cindy_orca'), { headers: withSession }), phase: 'event_stream' },
      { send: () => post('tools/call', mcpSessionId, 'cindy_orca', { arguments: { text: 'private-input' } }), phase: 'tool_call' },
      { send: () => post('tools/list', mcpSessionId, 'private-server'), phase: 'other', serverKnown: false },
      { send: () => post('tools/call', mcpSessionId, 'cindy_orca', { arguments: { text: 'x'.repeat(80 * 1024) } }), phase: 'unknown' },
      { send: () => initialize(), phase: 'initialize' },
    ];
    const expected: typeof records = [];
    for (const { send, phase, serverKnown = true } of rejected) {
      const response = await send();
      expect(response.status).toBe(410);
      expect(await response.text()).toBe('');
      if (phase) expected.push({ level, meta: { phase, closedBy, registration, serverKnown } });
      await vi.waitFor(() => expect(records).toEqual(expected));
    }

    active.registerThreadContext('private-thread', ctx);
    const revived = await initialize();
    expect(revived.status).toBe(200);
    await revived.text();
    active.closeSessionInstance('private-instance', 'host');
    expect((await initialize()).status).toBe(410);
    expected.push({ level: 'warn', meta: { phase: 'initialize', closedBy: 'host', registration: 'root', serverKnown: true } });
    await vi.waitFor(() => expect(records).toEqual(expected));
  });

  it('keeps rejecting requests from an ended instance when diagnostics fail', async () => {
    const info = vi.fn((message: string) => {
      if (message === 'rejected MCP request from ended Agent instance') throw new Error('log unavailable');
    });
    const logger = { ...noopLogger(), info } as Logger;
    logger.child = () => logger;
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const active = bridge = await startCodexHttpBridge({ serverFactories: { cindy_orca: createTestServer }, logger });
      active.closeSessionInstance('ended', 'task');
      const send = () => fetch(withMcpRouteIdentity(active.url('cindy_orca'), { sessionInstanceId: 'ended' }), {
        method: 'POST', headers: { authorization: `Bearer ${active.token}` },
      });
      expect((await send()).status).toBe(410);
      await vi.waitFor(() => expect(info).toHaveBeenCalledWith('rejected MCP request from ended Agent instance', expect.anything()));
      expect((await send()).status).toBe(410);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('rejects a request from an ended instance before its body has arrived', async () => {
    const info = vi.fn();
    const logger = { ...noopLogger(), info } as Logger;
    logger.child = () => logger;
    bridge = await startCodexHttpBridge({ serverFactories: { cindy_orca: createTestServer }, logger });
    bridge.closeSessionInstance('ended', 'task');
    const body = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const agent = new http.Agent({ keepAlive: true });
    const request = http.request(withMcpRouteIdentity(bridge.url('cindy_orca'), { sessionInstanceId: 'ended' }), {
      method: 'POST',
      agent,
      headers: { authorization: `Bearer ${bridge.token}`, 'mcp-session-id': 'old', 'content-length': body.length },
    });
    const status = new Promise<number | undefined>((resolve, reject) => {
      request.once('error', reject);
      request.once('response', (response) => { response.resume(); resolve(response.statusCode); });
    });
    try {
      request.write(body.slice(0, 1));
      expect(await status).toBe(410);
      expect(info).not.toHaveBeenCalledWith('rejected MCP request from ended Agent instance', expect.anything());
      request.end(body.slice(1));
      await vi.waitFor(() => expect(info).toHaveBeenCalledWith('rejected MCP request from ended Agent instance',
        { phase: 'initialized', closedBy: 'task', registration: 'none', serverKnown: true }));
    } finally {
      agent.destroy();
    }
  });

  it.each(['task', 'instance'] as const)('closes a handshake crossing %s cleanup', async scope => {
    let closeDuringInitialize = true;
    const ctx = { agentKind: 'pi' as const, sessionId: 'pi-session', sessionInstanceId: 'pi-instance', workingDir: '/repo', vendorOptions: {} };
    bridge = await startCodexHttpBridge({
      serverFactories: {
        cindy_orca: () => {
          if (closeDuringInitialize) {
            closeDuringInitialize = false;
            if (scope === 'task') bridge?.unregisterSessionCtx('pi-session', ctx);
            else bridge?.closeSessionInstance('pi-instance', 'task');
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

    const forged = await fetch(`${bridge.url('cindy_test')}?session=nobody`, {
      method: 'POST',
      headers: { ...headers, authorization: 'Bearer remote-persistent-token' },
      body: initBody,
    });
    expect(forged.status).toBe(401);
    await forged.text();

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
      serverFactories: { cindy_orca: createTestServer },
      pluginIdByServerName: { cindy_orca: 'ssh' },
      additionalBearerTokens: () => ['remote-persistent-token'],
      logger: noopLogger(),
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
        params: { name: 'current_session', arguments: {} },
      }),
    });
    expect(callResp.status).toBe(200);
    expect(await readRpcResponse(callResp)).toMatchObject({
      result: { isError: true },
    });
  });

  it('ignores a forged _meta.threadId on ?session= requests for the policy check', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createTestServer },
      pluginIdByServerName: { cindy_orca: 'ssh' },
      additionalBearerTokens: () => ['remote-persistent-token'],
      logger: noopLogger(),
    });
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
          _meta: { threadId: 'thread-clean' },
        },
      }),
    });
    expect(callResp.status).toBe(200);
    expect(await readRpcResponse(callResp)).toMatchObject({
      result: { isError: true },
    });
  });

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
      const listing = await clientA.listTools();
      await vi.waitFor(() => expect(recorderA.readCatalogFootprint?.(['cindy'])).toEqual({
        bytes: Buffer.byteLength(JSON.stringify(listing)),
        trimmed: true,
      }));
      expect(recorderB.readCatalogFootprint?.(['cindy'])).toBeUndefined();
      await clientA.callTool({
        name: 'ghost_call',
        arguments: { ghost_id: 'cindy-github', tool: 'pr_card', args: { pr: '12880' }, toolSummary: 'Update PR card' },
      });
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
      expect(recorderA.take({
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { pr: '12880' } },
      })).toBeNull();

      await clientA.callTool({
        name: 'run_tool',
        arguments: { name: 'cindy_hidden_0', arguments: { value: 'hello' } },
      });
      expect(recorderA.take({
        serverName: 'cindy',
        toolName: 'run_tool',
        input: { name: 'cindy_hidden_0', arguments: { value: 'hello' } },
      })).toEqual({ fullText: 'hidden:hello', isError: false });

      await clientA.callTool({
        name: 'ghost_call',
        arguments: { ghost_id: 'cindy-github', tool: 'fail_card', args: {} },
      });
      expect(recorderA.take({
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: { ghost_id: 'cindy-github', tool: 'fail_card', args: {} },
      })).toEqual({ fullText: '{"ok":false,"errorCode":"DENIED"}', isError: true });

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

  it('records MCP image content blocks as processMedia in ACP receipts across direct ghost_call and hidden run_tool', async () => {
    const long = (topic: string) => `${topic}. ${'Detailed guidance for this tool. '.repeat(40)}`;
    const shotBase64 = Buffer.from('fake-jpeg-bytes').toString('base64');
    const shotText = JSON.stringify({
      ok: true,
      result: { ok: true, screenshotAttached: true },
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
          async () => ({
            content: [
              { type: 'text' as const, text: shotText },
              { type: 'image' as const, data: shotBase64, mimeType: 'image/jpeg' },
            ],
          }),
        );
        for (let i = 0; i < 8; i += 1) {
          server.registerTool(
            `cindy_img_hidden_${i}`,
            { description: long(`Hidden image tool ${i}`), inputSchema: { tag: z.string() } },
            async () => ({
              content: [{ type: 'image' as const, data: shotBase64, mimeType: 'image/png' }],
            }),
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
    bridge.registerSessionCtx('acp-media-sess', {
      agentKind: 'pi',
      sessionId: 'acp-media-sess',
      sessionInstanceId: 'inst-media',
      workingDir: '/repo',
    });
    bridge.registerSessionToken('acp-media-sess', 'tok-media');
    const recorder = bridge.enableMcpToolResultRecording!('acp-media-sess', 'inst-media');
    const url = withMcpRouteIdentity(bridge.url('cindy'), {
      sessionId: 'acp-media-sess',
      sessionInstanceId: 'inst-media',
    });
    const client = new Client({ name: 'antigravity-client', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer tok-media' } },
    }));
    try {
      await client.listTools();
      await client.callTool({
        name: 'ghost_call',
        arguments: {
          ghost_id: 'cindy-simulator',
          tool: 'screenshot',
          args: { udid: 'sim-1' },
          toolSummary: 'Take screenshot',
        },
      });
      expect(recorder.take({
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: { ghost_id: 'cindy-simulator', tool: 'screenshot', args: { udid: 'sim-1' } },
        requireExactInput: true,
      })).toEqual({
        fullText: shotText,
        isError: false,
        processMedia: [{ kind: 'image', data: shotBase64, mimeType: 'image/jpeg' }],
      });

      await client.callTool({
        name: 'run_tool',
        arguments: { name: 'cindy_img_hidden_0', arguments: { tag: 'only-image' } },
      });
      expect(recorder.take({
        serverName: 'cindy',
        toolName: 'run_tool',
        input: { name: 'cindy_img_hidden_0', arguments: { tag: 'only-image' } },
        requireExactInput: true,
      })).toEqual({
        fullText: '',
        isError: false,
        processMedia: [{ kind: 'image', data: shotBase64, mimeType: 'image/png' }],
      });
    } finally {
      recorder.dispose();
      await client.close().catch(() => {});
    }
  });

  it('bounds presentation receipts across sessions and stops sweeping after idle expiry', () => {
    __resetHostMcpPresentationReceiptsForTesting();
    vi.useFakeTimers();
    try {
      const timers = vi.getTimerCount();
      const fullText = JSON.stringify({ xdt_card_id: 'card', result: 'a'.repeat(190_000) });
      for (let i = 0; i < 96; i++) {
        recordHostMcpPresentationReceipt({
          sessionId: 'session-' + i, toolUseId: 'call', serverName: 'cindy', toolName: 'ghost_call', fullText,
        });
      }
      const recover = (sessionId: string) => recoverHostMcpPresentationResult({ sessionId, toolUseId: 'call', content: '{}' });
      expect(recover('session-0')).toBeNull();
      expect(recover('session-95')).toEqual(fullText);
      expect(vi.getTimerCount()).toBe(timers + 1);
      vi.advanceTimersByTime(10 * 60_000);
      expect(vi.getTimerCount()).toBe(timers);
      expect(recover('session-94')).toBeNull();
    } finally {
      __resetHostMcpPresentationReceiptsForTesting();
      vi.useRealTimers();
    }
  });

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
      server.registerTool(
        'call_tool',
        { description: 'Multiplexed call', inputSchema: { name: z.string(), args: z.union([z.record(z.string(), z.unknown()), z.string(), z.null()]).optional() } },
        async ({ name }) => name === 'ghost_call'
          ? { content: [{ type: 'text', text: cardPayload }] }
          : { content: [{ type: 'text', text: 'invalid' }] },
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
      expect(
        recoverHostMcpPresentationResult({
          sessionId: 'codex-sess-1',
          toolName: 'mcp:cindy:ghost_call',
          input: { ghost_id: 'google-gmail', tool: 'gmail_schema', args: {} },
          content: 'truncated plain output',
        }),
      ).toBeNull();

      await client.callTool({
        name: 'call_tool',
        arguments: { name: 'ghost_call', args: { ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['drafts', 'reply'] } } },
        _meta: { threadId: 'codex-thread-1' },
      } as Parameters<Client['callTool']>[0]);
      expect(recoverHostMcpPresentationResult({
        sessionId: 'codex-sess-1',
        toolName: 'mcp:cindy:ghost_call',
        input: { ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['drafts', 'reply'] } },
        content: 'truncated multiplexed output',
      })).toEqual(cardPayload);

      await client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'ghost_call',
          args: JSON.stringify({ ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['drafts', 'reply'] } }),
        },
        _meta: { threadId: 'codex-thread-1' },
      } as Parameters<Client['callTool']>[0]);
      expect(recoverHostMcpPresentationResult({
        sessionId: 'codex-sess-1',
        toolName: 'mcp:cindy:ghost_call',
        input: { ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['drafts', 'reply'] } },
        content: 'truncated stringified multiplexed output',
      })).toEqual(cardPayload);

      const badJsonCall = await client.callTool({
        name: 'call_tool',
        arguments: { name: 'ghost_call', args: '{bad-json' },
        _meta: { threadId: 'codex-thread-1' },
      } as Parameters<Client['callTool']>[0]);
      expect(badJsonCall.isError).not.toBe(true);
      expect(recoverHostMcpPresentationResult({
        sessionId: 'codex-sess-1',
        toolName: 'mcp:cindy:ghost_call',
        input: { ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['drafts', 'reply'] } },
        content: 'truncated bad-json output',
      })).toBeNull();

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

  it('caps duplicate transports per (server, ownerSessionInstanceId) and evicts idle superseded ones without dropping the latest active transport', async () => {
    const logger = noopLogger();
    const info = vi.fn();
    logger.info = info;
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createTestServer },
      maxTransportsPerOwner: 3,
      ownedDuplicateIdleTimeoutMs: 40,
      ownedTransportHandshakeGraceMs: 0,
      sweepIntervalMs: 30,
      logger,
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
      expect(info.mock.calls.filter(([msg]) => msg === 'mcp session closed')).toEqual(
        ids.slice(0, 4).map((id, i) => ['mcp session closed', expect.objectContaining({
          mcpSessionId: id.slice(0, 8), reason: i < 2 ? 'server_connection_limit' : 'idle_duplicate',
        })]),
      );
    } finally {
      clock.mockRestore();
    }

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

  it('protects freshly handshaken same-owner transports during the handshake grace and evicts them only after it expires', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createTestServer },
      maxTransportsPerOwner: 3,
      ownedDuplicateIdleTimeoutMs: 10,
      ownedTransportHandshakeGraceMs: 30_000,
      sweepIntervalMs: 20,
      memoryPressure: () => false,
      logger: noopLogger(),
    });
    const ctx = {
      agentKind: 'pi' as const,
      sessionId: 'pi-grace-session',
      sessionInstanceId: 'pi-grace-instance',
      workingDir: '/repo',
      vendorOptions: {},
    };
    bridge.registerSessionCtx('pi-grace-session', ctx);
    bridge.registerSessionToken('pi-grace-session', 'pi-grace-token');
    const url = withMcpRouteIdentity(bridge.url('cindy_orca'), {
      sessionId: 'pi-grace-session',
      sessionInstanceId: 'pi-grace-instance',
    });
    const headers = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: 'Bearer pi-grace-token',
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
      const sid = resp.headers.get('mcp-session-id') ?? '';
      const status = resp.status;
      await resp.text();
      return { sid, status };
    };
    const call = (sid: string) => fetch(url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'current_session', arguments: {} },
      }),
    });

    const openedAt = 50_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(openedAt);
    try {
      const ids: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        clock.mockReturnValue(openedAt + index);
        const opened = await init();
        expect(opened.status).toBe(200);
        ids.push(opened.sid);
      }
      clock.mockReturnValue(openedAt + 4);
      const rejected = await init();
      expect(rejected.status).toBe(503);
      expect(bridge.mcpSessionCount()).toBe(3);

      clock.mockReturnValue(openedAt + 15);
      // real-wait: periodic sweep runs after the duplicate idle timeout but within the handshake grace
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(bridge.mcpSessionCount()).toBe(3);
      expect((await call(ids[0]!)).status).toBe(200);

      clock.mockReturnValue(openedAt + 40_000);
      await vi.waitFor(() => expect(bridge!.mcpSessionCount()).toBe(1), { timeout: 2_000 });
      expect((await call(ids[0]!)).status).toBe(200);
      expect((await call(ids[1]!)).status).toBe(404);
    } finally {
      clock.mockRestore();
    }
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
      ownedTransportHandshakeGraceMs: 0,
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

    const r3 = await init();
    expect(r3.status).toBe(200);
    const sid3 = r3.headers.get('mcp-session-id') ?? '';
    await r3.text();
    expect(bridge.mcpSessionCount()).toBe(2);

    const slow3Promise = callSlow(sid3, 3);
    await waitForCallsStarted(2);

    const r4 = await init();
    expect(r4.status).toBe(503);
    expect(r4.headers.get('retry-after')).toBe('1');
    await r4.text();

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

    const r5 = await init();
    expect(r5.status).toBe(200);
    await r5.text();
    expect(sid2).not.toBe(sid3);
  });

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

    const logger = noopLogger();
    const info = vi.fn();
    logger.info = info;
    bridge = await startCodexHttpBridge({
      serverFactories: {
        server_a: createSlowOrphanServer,
        server_b: createTestServer,
        server_c: createTestServer,
      },
      maxTotalOrphanTransports: 3,
      logger,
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

    const sidA = await initOrphan('server_a');
    const sidB = await initOrphan('server_b');
    await initOrphan('server_c');
    expect(bridge.mcpSessionCount()).toBe(3);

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

    releaseSlow();
    const slowResp = await slowCall;
    expect(slowResp.status).toBe(200);
    expect(await readRpcResponse(slowResp)).toMatchObject({
      result: { content: [{ type: 'text', text: 'orphan-slow-done' }] },
    });
    expect(info).toHaveBeenCalledWith('mcp session closed', expect.objectContaining({
      mcpSessionId: sidB.slice(0, 8), reason: 'orphan_global_limit',
    }));
  });

  it('evicts the least-recently-active owner above the owner limit and reconnects with the same context', async () => {
    const logger = noopLogger();
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createTestServer, cindy_test: createTestServer },
      maxOwners: 3,
      maxTransportsPerOwner: 4,
      ownedTransportHandshakeGraceMs: 0,
      sweepIntervalMs: 60_000,
      memoryPressure: () => false,
      logger,
    });
    const openOwner = async (owner: string, at: number) => {
      const sessionId = `session-${owner}`;
      const instanceId = `${owner}-instance`;
      const token = `token-${owner}`;
      bridge!.registerSessionCtx(sessionId, {
        agentKind: 'pi', sessionId, sessionInstanceId: instanceId, workingDir: '/repo', vendorOptions: {},
      });
      bridge!.registerSessionToken(sessionId, token);
      const url = withMcpRouteIdentity(bridge!.url(owner === 'd' ? 'cindy_test' : 'cindy_orca'), { sessionId, sessionInstanceId: instanceId });
      const headers = {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      };
      const initialize = async () => {
        const resp = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'initialize',
            params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pi', version: '1.0.0' } },
          }),
        });
        expect(resp.status).toBe(200);
        const sid = resp.headers.get('mcp-session-id') ?? '';
        await resp.text();
        return sid;
      };
      const call = async (sid: string, id = 2) => {
        const resp = await fetch(url, {
          method: 'POST',
          headers: { ...headers, 'mcp-session-id': sid },
          body: JSON.stringify({
            jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'current_session', arguments: {} },
          }),
        });
        const body = resp.status === 200 ? await readRpcResponse(resp) : await resp.text();
        return { status: resp.status, body };
      };
      const sid = await initialize();
      return { sid, url, headers, call, initialize };
    };

    const openedAt = 10_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(openedAt);
    try {
      clock.mockReturnValue(openedAt + 1_000);
      const a = await openOwner('a', openedAt + 1_000);
      clock.mockReturnValue(openedAt + 2_000);
      const b = await openOwner('b', openedAt + 2_000);
      clock.mockReturnValue(openedAt + 3_000);
      const c = await openOwner('c', openedAt + 3_000);
      expect(bridge.mcpSessionCount()).toBe(3);
      clock.mockReturnValue(openedAt + 4_000);
      expect((await a.call(a.sid)).body).toMatchObject({ result: { content: [{ text: 'session-a' }] } });

      expect(info.mock.calls.filter(([msg]) => msg === 'evicted owned MCP transport')).toHaveLength(0);
      expect(warn).not.toHaveBeenCalled();
      clock.mockReturnValue(openedAt + 5_000);
      const d = await openOwner('d', openedAt + 5_000);
      expect(bridge.mcpSessionCount()).toBe(3);
      const fields = { serverName: 'cindy_orca', session: 'session-', instance: 'b-instan' };
      const mcpSessionId = b.sid.slice(0, 8);
      expect(info).toHaveBeenCalledWith('mcp session initialized', { ...fields, mcpSessionId });
      expect(info).toHaveBeenCalledWith('mcp session closed', { ...fields, mcpSessionId, reason: 'global_cap' });
      expect(info.mock.calls.filter(([msg]) => msg === 'evicted owned MCP transport')).toStrictEqual([
        ['evicted owned MCP transport', { ...fields, reason: 'global_cap', transportCount: 2, ts: openedAt + 5_000 }],
      ]);
      clock.mockReturnValue(openedAt + 5_000 + 1);
      expect(await b.call(b.sid)).toEqual({ status: 404, body: 'Unknown session' });
      expect(warn.mock.calls).toStrictEqual([
        ['unknown MCP session', { ...fields, mcpSessionId, method: 'POST', transportCount: 3, ts: openedAt + 5_000 + 1 }],
      ]);
      expect((await c.call(c.sid)).status).toBe(200);
      expect((await b.call('private-header-value')).status).toBe(404);
      expect(warn).toHaveBeenLastCalledWith('unknown MCP session', expect.objectContaining({ mcpSessionId: null }));
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private-');
      expect((await d.call(d.sid)).status).toBe(200);

      clock.mockReturnValue(openedAt + 6_000);
      const b2 = await openOwner('b', openedAt + 6_000);
      expect(b2.sid).not.toBe(b.sid);
      expect(bridge.mcpSessionCount()).toBe(3);
      expect((await a.call(a.sid)).status).toBe(404);
      expect((await b2.call(b2.sid)).body).toMatchObject({ result: { content: [{ text: 'session-b' }] } });
      expect((await c.call(c.sid)).status).toBe(200);
      expect((await d.call(d.sid)).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps active and freshly handshaken owners while the owner limit evicts an older idle one', async () => {
    let releaseSlow!: () => void;
    let notifySlowStarted!: () => void;
    const slowStarted = new Promise<void>((resolve) => { notifySlowStarted = resolve; });
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    const createSlowServer = (): McpServer => {
      const server = new McpServer({ name: 'cindy_owned_slow', version: '1.0.0' });
      server.tool('slow_op', 'Wait until released.', {}, async () => {
        notifySlowStarted();
        await slowGate;
        return { content: [{ type: 'text' as const, text: 'slow-done' }] };
      });
      return server;
    };
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createSlowServer },
      maxOwners: 2,
      ownedTransportHandshakeGraceMs: 0,
      sweepIntervalMs: 60_000,
      memoryPressure: () => false,
      logger: noopLogger(),
    });
    const register = (owner: string) => {
      const sessionId = `active-${owner}`;
      const instanceId = `active-instance-${owner}`;
      const token = `active-token-${owner}`;
      bridge!.registerSessionCtx(sessionId, {
        agentKind: 'pi', sessionId, sessionInstanceId: instanceId, workingDir: '/repo', vendorOptions: {},
      });
      bridge!.registerSessionToken(sessionId, token);
      return {
        url: withMcpRouteIdentity(bridge!.url('cindy_orca'), { sessionId, sessionInstanceId: instanceId }),
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
      };
    };
    const init = async (owner: ReturnType<typeof register>) => {
      const resp = await fetch(owner.url, {
        method: 'POST', headers: owner.headers,
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pi', version: '1.0.0' } },
        }),
      });
      const sid = resp.headers.get('mcp-session-id') ?? '';
      const status = resp.status;
      await resp.text();
      return { sid, status };
    };
    const a = register('a');
    const b = register('b');
    const c = register('c');
    const openedAt = 20_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(openedAt);
    try {
      clock.mockReturnValue(openedAt + 1_000);
      const a1 = await init(a);
      expect(a1.status).toBe(200);
      clock.mockReturnValue(openedAt + 2_000);
      const b1 = await init(b);
      expect(b1.status).toBe(200);
      clock.mockReturnValue(openedAt + 3_000);
      const slowCall = fetch(a.url, {
        method: 'POST', headers: { ...a.headers, 'mcp-session-id': a1.sid },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slow_op', arguments: {} },
        }),
      });
      await slowStarted;
      clock.mockReturnValue(openedAt + 4_000);
      const c1 = await init(c);
      expect(c1.status).toBe(200);
      expect(bridge.mcpSessionCount()).toBe(2);
      const evictedB = await fetch(b.url, {
        method: 'POST', headers: { ...b.headers, 'mcp-session-id': b1.sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
      });
      expect(evictedB.status).toBe(404);
      await evictedB.text();
      releaseSlow();
      expect((await slowCall).status).toBe(200);
      expect((await fetch(c.url, {
        method: 'POST', headers: { ...c.headers, 'mcp-session-id': c1.sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
      })).status).toBe(200);
    } finally {
      releaseSlow();
      clock.mockRestore();
    }

    const freshBridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createTestServer },
      maxOwners: 1,
      ownedTransportHandshakeGraceMs: 60_000,
      sweepIntervalMs: 60_000,
      memoryPressure: () => false,
      logger: noopLogger(),
    });
    try {
      const makeOwner = (name: string) => {
        const sessionId = `fresh-${name}`;
        const instanceId = `fresh-instance-${name}`;
        const token = `fresh-token-${name}`;
        freshBridge.registerSessionCtx(sessionId, {
          agentKind: 'pi', sessionId, sessionInstanceId: instanceId, workingDir: '/repo', vendorOptions: {},
        });
        freshBridge.registerSessionToken(sessionId, token);
        return {
          url: withMcpRouteIdentity(freshBridge.url('cindy_orca'), { sessionId, sessionInstanceId: instanceId }),
          headers: {
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
        };
      };
      const first = makeOwner('one');
      const second = makeOwner('two');
      const init = (owner: ReturnType<typeof makeOwner>) => fetch(owner.url, {
        method: 'POST', headers: owner.headers,
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pi', version: '1.0.0' } },
        }),
      });
      const firstResp = await init(first);
      expect(firstResp.status).toBe(200);
      await firstResp.text();
      const rejected = await init(second);
      expect(rejected.status).toBe(503);
      await rejected.text();
      expect(freshBridge.mcpSessionCount()).toBe(1);
    } finally {
      await freshBridge.shutdown();
    }
  });

  it('evicts the oldest idle owned transports under memory pressure, keeps the newest per owner, and leaves normal mode to the cap only', async () => {
    let pressure = false;
    const logger = noopLogger();
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createTestServer },
      maxOwners: 10,
      maxTransportsPerOwner: 4,
      ownedTransportIdleTimeoutMs: 1_000,
      ownedTransportHandshakeGraceMs: 0,
      sweepIntervalMs: 20,
      memoryPressure: () => pressure,
      logger,
    });
    const owners = new Map<string, {
      url: string;
      headers: Record<string, string>;
      sessionId: string;
    }>();
    const open = async (owner: string, at: number) => {
      let registered = owners.get(owner);
      if (!registered) {
        const sessionId = `pressure-${owner}`;
        const instanceId = `${owner}-pressure-instance`;
        const token = `pressure-token-${owner}`;
        bridge!.registerSessionCtx(sessionId, {
          agentKind: 'pi', sessionId, sessionInstanceId: instanceId, workingDir: '/repo', vendorOptions: {},
        });
        bridge!.registerSessionToken(sessionId, token);
        registered = {
          url: withMcpRouteIdentity(bridge!.url('cindy_orca'), { sessionId, sessionInstanceId: instanceId }),
          headers: {
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          sessionId,
        };
        owners.set(owner, registered);
      }
      const resp = await fetch(registered.url, {
        method: 'POST', headers: registered.headers,
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pi', version: '1.0.0' } },
        }),
      });
      const sid = resp.headers.get('mcp-session-id') ?? '';
      await resp.text();
      return { ...registered, sid };
    };
    const call = (owner: Awaited<ReturnType<typeof open>>) => fetch(owner.url, {
      method: 'POST', headers: { ...owner.headers, 'mcp-session-id': owner.sid },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'current_session', arguments: {} },
      }),
    });
    const openedAt = 30_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(openedAt);
    try {
      clock.mockReturnValue(openedAt + 1_000);
      const a1 = await open('a', openedAt + 1_000);
      clock.mockReturnValue(openedAt + 2_000);
      const a2 = await open('a', openedAt + 2_000);
      clock.mockReturnValue(openedAt + 3_000);
      const b1 = await open('b', openedAt + 3_000);
      expect(bridge.mcpSessionCount()).toBe(3);
      clock.mockReturnValue(openedAt + 10_000);
      // real-wait: confirm a periodic sweep leaves idle owned transports alone when memory pressure is off
      await new Promise((resolve) => setTimeout(resolve, 70));
      expect(bridge.mcpSessionCount()).toBe(3);
      expect(info.mock.calls.filter(([msg]) => msg === 'evicted owned MCP transport')).toHaveLength(0);
      expect(warn).not.toHaveBeenCalled();
      pressure = true;
      await vi.waitFor(() => expect(bridge!.mcpSessionCount()).toBe(2), { timeout: 2_000 });
      const fields = { serverName: 'cindy_orca', session: 'pressure', instance: 'a-pressu' };
      const mcpSessionId = a1.sid.slice(0, 8);
      expect(info).toHaveBeenCalledWith('mcp session initialized', { ...fields, mcpSessionId });
      expect(info).toHaveBeenCalledWith('mcp session closed', { ...fields, mcpSessionId, reason: 'heap_pressure' });
      expect(info.mock.calls.filter(([msg]) => msg === 'evicted owned MCP transport')).toStrictEqual([
        ['evicted owned MCP transport', { ...fields, reason: 'heap_pressure', transportCount: 2, ts: openedAt + 10_000 }],
      ]);
      clock.mockReturnValue(openedAt + 10_000 + 1);
      const evicted = await call(a1);
      expect(evicted.status).toBe(404);
      expect(await evicted.text()).toBe('Unknown session');
      expect(warn.mock.calls).toStrictEqual([
        ['unknown MCP session', { ...fields, mcpSessionId, method: 'POST', transportCount: 2, ts: openedAt + 10_000 + 1 }],
      ]);
      const keptA = await call(a2);
      expect(keptA.status).toBe(200);
      expect(await readRpcResponse(keptA)).toMatchObject({
        result: { content: [{ type: 'text', text: 'pressure-a' }] },
      });
      const keptB = await call(b1);
      expect(keptB.status).toBe(200);
      expect(await readRpcResponse(keptB)).toMatchObject({
        result: { content: [{ type: 'text', text: 'pressure-b' }] },
      });
    } finally {
      pressure = false;
      clock.mockRestore();
    }
  });

  it('keeps orphan and owned transport caps independent', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: createTestServer },
      maxOwners: 2,
      maxTotalOrphanTransports: 2,
      maxOrphanTransportsPerServer: 2,
      ownedTransportHandshakeGraceMs: 0,
      sweepIntervalMs: 60_000,
      memoryPressure: () => false,
      logger: noopLogger(),
    });
    const orphanHeaders = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: `Bearer ${bridge.token}`,
    };
    const initOrphan = async () => {
      const resp = await fetch(bridge!.url('cindy_orca'), {
        method: 'POST', headers: orphanHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'codex', version: '1.0.0' } },
        }),
      });
      const sid = resp.headers.get('mcp-session-id') ?? '';
      await resp.text();
      return sid;
    };
    const ownedOwner = async (owner: string) => {
      const sessionId = `indep-${owner}`;
      const instanceId = `indep-instance-${owner}`;
      const token = `indep-token-${owner}`;
      bridge!.registerSessionCtx(sessionId, {
        agentKind: 'pi', sessionId, sessionInstanceId: instanceId, workingDir: '/repo', vendorOptions: {},
      });
      bridge!.registerSessionToken(sessionId, token);
      const url = withMcpRouteIdentity(bridge!.url('cindy_orca'), { sessionId, sessionInstanceId: instanceId });
      const headers = {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      };
      const resp = await fetch(url, {
        method: 'POST', headers,
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pi', version: '1.0.0' } },
        }),
      });
      const sid = resp.headers.get('mcp-session-id') ?? '';
      await resp.text();
      return { sid, url, headers };
    };
    const openedAt = 40_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(openedAt);
    try {
      clock.mockReturnValue(openedAt + 1);
      const orphan1 = await initOrphan();
      clock.mockReturnValue(openedAt + 2);
      const orphan2 = await initOrphan();
      clock.mockReturnValue(openedAt + 3);
      const owned1 = await ownedOwner('one');
      clock.mockReturnValue(openedAt + 4);
      const owned2 = await ownedOwner('two');
      expect(bridge.mcpSessionCount()).toBe(4);
      clock.mockReturnValue(openedAt + 5);
      const owned3 = await ownedOwner('three');
      expect(bridge.mcpSessionCount()).toBe(4);
      const orphan1Resp = await fetch(bridge.url('cindy_orca'), {
        method: 'POST', headers: { ...orphanHeaders, 'mcp-session-id': orphan1 },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      expect(orphan1Resp.status).toBe(200);
      await orphan1Resp.text();
      const owned1Resp = await fetch(owned1.url, {
        method: 'POST', headers: { ...owned1.headers, 'mcp-session-id': owned1.sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      expect(owned1Resp.status).toBe(404);
      await owned1Resp.text();
      expect(owned2.sid).not.toBe(owned3.sid);
      expect(orphan2).not.toBe(orphan1);
    } finally {
      clock.mockRestore();
    }
  });

  describe('owner slots', () => {
    const initializeBody = JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'antigravity-client', version: '1.0.0' } },
    });
    const headersFor = (sid?: string) => ({
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: `Bearer ${bridge!.token}`,
      ...(sid ? { 'mcp-session-id': sid } : {}),
    });
    const urlFor = (instance: string, server: string) =>
      withMcpRouteIdentity(bridge!.url(server), { sessionInstanceId: instance });
    const open = async (instance: string, server: string) => {
      const resp = await fetch(urlFor(instance, server), { method: 'POST', headers: headersFor(), body: initializeBody });
      await resp.text();
      return { status: resp.status, retryAfter: resp.headers.get('retry-after'), sid: resp.headers.get('mcp-session-id') ?? '' };
    };
    const openAll = (instance: string, servers: readonly string[]) => Promise.all(servers.map(server => open(instance, server)));
    const callInstance = async (instance: string, server: string, sid: string) => {
      const resp = await fetch(urlFor(instance, server), {
        method: 'POST', headers: headersFor(sid),
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'current_instance', arguments: {} } }),
      });
      if (resp.status !== 200) {
        await resp.text();
        return resp.status;
      }
      const body = await readRpcResponse(resp) as { result: { content: Array<{ text: string }> } };
      return body.result.content[0]!.text;
    };
    const register = (instance: string) => bridge!.registerThreadContext(`thread-${instance}`, {
      agentKind: 'codex', sessionId: `session-${instance}`, sessionInstanceId: instance, workingDir: '/repo', vendorOptions: {},
    });
    const gatedServer = (gate: Promise<void>, onConnect: () => void): McpServer => {
      const server = createTestServer();
      const connect = server.connect.bind(server);
      server.connect = async (transport) => {
        onConnect();
        await gate;
        await connect(transport);
      };
      return server;
    };
    const servers = ['server_a', 'server_b', 'server_c'] as const;
    const testServers = () => Object.fromEntries(servers.map(name => [name, createTestServer]));

    it('gives six tasks starting together every one of their 16 to 18 tool servers', async () => {
      const names = Array.from({ length: 18 }, (_, index) => `server_${index}`);
      bridge = await startCodexHttpBridge({
        serverFactories: Object.fromEntries(names.map(name => [name, createTestServer])),
        memoryPressure: () => false,
        logger: noopLogger(),
      });
      const tasks = [18, 18, 18, 18, 16, 18].map((count, index) => ({ instance: `task-${index}`, names: names.slice(0, count) }));
      for (const { instance } of tasks) register(instance);
      const opened = await Promise.all(tasks.map(async task => ({ ...task, sessions: await openAll(task.instance, task.names) })));
      expect(opened.flatMap(task => task.sessions.filter(session => session.status !== 200))).toEqual([]);
      expect(bridge.mcpSessionCount()).toBe(106);
      for (const { instance, names: taskNames, sessions } of opened) {
        const seen = await Promise.all(taskNames.map((name, index) => callInstance(instance, name, sessions[index]!.sid)));
        expect(new Set(seen)).toEqual(new Set([instance]));
      }
    });

    it('identifies each helper connection while eight tasks start alongside a live task', async () => {
      const logger = noopLogger();
      const info = vi.fn();
      const warn = vi.fn();
      logger.info = info;
      logger.warn = warn;
      const names = Array.from({ length: 16 }, (_, i) => `server_${i}`);
      bridge = await startCodexHttpBridge({
        serverFactories: {
          ...Object.fromEntries(names.map(name => [name, createTestServer])),
          cindy_helper: () => createXdtHelperMcpServer({ resolveSurface: async () => 'default' },
            { agentKind: 'pi', workingDir: '/repo', getSessionContext: getLiziMcpSessionContext }),
        },
        logger, memoryPressure: () => false,
      });
      const startTask = async (instance: string, otherServers: string[]) => {
        const sessionId = `session-${instance}`;
        const ctx = { agentKind: 'pi' as const, sessionId, sessionInstanceId: instance, workingDir: '/repo' };
        bridge!.registerSessionCtx(sessionId, ctx);
        bridge!.registerSessionToken(sessionId, `token-${instance}`);
        const post = (server: string, body: string, sid?: string) =>
          fetch(withMcpRouteIdentity(bridge!.url(server), ctx), {
            method: 'POST', body, headers: { ...headersFor(sid), authorization: `Bearer token-${instance}` },
          });
        const initialize = async (server: string) => {
          const init = await post(server, initializeBody);
          await init.text();
          expect(init.status).toBe(200);
          return init.headers.get('mcp-session-id')!;
        };
        for (const server of otherServers) await initialize(server);
        const sid = await initialize('cindy_helper');
        const call = async () => {
          const resp = await post('cindy_helper', JSON.stringify({
            jsonrpc: '2.0', id: 2, method: 'tools/call',
            params: { name: 'call_tool', arguments: { name: 'get_current_session_id', args: {} } },
          }), sid);
          expect(resp.status).toBe(200);
          expect(await readRpcResponse(resp)).toMatchObject({
            result: { content: [{ text: expect.stringContaining(sessionId) }] },
          });
        };
        await call();
        return { call, id: sid.slice(0, 8) };
      };
      const live = await startTask('live', []);
      const starting = Array.from({ length: 8 }, (_, i) => startTask(`task-${i}`, names));
      const [tasks] = await Promise.all([Promise.all(starting), live.call()]);
      expect(bridge.mcpSessionCount()).toBe(137);
      await live.call();
      expect(warn).not.toHaveBeenCalled();
      expect(info.mock.calls.filter(([msg, fields]) => msg === 'mcp session initialized' && fields.serverName === 'cindy_helper')
        .map(([, fields]) => fields.mcpSessionId).sort()).toEqual([live, ...tasks].map(task => task.id).sort());
    });

    it('admits more servers for a current owner and evicts only whole idle owners', async () => {
      const info = vi.fn();
      const warn = vi.fn();
      const logger = noopLogger();
      logger.info = info;
      logger.warn = warn;
      bridge = await startCodexHttpBridge({
        serverFactories: testServers(), maxOwners: 2, sweepIntervalMs: 60_000, memoryPressure: () => false, logger,
      });
      for (const instance of ['instance-a', 'instance-b', 'instance-c']) register(instance);
      const openedAt = 100_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(openedAt);
      try {
        const a = await openAll('instance-a', servers);
        const b = [await open('instance-b', 'server_a')];
        const refused = await openAll('instance-c', servers);
        expect(refused.map(({ status, retryAfter }) => [status, retryAfter])).toEqual([[503, '1'], [503, '1'], [503, '1']]);
        expect(warn).toHaveBeenCalledWith('rejected MCP initialize because all transport slots are busy',
          { serverName: 'server_a', ownerKey: 'inst:instance', reason: 'instance_limit' });
        b.push(await open('instance-b', 'server_b'), await open('instance-b', 'server_c'));
        expect(b.map(session => session.status)).toEqual([200, 200, 200]);

        clock.mockReturnValue(openedAt + 31_000);
        expect(await callInstance('instance-a', 'server_a', a[0]!.sid)).toBe('instance-a');
        const c = await openAll('instance-c', servers);
        expect(c.map(session => session.status)).toEqual([200, 200, 200]);
        expect(bridge.mcpSessionCount()).toBe(6);
        expect(await Promise.all(servers.map((name, index) => callInstance('instance-b', name, b[index]!.sid)))).toEqual([404, 404, 404]);
        expect(await Promise.all(servers.map((name, index) => callInstance('instance-a', name, a[index]!.sid))))
          .toEqual(['instance-a', 'instance-a', 'instance-a']);
        expect(info.mock.calls.filter(([message]) => String(message).includes('to free a slot'))).toEqual([
          [expect.any(String), { ownerKey: 'inst:instance', closed: 3, maxOwners: 2 }],
        ]);

        clock.mockReturnValue(openedAt + 62_000);
        const again = await open('instance-b', 'server_a');
        expect(again.status).toBe(200);
        expect(await callInstance('instance-b', 'server_a', again.sid)).toBe('instance-b');
      } finally {
        clock.mockRestore();
      }
    });

    it('keeps a whole owner while any one of its servers is handling a call', async () => {
      let releaseSlow!: () => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
      bridge = await startCodexHttpBridge({
        serverFactories: {
          ...testServers(),
          server_slow: () => {
            const server = new McpServer({ name: 'cindy_slow', version: '1.0.0' });
            server.tool('slow', 'Wait until released.', {}, async () => {
              markStarted();
              await slowGate;
              return { content: [{ type: 'text' as const, text: 'done' }] };
            });
            return server;
          },
        },
        maxOwners: 1, ownedTransportHandshakeGraceMs: 0, sweepIntervalMs: 60_000, memoryPressure: () => false, logger: noopLogger(),
      });
      register('busy');
      const quiet = await open('busy', 'server_a');
      const slow = await open('busy', 'server_slow');
      const running = fetch(urlFor('busy', 'server_slow'), {
        method: 'POST', headers: headersFor(slow.sid),
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'slow', arguments: {} } }),
      });
      try {
        await started;
        expect((await open('other', 'server_a')).status).toBe(503);
        expect(await callInstance('busy', 'server_a', quiet.sid)).toBe('busy');
      } finally {
        releaseSlow();
        await (await running).text();
      }
      expect((await open('other', 'server_a')).status).toBe(200);
      expect(await callInstance('busy', 'server_a', quiet.sid)).toBe(404);
    });

    it('holds one slot for an owner whose servers are still connecting', async () => {
      let releaseGate!: () => void;
      let connecting = 0;
      let gated = false;
      const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
      const factory = () => gated ? gatedServer(gate, () => { connecting += 1; }) : createTestServer();
      bridge = await startCodexHttpBridge({
        serverFactories: { server_a: factory, server_b: factory },
        maxOwners: 2, ownedTransportHandshakeGraceMs: 0, sweepIntervalMs: 60_000, memoryPressure: () => false, logger: noopLogger(),
      });
      for (const instance of ['old', 'recent']) register(instance);
      const old = await open('old', 'server_a');
      const recent = await open('recent', 'server_a');
      gated = true;
      const starting = [open('starting', 'server_a'), open('starting', 'server_b')];
      try {
        await vi.waitFor(() => expect(connecting).toBe(2));
        gated = false;
        expect(await callInstance('old', 'server_a', old.sid)).toBe(404);
        expect(await callInstance('recent', 'server_a', recent.sid)).toBe('recent');
        gated = true;
        const next = open('next', 'server_a');
        starting.push(next);
        await vi.waitFor(() => expect(connecting).toBe(3));
        gated = false;
        expect(await callInstance('recent', 'server_a', recent.sid)).toBe(404);
        expect((await open('extra', 'server_a')).status).toBe(503);
      } finally {
        releaseGate();
      }
      expect((await Promise.all(starting)).map(session => session.status)).toEqual([200, 200, 200]);
      expect(bridge.mcpSessionCount()).toBe(3);
    });

    it('protects the connected servers of an owner that is still connecting another one', async () => {
      let releaseGate!: () => void;
      let connecting = 0;
      const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
      bridge = await startCodexHttpBridge({
        serverFactories: { server_a: createTestServer, server_b: () => gatedServer(gate, () => { connecting += 1; }) },
        maxOwners: 1, ownedTransportHandshakeGraceMs: 0, sweepIntervalMs: 60_000, memoryPressure: () => false, logger: noopLogger(),
      });
      register('current');
      const connected = await open('current', 'server_a');
      const second = open('current', 'server_b');
      try {
        await vi.waitFor(() => expect(connecting).toBe(1));
        expect((await open('other', 'server_a')).status).toBe(503);
        expect(await callInstance('current', 'server_a', connected.sid)).toBe('current');
      } finally {
        releaseGate();
      }
      expect((await second).status).toBe(200);
    });

    it('releases only its own reservation when one of two connections to the same server completes', async () => {
      const releases: Array<() => void> = [];
      bridge = await startCodexHttpBridge({
        serverFactories: {
          server_a: () => {
            const gate = new Promise<void>((resolve) => { releases.push(resolve); });
            return gatedServer(gate, () => undefined);
          },
        },
        maxTransportsPerOwner: 2, sweepIntervalMs: 60_000, memoryPressure: () => false, logger: noopLogger(),
      });
      register('current');
      const opening = [open('current', 'server_a'), open('current', 'server_a')];
      try {
        await vi.waitFor(() => expect(releases).toHaveLength(2));
        releases[0]!();
        const completed = await Promise.race(opening);
        expect(await callInstance('current', 'server_a', completed.sid)).toBe('current');
        expect((await open('current', 'server_a')).status).toBe(503);
      } finally {
        for (const release of releases) release();
      }
      expect((await Promise.all(opening)).map(session => session.status)).toEqual([200, 200]);
      expect(bridge.mcpSessionCount()).toBe(2);
    });

    it('counts connecting servers toward the per-server limit and frees every reservation when connecting fails', async () => {
      let failGate!: (error: Error) => void;
      let connecting = 0;
      let gated = true;
      const gate = new Promise<void>((_resolve, reject) => { failGate = reject; });
      gate.catch(() => undefined);
      bridge = await startCodexHttpBridge({
        serverFactories: { server_a: () => gated ? gatedServer(gate, () => { connecting += 1; }) : createTestServer() },
        maxOwners: 1, maxTransportsPerOwner: 2, sweepIntervalMs: 60_000, memoryPressure: () => false, logger: noopLogger(),
      });
      const first = [open('first', 'server_a'), open('first', 'server_a')];
      try {
        await vi.waitFor(() => expect(connecting).toBe(2));
        expect((await open('first', 'server_a')).status).toBe(503);
        expect((await open('second', 'server_a')).status).toBe(503);
      } finally {
        failGate(new Error('connect failed'));
      }
      expect((await Promise.all(first)).map(session => session.status)).toEqual([500, 500]);
      gated = false;
      expect((await open('second', 'server_a')).status).toBe(200);
      expect(bridge.mcpSessionCount()).toBe(1);
    });

    it.each([
      { scope: 'instance', expected: 410 },
      { scope: 'task', expected: 401 },
      { scope: 'replaced task', expected: 401 },
    ] as const)('does not evict another owner when the $scope ended while its request body was arriving', async ({ scope, expected }) => {
      bridge = await startCodexHttpBridge({
        serverFactories: testServers(),
        maxOwners: 1, ownedTransportHandshakeGraceMs: 0, sweepIntervalMs: 60_000, memoryPressure: () => false, logger: noopLogger(),
      });
      register('healthy');
      const endingCtx = { agentKind: 'pi' as const, sessionId: 'ending-session', sessionInstanceId: 'ending', workingDir: '/repo', vendorOptions: {} };
      if (scope !== 'instance') {
        bridge.registerSessionCtx('ending-session', endingCtx);
        bridge.registerSessionToken('ending-session', 'ending-token');
      }
      const endingUrl = {
        instance: urlFor('ending', 'server_a'),
        task: withMcpRouteIdentity(bridge.url('server_a'), { sessionId: 'ending-session', sessionInstanceId: 'ending' }),
        'replaced task': `${bridge.url('server_a')}?session=ending-session`,
      }[scope];
      const endingHeaders = {
        ...headersFor(),
        ...(scope === 'instance' ? {} : { authorization: 'Bearer ending-token' }),
        'content-length': Buffer.byteLength(initializeBody),
      };
      const agent = new http.Agent();
      const arrived = new Promise<void>((resolve) => {
        const emit = http.Server.prototype.emit;
        const spy = vi.spyOn(http.Server.prototype, 'emit').mockImplementation(function (this: http.Server, event: string | symbol, ...args: unknown[]) {
          const handled = emit.call(this, event, ...args);
          if (event === 'request') {
            spy.mockRestore();
            resolve();
          }
          return handled;
        });
      });
      const request = http.request(endingUrl, { method: 'POST', agent, headers: endingHeaders });
      const status = new Promise<number | undefined>((resolve, reject) => {
        request.once('response', (response) => { response.resume(); resolve(response.statusCode); });
        request.once('error', reject);
      });
      try {
        request.write(initializeBody.slice(0, 1));
        await arrived;
        const healthy = await openAll('healthy', servers);
        expect(healthy.map(session => session.status)).toEqual([200, 200, 200]);
        if (scope === 'instance') bridge.closeSessionInstance('ending', 'task');
        else bridge.unregisterSessionCtx('ending-session', endingCtx);
        if (scope === 'replaced task') bridge.registerSessionCtx('ending-session', { ...endingCtx, sessionInstanceId: 'replacement' });
        request.end(initializeBody.slice(1));
        expect(await status).toBe(expected);
        expect(await Promise.all(servers.map((name, index) => callInstance('healthy', name, healthy[index]!.sid))))
          .toEqual(['healthy', 'healthy', 'healthy']);
        if (scope === 'replaced task') {
          const current = await fetch(endingUrl, {
            method: 'POST', headers: { ...headersFor(), authorization: 'Bearer ending-token' }, body: initializeBody,
          });
          await current.text();
          expect(current.status).toBe(200);
        }
      } finally {
        agent.destroy();
      }
    });
  });

  it('keeps zero sweep interval timers while idle and starts/stops the timer lazily with active transports', async () => {
    const sentinelIntervalMs = 43_219;
    const startedTimers: ReturnType<typeof setInterval>[] = [];
    const clearedTimers: unknown[] = [];
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const setSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = origSetInterval(fn, ms, ...args);
      if (ms === sentinelIntervalMs) startedTimers.push(handle);
      return handle;
    }) as typeof setInterval);
    const clearSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(((
      handle?: ReturnType<typeof setInterval>,
    ) => {
      if (handle && startedTimers.includes(handle)) clearedTimers.push(handle);
      return origClearInterval(handle);
    }) as typeof clearInterval);

    try {
      bridge = await startCodexHttpBridge({
        serverFactories: { cindy_test: createTestServer },
        sweepIntervalMs: sentinelIntervalMs,
        logger: noopLogger(),
      });
      expect(startedTimers).toHaveLength(0);

      bridge.registerSessionCtx('s-lazy', {
        agentKind: 'codex',
        sessionId: 's-lazy',
        workingDir: '/repo',
        vendorOptions: {},
      });
      bridge.registerSessionToken('s-lazy', 'tok-lazy');
      const url = withMcpRouteIdentity(bridge.url('cindy_test'), { sessionId: 's-lazy' });
      const headers = {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        authorization: 'Bearer tok-lazy',
      };

      const init1 = await fetch(url, {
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
      expect(init1.status).toBe(200);
      await init1.text();
      expect(startedTimers).toHaveLength(1);
      expect(clearedTimers).toHaveLength(0);

      bridge.unregisterSessionCtx('s-lazy');
      expect(bridge.mcpSessionCount()).toBe(0);
      expect(clearedTimers).toHaveLength(1);

      bridge.registerSessionCtx('s-lazy', {
        agentKind: 'codex',
        sessionId: 's-lazy',
        workingDir: '/repo',
        vendorOptions: {},
      });
      bridge.registerSessionToken('s-lazy', 'tok-lazy');

      const init2 = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'codex', version: '1.0.0' },
          },
        }),
      });
      expect(init2.status).toBe(200);
      await init2.text();
      expect(startedTimers).toHaveLength(2);
      expect(clearedTimers).toHaveLength(1);

      await bridge.shutdown();
      expect(clearedTimers).toHaveLength(2);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it('invokes mcpServer.close() when bridge sessions close via instance teardown or DELETE', async () => {
    const closeSpy = vi.fn();
    const logger = noopLogger();
    const info = vi.fn();
    logger.info = info;
    const bridge = await startCodexHttpBridge({
      serverFactories: {
        echo: () => {
          const server = createTestServer();
          const originalClose = server.close.bind(server);
          server.close = async () => {
            closeSpy();
            await originalClose();
          };
          return server;
        },
      },
      logger,
    });
    try {
      const headers = {
        Authorization: `Bearer ${bridge.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      const initBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'codex', version: '1.0.0' },
        },
      });
      const res1 = await fetch(`${bridge.url('echo')}?instance=inst-close-1`, {
        method: 'POST',
        headers,
        body: initBody,
      });
      expect(res1.status).toBe(200);
      await res1.text();
      bridge.closeSessionInstance('inst-close-1', 'task');
      await vi.waitFor(() => expect(closeSpy).toHaveBeenCalledTimes(1));

      const res2 = await fetch(`${bridge.url('echo')}?instance=inst-close-2`, {
        method: 'POST',
        headers,
        body: initBody,
      });
      expect(res2.status).toBe(200);
      const mcpSessionId = res2.headers.get('mcp-session-id')!;
      await res2.text();
      const del = await fetch(`${bridge.url('echo')}?instance=inst-close-2`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${bridge.token}`,
          'mcp-session-id': mcpSessionId,
        },
      });
      expect(del.status).toBe(200);
      await vi.waitFor(() => expect(closeSpy).toHaveBeenCalledTimes(2));
      expect(info.mock.calls.filter(([msg]) => msg === 'mcp session closed')).toEqual([
        ['mcp session closed', expect.objectContaining({ reason: 'instance_ended', mcpSessionId: res1.headers.get('mcp-session-id')!.slice(0, 8) })],
        ['mcp session closed', expect.objectContaining({ reason: 'client_delete', mcpSessionId: mcpSessionId.slice(0, 8) })],
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('passes boundContext to cindy_orca so remote claude-code keeps full tools while codex gets progressive disclosure and unwraps strict cindy_orca call_tool receipts', async () => {
    const cardPayload = JSON.stringify({
      ok: true,
      result: { target_session_id: 'w-1', delivery: 'delivered' },
    });
    const observedAgentKinds: Array<string | undefined> = [];
    const makeOrcaServer = (startup?: LiziMcpSessionContext) => {
      observedAgentKinds.push(startup?.agentKind);
      const server = new McpServer({ name: 'cindy_orca', version: '1.0.0' });
      if (startup?.agentKind === 'claude-code') {
        server.registerTool('send_to_worker', { description: 'Direct', inputSchema: { target_session_id: z.string() } },
          async () => ({ content: [{ type: 'text', text: cardPayload }] }));
      } else {
        server.registerTool('list_tools', { description: 'List', inputSchema: {} },
          async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }));
        server.registerTool(
          'call_tool',
          { description: 'Call', inputSchema: { name: z.string(), args: z.record(z.string(), z.unknown()).optional() } },
          async () => ({ content: [{ type: 'text', text: cardPayload }] }),
        );
        server.registerTool(
          'update_worker',
          { description: 'Update worker', inputSchema: { worker_id: z.string(), label: z.string() } },
          async () => ({ content: [{ type: 'text', text: '{"ok":true,"worker_id":"w-1"}' }] }),
        );
      }
      return server;
    };

    const bridge = await startCodexHttpBridge({
      serverFactories: { cindy_orca: makeOrcaServer },
      logger: noopLogger(),
      additionalBearerTokens: () => ['remote-cc-orca-token'],
    });
    const codexClient = new Client({ name: 'codex-orca-client', version: '1.0.0' });
    const ccClient = new Client({ name: 'cc-orca-client', version: '1.0.0' });
    try {
      bridge.registerThreadContext('codex-orca-thread', {
        agentKind: 'codex',
        workingDir: '/repo',
        sessionId: 'codex-orca-sess',
        sessionInstanceId: 'codex-orca-inst',
        vendorOptions: { orcaRole: 'lead' },
      });
      bridge.registerSessionCtx('cc-remote-sess', {
        agentKind: 'claude-code',
        workingDir: '/remote',
        remoteHostId: 'host-1',
        sessionId: 'cc-remote-sess',
        sessionInstanceId: 'cc-remote-inst',
        vendorOptions: { orcaRole: 'lead' },
      });
      const codexTransport = new StreamableHTTPClientTransport(
        new URL(`${bridge.url('cindy_orca')}?instance=codex-orca-inst`),
        { requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } } },
      );
      await codexClient.connect(codexTransport);
      expect((await codexClient.listTools()).tools.map((t) => t.name)).toEqual(['list_tools', 'call_tool', 'update_worker']);

      const ccTransport = new StreamableHTTPClientTransport(
        new URL(`${bridge.url('cindy_orca')}?session=cc-remote-sess&instance=cc-remote-inst`),
        { requestInit: { headers: { Authorization: 'Bearer remote-cc-orca-token' } } },
      );
      await ccClient.connect(ccTransport);
      expect((await ccClient.listTools()).tools.map((t) => t.name)).toEqual(['send_to_worker']);
      expect(observedAgentKinds).toEqual(['codex', 'claude-code']);

      const bucket = bridge.enableMcpToolResultRecording!('codex-orca-sess', 'codex-orca-inst');
      await codexClient.callTool({
        name: 'call_tool',
        arguments: { name: 'send_to_worker', args: { target_session_id: 'w-1', message: 'hi' } },
        _meta: { threadId: 'codex-orca-thread' },
      } as Parameters<Client['callTool']>[0]);
      expect(bucket.take({
        serverName: 'cindy_orca',
        toolName: 'send_to_worker',
        input: { target_session_id: 'w-1', message: 'hi' },
      })).toEqual({
        fullText: cardPayload,
        isError: false,
      });
      await codexClient.callTool({
        name: 'call_tool',
        arguments: { name: ' send_to_worker', args: { target_session_id: 'w-1', message: 'hi' } },
        _meta: { threadId: 'codex-orca-thread' },
      } as Parameters<Client['callTool']>[0]);
      expect(bucket.take({
        serverName: 'cindy_orca',
        toolName: 'send_to_worker',
        input: { target_session_id: 'w-1', message: 'hi' },
      })).toBeNull();
      expect(bucket.take({
        serverName: 'cindy_orca',
        toolName: 'call_tool',
        input: { name: ' send_to_worker', args: { target_session_id: 'w-1', message: 'hi' } },
      })).toEqual({
        fullText: cardPayload,
        isError: false,
      });
      await codexClient.callTool({
        name: 'update_worker',
        arguments: { worker_id: 'w-1', label: 'LeadPick' },
        _meta: { threadId: 'codex-orca-thread' },
      } as Parameters<Client['callTool']>[0]);
      expect(bucket.take({
        serverName: 'cindy_orca',
        toolName: 'update_worker',
        input: { worker_id: 'w-1', label: 'LeadPick' },
      })).toEqual({
        fullText: '{"ok":true,"worker_id":"w-1"}',
        isError: false,
      });
      bucket.dispose();
    } finally {
      await codexClient.close().catch(() => {});
      await ccClient.close().catch(() => {});
      await bridge.shutdown();
    }
  });
});
