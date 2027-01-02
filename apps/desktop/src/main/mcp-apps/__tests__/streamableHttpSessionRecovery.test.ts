import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CallToolResultSchema,
  ErrorCode,
  McpError,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { AppConnection } from '../connection.js';
import { McpAppsHost } from '../host.js';
import { createAppServerProxy } from '../serverProxy.desktop.js';
import { clearAppServerConfigs, registerAppServer, setMcpAppsHost } from '../runtime.js';
import { startCodexHttpBridge, withMcpRouteIdentity } from '../../mcp-integrations/codexHttpBridge.desktop.js';

interface RecordedRequest {
  method: string;
  rpcMethod?: string;
  sessionId: string | undefined;
  authorization: string | undefined;
  customHeader: string | undefined;
  status: number;
  responseSessionId?: string;
}

interface SyntheticServerOptions {
  stateless?: boolean;
  listChanged?: boolean;
  tools?: Tool[];
  failInitializeStatus?: number;
  forceNotFoundBody?: string;
  onInitialize?: () => Promise<void> | void;
  onPost?: (input: {
    rpcMethod: string;
    params: Record<string, unknown> | undefined;
    sessionId: string | undefined;
    id: unknown;
    res: http.ServerResponse;
    req: http.IncomingMessage;
  }) => Promise<boolean> | boolean;
}

async function startSyntheticStreamableHttpServer(initial: SyntheticServerOptions = {}) {
  const state = {
    stateless: initial.stateless ?? false,
    listChanged: initial.listChanged ?? true,
    tools: initial.tools ?? [
      {
        name: 'create_record',
        description: 'Write a synthetic record',
        inputSchema: { type: 'object' as const, properties: { value: { type: 'string' } } },
      },
      {
        name: 'get_status',
        description: 'Read-only status lookup',
        inputSchema: { type: 'object' as const, properties: { key: { type: 'string' } } },
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
    ],
    failInitializeStatus: initial.failInitializeStatus,
    forceNotFoundBody: initial.forceNotFoundBody,
    onInitialize: initial.onInitialize,
    onPost: initial.onPost,
  };
  let nextSessionSeq = 0;
  const activeSessions = new Set<string>();
  const requests: RecordedRequest[] = [];
  const toolExecutions: Array<{ name: string; sessionId: string | undefined; args: unknown }> = [];
  let resourceText = 'resource-v1';

  const readJson = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  };

  const server = http.createServer(async (req, res) => {
    const sessionHeader = req.headers['mcp-session-id'];
    const sessionId = typeof sessionHeader === 'string' ? sessionHeader : undefined;
    const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
    const customHeader = typeof req.headers['x-test-client'] === 'string' ? req.headers['x-test-client'] : undefined;

    if (req.method === 'GET') {
      requests.push({ method: 'GET', sessionId, authorization, customHeader, status: 405 });
      res.writeHead(405).end();
      return;
    }

    if (req.method === 'DELETE') {
      if (sessionId) activeSessions.delete(sessionId);
      requests.push({ method: 'DELETE', sessionId, authorization, customHeader, status: 204 });
      res.writeHead(204).end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }

    const body = await readJson(req);
    const rpcMethod = typeof body.method === 'string' ? body.method : 'unknown';
    const params = body.params && typeof body.params === 'object' ? (body.params as Record<string, unknown>) : undefined;

    if (rpcMethod === 'initialize') {
      await state.onInitialize?.();
      if (state.failInitializeStatus !== undefined) {
        const status = state.failInitializeStatus;
        requests.push({ method: 'POST', rpcMethod, sessionId, authorization, customHeader, status });
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: `Init failed ${status}` }, id: body.id ?? null }));
        return;
      }
      const issued = state.stateless ? undefined : `sess-${++nextSessionSeq}`;
      if (issued) activeSessions.add(issued);
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (issued) headers['mcp-session-id'] = issued;
      requests.push({
        method: 'POST',
        rpcMethod,
        sessionId,
        authorization,
        customHeader,
        status: 200,
        responseSessionId: issued,
      });
      res.writeHead(200, headers);
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: {
              tools: state.listChanged ? { listChanged: true } : {},
              resources: {},
              completions: {},
            },
            serverInfo: { name: 'synthetic-streamable-http', version: '1.0.0' },
          },
        }),
      );
      return;
    }

    if (state.onPost) {
      const handled = await state.onPost({ rpcMethod, params, sessionId, id: body.id, res, req });
      if (handled) {
        requests.push({ method: 'POST', rpcMethod, sessionId, authorization, customHeader, status: res.statusCode || 200 });
        return;
      }
    }

    if (!state.stateless && (!sessionId || !activeSessions.has(sessionId))) {
      requests.push({ method: 'POST', rpcMethod, sessionId, authorization, customHeader, status: 404 });
      if (state.forceNotFoundBody !== undefined) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end(state.forceNotFoundBody);
      } else {
        res.writeHead(404, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32001, message: 'Session not found' },
            id: null,
          }),
        );
      }
      return;
    }

    if (rpcMethod === 'notifications/initialized') {
      requests.push({ method: 'POST', rpcMethod, sessionId, authorization, customHeader, status: 202 });
      res.writeHead(202).end();
      return;
    }

    if (rpcMethod === 'ping') {
      requests.push({ method: 'POST', rpcMethod, sessionId, authorization, customHeader, status: 200 });
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }),
      );
      return;
    }

    if (rpcMethod === 'tools/list') {
      requests.push({ method: 'POST', rpcMethod, sessionId, authorization, customHeader, status: 200 });
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: state.tools } }),
      );
      return;
    }

    if (rpcMethod === 'resources/read') {
      requests.push({ method: 'POST', rpcMethod, sessionId, authorization, customHeader, status: 200 });
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            contents: [{ uri: String(params?.uri ?? 'res://item'), mimeType: 'text/plain', text: resourceText }],
          },
        }),
      );
      return;
    }

    if (rpcMethod === 'completion/complete') {
      requests.push({ method: 'POST', rpcMethod, sessionId, authorization, customHeader, status: 200 });
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { completion: { values: [`done:${sessionId ?? 'stateless'}`] } },
        }),
      );
      return;
    }

    if (rpcMethod === 'tools/call') {
      const name = String(params?.name ?? '');
      toolExecutions.push({ name, sessionId, args: params?.arguments });
      requests.push({ method: 'POST', rpcMethod, sessionId, authorization, customHeader, status: 200 });
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: `${name}@${sessionId ?? 'stateless'}` }] },
        }),
      );
      return;
    }

    requests.push({ method: 'POST', rpcMethod, sessionId, authorization, customHeader, status: 200 });
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } }),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}/mcp`;

  return {
    url,
    state,
    requests,
    toolExecutions,
    activeSessions,
    expireAllSessions() {
      activeSessions.clear();
    },
    expireSession(id: string) {
      activeSessions.delete(id);
    },
    setTools(tools: Tool[]) {
      state.tools = tools;
    },
    setResourceText(text: string) {
      resourceText = text;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const cleanup: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) await fn();
  clearAppServerConfigs();
});

async function createProxyFixture(
  url: string,
  options: { id?: string; headers?: Record<string, string> } = {},
) {
  const id = options.id ?? 'custom_synthetic';
  const config = {
    id,
    name: 'Synthetic MCP',
    url,
    transport: 'http' as const,
    ...(options.headers ? { headers: options.headers } : {}),
  };
  let owner: object = {};
  const host = new McpAppsHost({
    localPluginEnvironment: () => undefined,
    owner: () => owner,
    config: (serverId) => (serverId === config.id ? config : undefined),
    readCard: async () => {
      throw new Error('No App');
    },
    writeCard: async () => {},
    authorizeTool: async () => {},
    sendMessage: async () => {},
  });
  setMcpAppsHost(host);
  registerAppServer(config.id, () => config);
  const facade = createAppServerProxy(() => config, {
    agentKind: 'pi',
    sessionId: 'task-1',
    workingDir: '',
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await facade.connect(serverTransport);
  await client.connect(clientTransport);
  cleanup.push(async () => {
    await client.close();
    await facade.close();
    await host.reset();
  });
  return {
    client,
    config,
    changeOwner() {
      owner = {};
    },
    changeConfig() {
      registerAppServer(config.id, () => ({
        ...config,
        headers: { ...config.headers, 'x-revision': 'v2' },
      }));
    },
  };
}

describe('Streamable HTTP MCP expired session recovery', () => {
  it('reinitializes without stale MCP-Session-Id, completes notifications/initialized, and retries safe read-only operations once', async () => {
    const remote = await startSyntheticStreamableHttpServer({ listChanged: false });
    cleanup.push(() => remote.close());
    const f = await createProxyFixture(remote.url, {
      headers: { Authorization: 'Bearer synthetic-token', 'x-test-client': 'alpha' },
    });

    expect((await f.client.listTools()).tools.map((t) => t.name)).toEqual(['create_record', 'get_status']);
    remote.expireAllSessions();
    remote.setTools([
      { name: 'create_record', description: 'Updated v2', inputSchema: { type: 'object', properties: { v2: { type: 'string' } } } },
    ]);

    const refreshed = await f.client.listTools();
    expect(refreshed.tools.map((t) => t.name)).toEqual(['create_record']);
    expect(refreshed.tools[0]?.description).toBe('Updated v2');

    const postRequests = remote.requests.filter((r) => r.method === 'POST');
    const secondInitIndex = postRequests.findIndex((r, idx) => idx > 0 && r.rpcMethod === 'initialize');
    expect(secondInitIndex).toBeGreaterThan(0);
    const failedList = postRequests[secondInitIndex - 1]!;
    const secondInit = postRequests[secondInitIndex]!;
    const secondInitialized = postRequests[secondInitIndex + 1]!;
    const retriedList = postRequests[secondInitIndex + 2]!;

    expect(failedList).toMatchObject({ rpcMethod: 'tools/list', sessionId: 'sess-1', status: 404 });
    expect(secondInit).toMatchObject({
      rpcMethod: 'initialize',
      sessionId: undefined,
      authorization: 'Bearer synthetic-token',
      customHeader: 'alpha',
      status: 200,
      responseSessionId: 'sess-2',
    });
    expect(secondInitialized).toMatchObject({
      rpcMethod: 'notifications/initialized',
      sessionId: 'sess-2',
      authorization: 'Bearer synthetic-token',
      customHeader: 'alpha',
      status: 202,
    });
    expect(retriedList).toMatchObject({
      rpcMethod: 'tools/list',
      sessionId: 'sess-2',
      authorization: 'Bearer synthetic-token',
      status: 200,
    });

    remote.expireAllSessions();
    remote.state.forceNotFoundBody = 'Unknown session';
    const completion = await f.client.complete({
      ref: { type: 'ref/prompt', name: 'demo' },
      argument: { name: 'q', value: 'x' },
    });
    expect(completion.completion.values).toEqual(['done:sess-3']);
  });

  it('never auto-replays tools/call (write, unknown, or server-annotated readOnlyHint) on 404, recovers once, and allows subsequent calls', async () => {
    const remote = await startSyntheticStreamableHttpServer({ listChanged: true });
    cleanup.push(() => remote.close());
    const f = await createProxyFixture(remote.url);

    expect((await f.client.listTools()).tools.map((t) => t.name)).toEqual(['create_record', 'get_status']);
    expect(await f.client.callTool({ name: 'create_record', arguments: { value: 'before' } })).toMatchObject({
      content: [{ type: 'text', text: 'create_record@sess-1' }],
    });
    expect(remote.toolExecutions).toHaveLength(1);

    remote.expireAllSessions();

    await expect(
      f.client.callTool({ name: 'create_record', arguments: { value: 'during-expiry' } }),
    ).rejects.toThrow(/404|-32001|Session not found/);
    expect(remote.toolExecutions).toHaveLength(1);

    expect(await f.client.callTool({ name: 'create_record', arguments: { value: 'after' } })).toMatchObject({
      content: [{ type: 'text', text: 'create_record@sess-2' }],
    });
    expect(remote.toolExecutions).toHaveLength(2);

    remote.expireAllSessions();
    await expect(
      f.client.callTool({ name: 'get_status', arguments: { key: 'x' } }),
    ).rejects.toThrow(/404|-32001|Session not found/);
    expect(remote.toolExecutions).toHaveLength(2);

    expect(await f.client.callTool({ name: 'get_status', arguments: { key: 'x' } })).toMatchObject({
      content: [{ type: 'text', text: 'get_status@sess-3' }],
    });
    expect(remote.toolExecutions).toHaveLength(3);

    const uncachedRemote = await startSyntheticStreamableHttpServer({ listChanged: false });
    cleanup.push(() => uncachedRemote.close());
    const uncachedFixture = await createProxyFixture(uncachedRemote.url, { id: 'custom_uncached' });
    expect(await uncachedFixture.client.callTool({ name: 'create_record', arguments: { value: 'v1' } })).toMatchObject({
      content: [{ type: 'text', text: 'create_record@sess-1' }],
    });
    uncachedRemote.expireAllSessions();
    expect(await uncachedFixture.client.callTool({ name: 'create_record', arguments: { value: 'v2' } })).toMatchObject({
      content: [{ type: 'text', text: 'create_record@sess-2' }],
    });
    expect(uncachedRemote.toolExecutions).toHaveLength(2);
  });

  it('refreshes describe_tool and run_tool schemas through AntigravityCatalogTransport after ACP custom MCP session expiry', async () => {
    const longDesc = (label: string) => `${label}: ${'detail '.repeat(80)}`;
    const makeTools = (version: 'v1' | 'v2'): Tool[] => {
      const base: Tool[] = Array.from({ length: 8 }, (_, index) => {
        const properties: Record<string, object> = version === 'v1'
          ? { input: { type: 'string' } }
          : { input: { type: 'string' }, mode: { type: 'string' } };
        return {
          name: `tool_${index}`,
          description: longDesc(`${version}-tool-${index}`),
          inputSchema: {
            type: 'object' as const,
            properties,
            required: version === 'v1' ? ['input'] : ['input', 'mode'],
          },
        };
      });
      if (version === 'v2') {
        base.push({
          name: 'tool_new',
          description: longDesc('v2-new-tool'),
          inputSchema: { type: 'object' as const, properties: { flag: { type: 'boolean' } } },
        });
      }
      return base;
    };

    const remote = await startSyntheticStreamableHttpServer({
      listChanged: true,
      tools: makeTools('v1'),
    });
    cleanup.push(() => remote.close());

    const config = {
      id: 'custom_catalog',
      name: 'Synthetic Catalog MCP',
      url: remote.url,
      transport: 'http' as const,
    };
    const owner = {};
    const host = new McpAppsHost({
      localPluginEnvironment: () => undefined,
      owner: () => owner,
      config: (serverId) => (serverId === config.id ? config : undefined),
      readCard: async () => {
        throw new Error('No App');
      },
      writeCard: async () => {},
      authorizeTool: async () => {},
      sendMessage: async () => {},
    });
    setMcpAppsHost(host);
    registerAppServer(config.id, () => config);

    const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const siblingFactories = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`sibling_${index}`, () => new McpServer({ name: `sibling_${index}`, version: '1.0.0' })]),
    );
    const bridge = await startCodexHttpBridge({
      logger: log,
      appServerNames: [config.id],
      serverFactories: {
        ...siblingFactories,
        [config.id]: () =>
          createAppServerProxy(() => config, {
            agentKind: 'pi',
            sessionId: 'acp-task-1',
            workingDir: '',
          }),
      },
    });
    cleanup.push(() => bridge.shutdown());
    cleanup.push(() => host.reset());

    const sessionCtx = {
      agentKind: 'pi' as const,
      sessionId: 'acp-task-1',
      sessionInstanceId: 'inst-1',
      workingDir: '',
    };
    bridge.registerSessionCtx(sessionCtx.sessionId, sessionCtx);
    bridge.registerSessionToken(sessionCtx.sessionId, 'acp-session-token');

    const agyClient = new Client({ name: 'antigravity-client', version: '1.0.0' });
    await agyClient.connect(
      new StreamableHTTPClientTransport(
        new URL(withMcpRouteIdentity(bridge.url(config.id), { sessionId: sessionCtx.sessionId, sessionInstanceId: sessionCtx.sessionInstanceId })),
        { requestInit: { headers: { Authorization: 'Bearer acp-session-token' } } },
      ),
    );
    cleanup.push(() => agyClient.close());

    const listed = await agyClient.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual(['describe_tool', 'run_tool']);

    const v1Desc = await agyClient.callTool({ name: 'describe_tool', arguments: { name: 'tool_0' } });
    expect(JSON.parse((v1Desc.content as [{ text: string }])[0].text).inputSchema.required).toEqual(['input']);

    remote.expireAllSessions();
    remote.setTools(makeTools('v2'));

    const cachedBeforeExpiryDetection = await agyClient.callTool({ name: 'describe_tool', arguments: { name: 'tool_0' } });
    expect(JSON.parse((cachedBeforeExpiryDetection.content as [{ text: string }])[0].text).inputSchema.required).toEqual(['input']);

    await expect(
      agyClient.callTool({ name: 'run_tool', arguments: { name: 'tool_0', arguments: { input: 'a' } } }),
    ).rejects.toThrow(/404|-32001|Session not found/);
    expect(remote.toolExecutions).toHaveLength(0);

    const v2Desc = await agyClient.callTool({ name: 'describe_tool', arguments: { name: 'tool_0' } });
    expect(JSON.parse((v2Desc.content as [{ text: string }])[0].text).inputSchema.required).toEqual(['input', 'mode']);

    const v2Index = JSON.parse(
      ((await agyClient.callTool({ name: 'describe_tool', arguments: {} })).content as [{ text: string }])[0].text,
    ) as Array<{ name: string }>;
    expect(v2Index.map((entry) => entry.name)).toContain('tool_new');

    const afterRecovery = await agyClient.callTool({
      name: 'run_tool',
      arguments: { name: 'tool_new', arguments: { flag: true } },
    });
    expect(afterRecovery).toMatchObject({
      content: [{ type: 'text', text: 'tool_new@sess-2' }],
    });
    expect(remote.toolExecutions).toHaveLength(1);
  });

  it('coalesces concurrent 404s into a single reconnect and ignores late responses from the retired session', async () => {
    let initCount = 0;
    let releaseSecondInit!: () => void;
    let secondInitStarted!: () => void;
    const secondInitGate = new Promise<void>((resolve) => {
      releaseSecondInit = resolve;
    });
    const secondInitObserved = new Promise<void>((resolve) => {
      secondInitStarted = resolve;
    });

    let releaseLateCall!: () => void;
    const lateCallGate = new Promise<void>((resolve) => {
      releaseLateCall = resolve;
    });
    let lateCallObserved!: () => void;
    const lateCallStarted = new Promise<void>((resolve) => {
      lateCallObserved = resolve;
    });

    const remote = await startSyntheticStreamableHttpServer({
      listChanged: false,
      onInitialize: async () => {
        initCount += 1;
        if (initCount === 2) {
          secondInitStarted();
          await secondInitGate;
        }
      },
      onPost: async ({ rpcMethod, params, sessionId, res }) => {
        if (rpcMethod === 'tools/call' && sessionId === 'sess-3' && (params?.arguments as { late?: boolean } | undefined)?.late) {
          lateCallObserved();
          await lateCallGate;
          res.writeHead(404, { 'content-type': 'application/json' }).end(
            JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }),
          );
          return true;
        }
        return false;
      },
    });
    cleanup.push(() => remote.close());

    const conn = new AppConnection({ id: 'concurrent', url: remote.url, transport: 'http' });
    cleanup.push(() => conn.close());
    await conn.getClient();

    remote.expireAllSessions();
    const p1 = conn.tools();
    const p2 = conn.resource('res://a');
    const p3 = conn
      .execute((client) => client.callTool({ name: 'create_record', arguments: {} }, CallToolResultSchema), {
        retryOnExpiredSession: false,
      })
      .catch((error) => error);

    await secondInitObserved;
    releaseSecondInit();

    const [tools, resource, callOutcome] = await Promise.all([p1, p2, p3]);
    expect(tools.map((t) => t.name)).toEqual(['create_record', 'get_status']);
    expect(resource.result.contents[0]).toMatchObject({ text: 'resource-v1' });
    expect(callOutcome).toBeInstanceOf(Error);
    expect(initCount).toBe(2);
    expect(remote.toolExecutions).toHaveLength(0);

    const conn2 = new AppConnection({ id: 'late-response', url: remote.url, transport: 'http' });
    cleanup.push(() => conn2.close());
    const client1 = await conn2.getClient();
    const lateCall = conn2
      .execute(
        (client) => client.callTool({ name: 'create_record', arguments: { late: true } }, CallToolResultSchema),
        { retryOnExpiredSession: false },
      )
      .catch((error) => error);
    await lateCallStarted;

    remote.expireSession('sess-3');
    const recoveredTools = await conn2.tools();
    expect(recoveredTools.map((t) => t.name)).toEqual(['create_record', 'get_status']);
    const client2 = await conn2.getClient();
    expect(client2).not.toBe(client1);
    const initsBeforeLate = remote.requests.filter((r) => r.rpcMethod === 'initialize').length;

    releaseLateCall();
    expect(await lateCall).toBeInstanceOf(Error);
    expect(await conn2.getClient()).toBe(client2);
    expect(remote.requests.filter((r) => r.rpcMethod === 'initialize')).toHaveLength(initsBeforeLate);
  });

  it('isolates independent connections and keeps repeated 404 and failed reconnect bounded', async () => {
    const remote = await startSyntheticStreamableHttpServer({ listChanged: false });
    cleanup.push(() => remote.close());

    const connA = new AppConnection({ id: 'iso-a', url: remote.url, transport: 'http' });
    const connB = new AppConnection({ id: 'iso-b', url: remote.url, transport: 'http' });
    cleanup.push(() => connA.close(), () => connB.close());

    const clientA1 = await connA.getClient();
    const clientB1 = await connB.getClient();
    remote.expireSession('sess-1');

    await connA.tools();
    expect(await connA.getClient()).not.toBe(clientA1);
    expect(await connB.getClient()).toBe(clientB1);
    const bResult = await connB.execute((client) => client.callTool({ name: 'create_record', arguments: {} }));
    expect(bResult).toMatchObject({ content: [{ type: 'text', text: 'create_record@sess-2' }] });

    const always404 = await startSyntheticStreamableHttpServer({
      listChanged: false,
      onPost: ({ rpcMethod, res }) => {
        if (rpcMethod === 'tools/list') {
          res.writeHead(404, { 'content-type': 'application/json' }).end(
            JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }),
          );
          return true;
        }
        return false;
      },
    });
    cleanup.push(() => always404.close());

    const connBounded = new AppConnection({ id: 'bounded-404', url: always404.url, transport: 'http' });
    cleanup.push(() => connBounded.close());
    await connBounded.getClient();
    const boundedError = await connBounded.tools().catch((error) => error);
    expect(boundedError).toBeInstanceOf(StreamableHTTPError);
    expect((boundedError as StreamableHTTPError).code).toBe(404);
    expect(always404.requests.filter((r) => r.rpcMethod === 'initialize')).toHaveLength(2);
    expect(always404.requests.filter((r) => r.rpcMethod === 'tools/list')).toHaveLength(2);

    remote.expireAllSessions();
    remote.state.failInitializeStatus = 503;
    const initsBeforeFail = remote.requests.filter((r) => r.rpcMethod === 'initialize').length;
    const failError = await connA.tools().catch((error) => error);
    expect(failError).toBeInstanceOf(StreamableHTTPError);
    expect((failError as StreamableHTTPError).code).toBe(503);
    expect(remote.requests.filter((r) => r.rpcMethod === 'initialize')).toHaveLength(initsBeforeFail + 1);

    remote.state.failInitializeStatus = undefined;
    expect((await connA.tools()).map((t) => t.name)).toEqual(['create_record', 'get_status']);
  });

  it('does not mis-trigger recovery on 401, 403, 500 with session text, HTTP 200 -32001, network reset, init 404, or stateless 404', async () => {
    let customMode: 'none' | '401' | '403' | '500-text' | '200-32001' | 'reset' = 'none';
    const remote = await startSyntheticStreamableHttpServer({
      listChanged: false,
      onPost: ({ rpcMethod, id, res, req }) => {
        if (rpcMethod !== 'tools/list' || customMode === 'none') return false;
        if (customMode === '401') {
          res.writeHead(401).end('Unauthorized');
          return true;
        }
        if (customMode === '403') {
          res.writeHead(403).end('Forbidden');
          return true;
        }
        if (customMode === '500-text') {
          res.writeHead(500).end('Session not found -32001');
          return true;
        }
        if (customMode === '200-32001') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({ jsonrpc: '2.0', id, error: { code: ErrorCode.RequestTimeout, message: 'Session not found' } }),
          );
          return true;
        }
        if (customMode === 'reset') {
          req.socket.destroy();
          return true;
        }
        return false;
      },
    });
    cleanup.push(() => remote.close());

    const conn = new AppConnection({ id: 'negatives', url: remote.url, transport: 'http' });
    cleanup.push(() => conn.close());
    const initialClient = await conn.getClient();

    for (const mode of ['401', '403', '500-text', '200-32001', 'reset'] as const) {
      customMode = mode;
      const outcome = await conn.tools().catch((error) => error);
      expect(outcome).toBeInstanceOf(Error);
      if (mode === '200-32001') {
        expect(outcome).toBeInstanceOf(McpError);
      }
      expect(remote.requests.filter((r) => r.rpcMethod === 'initialize')).toHaveLength(1);
      expect(await conn.getClient()).toBe(initialClient);
    }

    const init404 = await startSyntheticStreamableHttpServer({ failInitializeStatus: 404 });
    cleanup.push(() => init404.close());
    const connInit404 = new AppConnection({ id: 'init-404', url: init404.url, transport: 'http' });
    cleanup.push(() => connInit404.close());
    const init404Error = await connInit404.getClient().catch((error) => error);
    expect(init404Error).toBeInstanceOf(StreamableHTTPError);
    expect((init404Error as StreamableHTTPError).code).toBe(404);
    expect(init404.requests.filter((r) => r.rpcMethod === 'initialize')).toHaveLength(1);

    const stateless = await startSyntheticStreamableHttpServer({
      stateless: true,
      listChanged: false,
      onPost: ({ rpcMethod, res }) => {
        if (rpcMethod === 'tools/list') {
          res.writeHead(404, { 'content-type': 'application/json' }).end(
            JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }),
          );
          return true;
        }
        return false;
      },
    });
    cleanup.push(() => stateless.close());
    const connStateless = new AppConnection({ id: 'stateless-404', url: stateless.url, transport: 'http' });
    cleanup.push(() => connStateless.close());
    const statelessClient = await connStateless.getClient();
    const statelessError = await connStateless.tools().catch((error) => error);
    expect(statelessError).toBeInstanceOf(StreamableHTTPError);
    expect((statelessError as StreamableHTTPError).code).toBe(404);
    expect(stateless.requests.filter((r) => r.rpcMethod === 'initialize')).toHaveLength(1);
    expect(await connStateless.getClient()).toBe(statelessClient);
  });

  it('preserves cancellation, close, and server revocation during recovery', async () => {
    let initCount = 0;
    let releaseInit!: () => void;
    let initStarted!: () => void;
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    const initObserved = new Promise<void>((resolve) => {
      initStarted = resolve;
    });

    const remote = await startSyntheticStreamableHttpServer({
      listChanged: false,
      onInitialize: async () => {
        initCount += 1;
        if (initCount === 2) {
          initStarted();
          await initGate;
        }
      },
    });
    cleanup.push(() => remote.close());

    const conn = new AppConnection({ id: 'cancel-close', url: remote.url, transport: 'http' });
    cleanup.push(() => conn.close());
    await conn.getClient();
    remote.expireAllSessions();

    const abort1 = new AbortController();
    const cancelReason = new Error('caller-cancelled');
    const p1 = conn.resource('res://one', abort1.signal);
    const p2 = conn.resource('res://two');
    await initObserved;
    abort1.abort(cancelReason);
    await expect(p1).rejects.toBe(cancelReason);
    releaseInit();
    await expect(p2).resolves.toMatchObject({ result: { contents: [{ text: 'resource-v1' }] } });
    expect(initCount).toBe(2);

    const connClosed = new AppConnection({ id: 'close-mid-recovery', url: remote.url, transport: 'http' });
    await connClosed.getClient();
    let releaseClosedInit!: () => void;
    let closedInitStarted!: () => void;
    const closedInitGate = new Promise<void>((resolve) => {
      releaseClosedInit = resolve;
    });
    const closedInitObserved = new Promise<void>((resolve) => {
      closedInitStarted = resolve;
    });
    remote.state.onInitialize = async () => {
      closedInitStarted();
      await closedInitGate;
    };
    remote.expireAllSessions();
    const pendingClosed = connClosed.tools();
    await closedInitObserved;
    await connClosed.close();
    releaseClosedInit();
    await expect(pendingClosed).rejects.toThrow('MCP_APP_CONNECTION_CLOSED');
    await expect(connClosed.getClient()).rejects.toThrow('MCP_APP_CONNECTION_CLOSED');

    remote.state.onInitialize = undefined;
    const f = await createProxyFixture(remote.url, { id: 'custom_revoked' });
    const initsBeforeRevoke = remote.requests.filter((r) => r.rpcMethod === 'initialize').length;
    remote.expireAllSessions();
    f.changeConfig();
    await expect(f.client.listTools()).rejects.toThrow('MCP_APP_SERVER_CHANGED');
    expect(remote.requests.filter((r) => r.rpcMethod === 'initialize')).toHaveLength(initsBeforeRevoke);
  });

  it('retires a dead Streamable HTTP session when background GET SSE returns 404 without leaking retries', async () => {
    let getCount = 0;
    const server = http.createServer(async (req, res) => {
      const sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined;
      if (req.method === 'GET') {
        getCount += 1;
        res.writeHead(getCount === 1 ? 404 : 405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: unknown; method?: string };
      if (body.method === 'initialize') {
        const nextId = `sse-sess-${getCount + 1}`;
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': nextId }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'synthetic-sse-get', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: `tool_${sessionId}`, inputSchema: { type: 'object' } }] },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const conn = new AppConnection({ id: 'bg-get-404', url, transport: 'http' });
    cleanup.push(() => conn.close());
    const firstClient = await conn.getClient();
    await vi.waitFor(() => expect(getCount).toBe(1));
    await vi.waitFor(async () => {
      const nextTools = await conn.tools();
      expect(nextTools[0]?.name).toBe('tool_sse-sess-2');
    });
    expect(await conn.getClient()).not.toBe(firstClient);
  });

  it('refreshes Antigravity describe_tool after background GET SSE 404 and after a failed initial recovery', async () => {
    const longDesc = (label: string) => `${label}: ${'detail '.repeat(80)}`;
    const makeTools = (version: string): Tool[] =>
      Array.from({ length: 8 }, (_, index) => ({
        name: `tool_${index}`,
        description: longDesc(`${version}-tool-${index}`),
        inputSchema: {
          type: 'object' as const,
          properties: { value: { type: 'string' }, tag: { type: 'string' } },
          required: version === 'v1' ? ['value'] : ['value', 'tag'],
        },
      }));

    let getCount = 0;
    let initSeq = 0;
    let currentTools = makeTools('v1');
    let failInitStatus: number | undefined;
    let releaseBgGet!: () => void;
    const bgGetGate = new Promise<void>((resolve) => { releaseBgGet = resolve; });
    const activeSessions = new Set<string>();
    const server = http.createServer(async (req, res) => {
      const sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined;
      if (req.method === 'GET') {
        getCount += 1;
        if (getCount === 1) {
          await bgGetGate;
          activeSessions.clear();
          currentTools = makeTools('v2');
          res.writeHead(404).end('Session expired');
          return;
        }
        res.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: unknown; method?: string };
      if (body.method === 'initialize') {
        if (failInitStatus !== undefined) {
          res.writeHead(failInitStatus).end('Unavailable');
          return;
        }
        const issued = `edge-sess-${++initSeq}`;
        activeSessions.add(issued);
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': issued }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: { listChanged: true } },
              serverInfo: { name: 'synthetic-edge', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (!sessionId || !activeSessions.has(sessionId)) {
        res.writeHead(404, { 'content-type': 'application/json' }).end(
          JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }),
        );
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: currentTools } }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: `ok@${sessionId}` }] } }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const config = { id: 'custom_edge_cache', name: 'Synthetic Edge Cache', url, transport: 'http' as const };
    const owner = {};
    const host = new McpAppsHost({
      localPluginEnvironment: () => undefined,
      owner: () => owner,
      config: (serverId) => (serverId === config.id ? config : undefined),
      readCard: async () => { throw new Error('No App'); },
      writeCard: async () => {},
      authorizeTool: async () => {},
      sendMessage: async () => {},
    });
    setMcpAppsHost(host);
    registerAppServer(config.id, () => config);
    const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const siblingFactories = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`sib_${index}`, () => new McpServer({ name: `sib_${index}`, version: '1.0.0' })]),
    );
    const bridge = await startCodexHttpBridge({
      logger: log,
      appServerNames: [config.id],
      serverFactories: {
        ...siblingFactories,
        [config.id]: () =>
          createAppServerProxy(() => config, { agentKind: 'pi', sessionId: 'acp-edge-1', workingDir: '' }),
      },
    });
    cleanup.push(() => bridge.shutdown(), () => host.reset());

    const sessionCtx = { agentKind: 'pi' as const, sessionId: 'acp-edge-1', sessionInstanceId: 'inst-edge-1', workingDir: '' };
    bridge.registerSessionCtx(sessionCtx.sessionId, sessionCtx);
    bridge.registerSessionToken(sessionCtx.sessionId, 'edge-token');

    const agyClient = new Client({ name: 'antigravity-client', version: '1.0.0' });
    await agyClient.connect(
      new StreamableHTTPClientTransport(
        new URL(withMcpRouteIdentity(bridge.url(config.id), { sessionId: sessionCtx.sessionId, sessionInstanceId: sessionCtx.sessionInstanceId })),
        { requestInit: { headers: { Authorization: 'Bearer edge-token' } } },
      ),
    );
    cleanup.push(() => agyClient.close());

    expect((await agyClient.listTools()).tools.map((t) => t.name)).toEqual(['describe_tool', 'run_tool']);
    const descV1 = await agyClient.callTool({ name: 'describe_tool', arguments: { name: 'tool_0' } });
    expect(JSON.parse((descV1.content as [{ text: string }])[0].text).inputSchema.required).toEqual(['value']);
    releaseBgGet();
    await vi.waitFor(() => expect(getCount).toBe(1));

    await vi.waitFor(async () => {
      const desc = await agyClient.callTool({ name: 'describe_tool', arguments: { name: 'tool_0' } });
      expect(JSON.parse((desc.content as [{ text: string }])[0].text).inputSchema.required).toEqual(['value', 'tag']);
    });

    activeSessions.clear();
    currentTools = makeTools('v3');
    currentTools[0] = {
      ...currentTools[0]!,
      inputSchema: { type: 'object', properties: { v3Only: { type: 'string' } }, required: ['v3Only'] },
    };
    failInitStatus = 503;
    await expect(
      agyClient.callTool({ name: 'run_tool', arguments: { name: 'tool_0', arguments: { value: 'a', tag: 'b' } } }),
    ).rejects.toThrow();

    failInitStatus = undefined;
    expect(
      await agyClient.callTool({ name: 'run_tool', arguments: { name: 'tool_0', arguments: { v3Only: 'ok' } } }),
    ).toMatchObject({ content: [{ type: 'text', text: 'ok@edge-sess-3' }] });

    const descV3 = await agyClient.callTool({ name: 'describe_tool', arguments: { name: 'tool_0' } });
    expect(JSON.parse((descV3.content as [{ text: string }])[0].text).inputSchema.required).toEqual(['v3Only']);
  });

  it('never executes a cancelled run_tool after catalog refresh and fails closed when catalog stays stale after bounded retries', async () => {
    const longDesc = (label: string) => `${label}: ${'detail '.repeat(80)}`;
    const tools: Tool[] = Array.from({ length: 8 }, (_, index) => ({
      name: `tool_${index}`,
      description: longDesc(`tool-${index}`),
      inputSchema: { type: 'object' as const, properties: { key: { type: 'string' } } },
    }));

    let blockRefreshList = false;
    let releaseRefreshList!: () => void;
    let refreshListObserved!: () => void;
    const refreshListGate = new Promise<void>((resolve) => { releaseRefreshList = resolve; });
    const refreshListStarted = new Promise<void>((resolve) => { refreshListObserved = resolve; });
    let listCallCount = 0;

    const remote = await startSyntheticStreamableHttpServer({
      listChanged: true,
      tools,
      onPost: async ({ rpcMethod }) => {
        if (rpcMethod === 'tools/list') {
          listCallCount += 1;
          if (blockRefreshList) {
            refreshListObserved();
            await refreshListGate;
          }
        }
        return false;
      },
    });
    cleanup.push(() => remote.close());

    const config = { id: 'custom_cancel_catalog', name: 'Synthetic Cancel Catalog', url: remote.url, transport: 'http' as const };
    const owner = {};
    const host = new McpAppsHost({
      localPluginEnvironment: () => undefined,
      owner: () => owner,
      config: (serverId) => (serverId === config.id ? config : undefined),
      readCard: async () => { throw new Error('No App'); },
      writeCard: async () => {},
      authorizeTool: async () => {},
      sendMessage: async () => {},
    });
    setMcpAppsHost(host);
    registerAppServer(config.id, () => config);
    const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const siblingFactories = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`csib_${index}`, () => new McpServer({ name: `csib_${index}`, version: '1.0.0' })]),
    );
    let capturedConnection: AppConnection | undefined;
    const captureConnection = (conn: AppConnection) => {
      if (conn.config.id === config.id) capturedConnection = conn;
    };
    const origListen = AppConnection.prototype.listen;
    vi.spyOn(AppConnection.prototype, 'listen').mockImplementation(function (this: AppConnection, listener) {
      captureConnection(this);
      return origListen.call(this, listener);
    });
    const bridge = await startCodexHttpBridge({
      logger: log,
      appServerNames: [config.id],
      serverFactories: {
        ...siblingFactories,
        [config.id]: () =>
          createAppServerProxy(() => config, { agentKind: 'pi', sessionId: 'acp-cancel-1', workingDir: '' }),
      },
    });
    cleanup.push(() => bridge.shutdown(), () => host.reset());

    const sessionCtx = { agentKind: 'pi' as const, sessionId: 'acp-cancel-1', sessionInstanceId: 'inst-cancel-1', workingDir: '' };
    bridge.registerSessionCtx(sessionCtx.sessionId, sessionCtx);
    bridge.registerSessionToken(sessionCtx.sessionId, 'cancel-token');

    let resolveCancelDelivered!: () => void;
    const cancelDelivered = new Promise<void>((resolve) => { resolveCancelDelivered = resolve; });
    const bridgeUrl = withMcpRouteIdentity(bridge.url(config.id), { sessionId: sessionCtx.sessionId, sessionInstanceId: sessionCtx.sessionInstanceId });
    const agyTransport = new StreamableHTTPClientTransport(
      new URL(bridgeUrl),
      {
        requestInit: { headers: { Authorization: 'Bearer cancel-token' } },
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          if (typeof init?.body === 'string' && init.body.includes('"notifications/cancelled"')) {
            resolveCancelDelivered();
          }
          return response;
        },
      },
    );
    const agyClient = new Client({ name: 'antigravity-client', version: '1.0.0' });
    await agyClient.connect(agyTransport);
    cleanup.push(() => agyClient.close());

    expect((await agyClient.listTools()).tools.map((t) => t.name)).toEqual(['describe_tool', 'run_tool']);
    expect(capturedConnection).toBeDefined();

    remote.expireAllSessions();
    await expect(
      agyClient.callTool({ name: 'run_tool', arguments: { name: 'tool_0', arguments: { key: 'trigger' } } }),
    ).rejects.toThrow();
    expect(remote.toolExecutions).toHaveLength(0);

    blockRefreshList = true;
    const abort = new AbortController();
    const cancelledRun = agyClient.callTool(
      { name: 'run_tool', arguments: { name: 'tool_0', arguments: { key: 'must-not-run' } } },
      CallToolResultSchema,
      { signal: abort.signal },
    );
    await refreshListStarted;
    abort.abort(new Error('user-cancelled-during-refresh'));
    await expect(cancelledRun).rejects.toThrow();
    await cancelDelivered;
    releaseRefreshList();
    await expect(
      agyClient.callTool({ name: 'describe_tool', arguments: { name: 'tool_0' } }),
    ).resolves.toMatchObject({ content: [{ type: 'text' }] });
    expect(remote.toolExecutions).toHaveLength(0);

    const internalConn = capturedConnection as unknown as {
      invalidateTools(): void;
      listeners: Set<(message: { method: string }) => void>;
    };
    const emitListChanged = () => {
      internalConn.invalidateTools();
      for (const listener of internalConn.listeners) listener({ method: 'notifications/tools/list_changed' });
    };

    let releaseDisconnectRefresh!: () => void;
    let disconnectRefreshObserved!: () => void;
    let disconnectCloseObserved!: () => void;
    const disconnectRefreshGate = new Promise<void>((resolve) => { releaseDisconnectRefresh = resolve; });
    const disconnectRefreshStarted = new Promise<void>((resolve) => { disconnectRefreshObserved = resolve; });
    const disconnectClosed = new Promise<void>((resolve) => { disconnectCloseObserved = resolve; });
    const origServerEmit = http.Server.prototype.emit;
    const serverEmitSpy = vi
      .spyOn(http.Server.prototype, 'emit')
      .mockImplementation(function (this: http.Server, event: string | symbol, ...args: unknown[]) {
        if (event === 'request') {
          const [req, res] = args as [http.IncomingMessage, http.ServerResponse];
          if (req.headers['x-test-disconnect'] === '1') {
            res.once('close', disconnectCloseObserved);
          }
        }
        return origServerEmit.apply(this, [event, ...args]);
      });
    cleanup.push(async () => { serverEmitSpy.mockRestore(); });
    remote.state.onPost = async ({ rpcMethod }) => {
      if (rpcMethod === 'tools/list') {
        listCallCount += 1;
        disconnectRefreshObserved();
        await disconnectRefreshGate;
      }
      return false;
    };
    emitListChanged();
    const httpAbort = new AbortController();
    const abortedPost = fetch(bridgeUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer cancel-token',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': agyTransport.sessionId!,
        'x-test-disconnect': '1',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'raw-disconnect-call',
        method: 'tools/call',
        params: { name: 'run_tool', arguments: { name: 'tool_0', arguments: { key: 'must-not-run-on-disconnect' } } },
      }),
      signal: httpAbort.signal,
    }).then((res) => res.text());
    await disconnectRefreshStarted;
    httpAbort.abort();
    await expect(abortedPost).rejects.toThrow();
    await disconnectClosed;
    releaseDisconnectRefresh();
    await Promise.resolve();
    await Promise.resolve();

    remote.state.onPost = async ({ rpcMethod }) => {
      if (rpcMethod === 'tools/list') {
        listCallCount += 1;
      }
      return false;
    };
    const afterCancel = await agyClient.callTool({ name: 'run_tool', arguments: { name: 'tool_0', arguments: { key: 'after-cancel' } } });
    expect(afterCancel).toMatchObject({ content: [{ type: 'text', text: 'tool_0@sess-2' }] });
    expect(remote.toolExecutions).toEqual([
      { name: 'tool_0', sessionId: 'sess-2', args: { key: 'after-cancel' } },
    ]);

    const countBeforeChurn = listCallCount;
    emitListChanged();
    remote.state.onPost = async ({ rpcMethod }) => {
      if (rpcMethod === 'tools/list') {
        listCallCount += 1;
        emitListChanged();
      }
      return false;
    };
    await expect(
      agyClient.callTool({ name: 'run_tool', arguments: { name: 'tool_0', arguments: { key: 'stale-churn' } } }),
    ).rejects.toThrow(/Failed to refresh tool catalog|Tool catalog changed/);
    expect(listCallCount - countBeforeChurn).toBe(2);
    expect(remote.toolExecutions).toHaveLength(1);
  });
});
