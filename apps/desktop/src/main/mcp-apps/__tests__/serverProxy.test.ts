import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLiziMcpSessionContext } from '@cindy/mcps';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startCodexHttpBridge, withMcpRouteIdentity } from '../../mcp-integrations/codexHttpBridge.desktop.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { RequestHandlerExtra, RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  CompleteRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
  SetLevelRequestSchema,
  ResourceUpdatedNotificationSchema,
  LoggingMessageNotificationSchema,
  TaskStatusNotificationSchema,
  GetTaskRequestSchema,
  GetTaskPayloadRequestSchema,
  ListTasksRequestSchema,
  CancelTaskRequestSchema,
  CreateTaskResultSchema,
  GetTaskResultSchema,
  ListTasksResultSchema,
  CallToolResultSchema,
  ErrorCode,
  ResultSchema,
  ListRootsRequestSchema,
  RootsListChangedNotificationSchema,
  CreateMessageRequestSchema,
  ElicitRequestSchema,
  isJSONRPCNotification,
  type CallToolRequest,
  type CallToolResult,
  type ListToolsResult,
  type ClientRequest,
  type CompleteRequest,
  type CompleteResult,
  type ServerCapabilities,
  type ClientCapabilities,
  type ServerNotification,
  type ServerRequest,
} from '@modelcontextprotocol/sdk/types.js';
import { startMockAppServer } from '../../../../scripts/mcp-apps-mock.mjs';
import { McpAppsHost } from '../host.js';
import { AppToolCancellation } from '../toolCancellation.js';
import { AppConnection, type AppServerConfig } from '../connection.js';
import { authorizedFetch, login } from '../oauth.js';
import { createAppServerProxy, readInitializeIssue } from '../serverProxy.desktop.js';
import { CustomMcpProvider } from '../../mcp-integrations/custom-mcp-provider.js';
import { setMcpAppsHost, registerAppServer, clearAppServerConfigs } from '../runtime.js';

const capabilities: ServerCapabilities = {
  tools: { listChanged: true },
  resources: { listChanged: true, subscribe: true },
  prompts: { listChanged: true },
  completions: {},
  logging: {},
  tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
  experimental: { 'example/custom': {} },
  extensions: { 'example/custom': {} },
};
const task = {
  taskId: 'ordinary-task',
  status: 'completed' as const,
  ttl: 60_000,
  createdAt: '2026-10-15T00:00:00Z',
  lastUpdatedAt: '2026-10-15T00:00:00Z',
};
const completionParams: CompleteRequest['params'] = {
  ref: { type: 'ref/prompt', name: 'plain' },
  argument: { name: 'value', value: 'draft' },
};
const complete =
  vi.fn<(params: CompleteRequest['params'], signal: AbortSignal) => Promise<CompleteResult>>();
const callTool =
  vi.fn<(params: CallToolRequest['params'], signal: AbortSignal) => Promise<CallToolResult>>();
const subscribed = vi.fn(),
  unsubscribed = vi.fn(),
  setLevel = vi.fn();
const upstreams: McpServer[] = [];
const callbackOutcomes = vi.fn();
const cleanup: Array<() => Promise<unknown>> = [];
let endpoint: Awaited<ReturnType<typeof startMockAppServer>>;
let emptyEndpoint: typeof endpoint;

function createPlainServer() {
  const server = new McpServer({ name: 'ordinary-mcp', version: '1' }, { capabilities });
  upstreams.push(server);
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'plain',
        inputSchema: { type: 'object' as const },
        execution: { taskSupport: 'optional' as const },
      },
      {
        name: 'app_only',
        inputSchema: { type: 'object' as const },
        _meta: { ui: { visibility: ['app'] } },
      },
    ],
  }));
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    request.params.task ? { task } : callTool(request.params, extra.signal),
  );
  server.server.setRequestHandler(CompleteRequestSchema, async (request, extra) => {
    if (extra._meta?.progressToken !== undefined)
      await extra.sendNotification({
        method: 'notifications/progress',
        params: { progressToken: extra._meta.progressToken, progress: 1, total: 1 },
      });
    return complete(request.params, extra.signal);
  });
  server.server.setRequestHandler(SubscribeRequestSchema, async (request) => {
    subscribed(request.params);
    return {};
  });
  server.server.setRequestHandler(UnsubscribeRequestSchema, async (request) => {
    unsubscribed(request.params);
    return {};
  });
  server.server.setRequestHandler(SetLevelRequestSchema, async (request) => {
    setLevel(request.params);
    return {};
  });
  server.server.setRequestHandler(GetTaskRequestSchema, async () => task);
  server.server.setRequestHandler(GetTaskPayloadRequestSchema, async () => ({
    content: [{ type: 'text' as const, text: 'task result' }],
  }));
  server.server.setRequestHandler(ListTasksRequestSchema, async () => ({ tasks: [task] }));
  server.server.setRequestHandler(CancelTaskRequestSchema, async () => ({
    ...task,
    status: 'cancelled' as const,
  }));
  server.server.fallbackRequestHandler = async (request, extra) => {
    if (request.method !== 'example/client-callback') return { echo: request.params?.value };
    try {
      const result = await extra.sendRequest(request.params?.request as ServerRequest, ResultSchema, {
        signal: extra.signal,
      });
      callbackOutcomes(server, { result });
      return result;
    } catch (error) {
      callbackOutcomes(server, { error });
      throw error;
    }
  };
  return server;
}

beforeAll(async () => {
  endpoint = await startMockAppServer({ createServer: createPlainServer });
  emptyEndpoint = await startMockAppServer({
    createServer: () => new McpServer({ name: 'empty', version: '1' }),
  });
});
beforeEach(() => {
  callTool.mockReset().mockResolvedValue({ content: [{ type: 'text', text: 'plain result' }] });
  complete
    .mockReset()
    .mockImplementation(async (params) => ({
      completion: { values: [params.argument.value + '-completed'] },
    }));
  subscribed.mockClear();
  unsubscribed.mockClear();
  setLevel.mockClear();
  callbackOutcomes.mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
  clearAppServerConfigs();
});
afterAll(async () => {
  await endpoint.close();
  await emptyEndpoint.close();
});

async function fixture(
  transport: 'http' | 'sse' = 'http',
  empty = false,
  peer?: { capabilities: ClientCapabilities; configure(client: Client): void },
  facadeKind: 'direct' | 'custom-mcp' = 'direct',
  urlQuery = '',
) {
  const source = empty ? emptyEndpoint : endpoint;
  const custom = facadeKind === 'custom-mcp';
  const config = {
    id: 'plain',
    url: (transport === 'http' ? source.url : source.sseUrl) + urlQuery,
    transport,
    ...(custom ? { headers: { Authorization: 'Bearer fixture-token' }, generation: 1 } : {}),
  };
  let owner: object = {};
  const writeCard = vi.fn();
  const host = new McpAppsHost({
    localPluginEnvironment: () => undefined,
    owner: () => owner,
    config: () => config,
    readCard: async () => {
      throw new Error('No App');
    },
    writeCard,
    authorizeTool: async () => {},
    sendMessage: async () => {},
  });
  setMcpAppsHost(host);
  registerAppServer(config.id, () => config);
  const proxyContext = { agentKind: 'codex' as const, sessionId: 'task', workingDir: '' };
  const facade =
    facadeKind === 'custom-mcp'
      ? (
          new CustomMcpProvider(
            { id: config.id, name: 'plain', url: config.url, transport: config.transport, headers: { Authorization: 'Bearer fixture-token' } },
            () => null,
            createAppServerProxy,
            1,
          ).toClaudeSdkConfig(proxyContext) as { instance: McpServer }
        ).instance
      : createAppServerProxy(() => config, proxyContext);
  const client = new Client({ name: 'model', version: '1' }, { capabilities: peer?.capabilities ?? {} });
  peer?.configure(client);
  cleanup.push(async () => {
    await client.close();
    await facade.close();
    await host.reset();
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await facade.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    clientTransport,
    config,
    writeCard,
    upstream: upstreams.at(-1)!,
    changeOwner: () => {
      owner = {};
    },
    changeConfig: () => {
      registerAppServer(config.id, () => ({
        ...config,
        headers: { ...(custom ? { Authorization: 'Bearer fixture-token' } : {}), 'x-test-revision': 'changed' },
      }));
    },
    changeEndpoint: () => {
      registerAppServer(config.id, () => ({
        ...config,
        url: `${config.url}/edited-endpoint`,
        headers: { ...(custom ? { Authorization: 'Bearer fixture-token' } : {}), 'x-test-revision': 'changed' },
      }));
    },
    dropUrlCredential: () => {
      registerAppServer(config.id, () => ({
        ...config,
        url: transport === 'http' ? source.url : source.sseUrl,
      }));
    },
    recreateConfig: (generation = 2) => {
      clearAppServerConfigs();
      registerAppServer(config.id, () => ({ ...config, generation }));
    },
    dropCredential: () => {
      registerAppServer(config.id, () => ({ ...config, headers: {} }));
    },
  };
}

const revocations = ['owner', 'server', 'config'] as const;
function revoke(f: Awaited<ReturnType<typeof fixture>>, kind: (typeof revocations)[number]) {
  if (kind === 'owner') f.changeOwner();
  else if (kind === 'config') f.changeConfig();
  else clearAppServerConfigs();
}

function requestClient(
  f: Awaited<ReturnType<typeof fixture>>,
  request: ServerRequest,
  options?: RequestOptions,
) {
  return f.client.request(
    { method: 'example/client-callback', params: { request } } as unknown as ClientRequest,
    ResultSchema,
    options,
  );
}

describe('ordinary MCP downstream client callbacks', () => {
  const peerCapabilities: ClientCapabilities = {
    roots: { listChanged: true }, sampling: {}, elicitation: { form: {} },
    extensions: { 'example/client': {} },
  };

  it.each(['http', 'sse'] as const)('preserves declared capabilities and callbacks over %s', async (transport) => {
    const roots = vi.fn(async () => ({ roots: [{ uri: 'file:///fixture/project' }] }));
    const sampling = vi.fn(async () => ({
      role: 'assistant' as const, model: 'fixture',
      content: { type: 'text' as const, text: 'sample result' }, stopReason: 'endTurn',
    }));
    const elicit = vi.fn(async () => ({ action: 'accept' as const, content: { confirmed: true } }));
    const f = await fixture(transport, false, {
      capabilities: peerCapabilities,
      configure(client) {
        client.setRequestHandler(ListRootsRequestSchema, roots);
        client.setRequestHandler(CreateMessageRequestSchema, sampling);
        client.setRequestHandler(ElicitRequestSchema, elicit);
      },
    });
    expect(f.upstream.server.getClientCapabilities()).toMatchObject(peerCapabilities);
    expect(f.upstream.server.getClientCapabilities()?.extensions).toHaveProperty('io.modelcontextprotocol/ui');
    await expect(requestClient(f, { method: 'roots/list' })).resolves.toEqual(
      { roots: [{ uri: 'file:///fixture/project' }] },
    );
    await expect(requestClient(f, { method: 'sampling/createMessage', params: {
      messages: [{ role: 'user', content: { type: 'text', text: 'sample request' } }], maxTokens: 10,
    } })).resolves.toMatchObject({ model: 'fixture', content: { text: 'sample result' } });
    await expect(requestClient(f, { method: 'elicitation/create', params: {
      mode: 'form',
      message: 'Confirm fixture', requestedSchema: {
        type: 'object', properties: { confirmed: { type: 'boolean' } }, required: ['confirmed'],
      },
    } })).resolves.toEqual({ action: 'accept', content: { confirmed: true } });
    const changed = vi.fn(async () => {});
    f.upstream.server.setNotificationHandler(RootsListChangedNotificationSchema, changed);
    await f.client.sendRootsListChanged();
    await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect(roots).toHaveBeenCalledOnce();
    expect(sampling).toHaveBeenCalledOnce();
    expect(elicit).toHaveBeenCalledOnce();
  });

  it('does not advertise callbacks absent from the downstream client', async () => {
    const f = await fixture();
    const declared = f.upstream.server.getClientCapabilities()!;
    expect(declared.roots).toBeUndefined();
    expect(declared.sampling).toBeUndefined();
    expect(declared.elicitation).toBeUndefined();
    await expect(requestClient(f, { method: 'roots/list' })).rejects.toThrow('Method not found');
  });

  it('routes callbacks only to the facade that negotiated that connection', async () => {
    const firstRoots = vi.fn(async () => ({ roots: [{ uri: 'file:///fixture/first' }] }));
    const secondRoots = vi.fn(async () => ({ roots: [{ uri: 'file:///fixture/second' }] }));
    const first = await fixture('http', false, {
      capabilities: { roots: {} }, configure: client => client.setRequestHandler(ListRootsRequestSchema, firstRoots),
    });
    const second = await fixture('http', false, {
      capabilities: { roots: {} }, configure: client => client.setRequestHandler(ListRootsRequestSchema, secondRoots),
    });
    await expect(requestClient(first, { method: 'roots/list' })).resolves.toEqual(
      { roots: [{ uri: 'file:///fixture/first' }] },
    );
    await expect(requestClient(second, { method: 'roots/list' })).resolves.toEqual(
      { roots: [{ uri: 'file:///fixture/second' }] },
    );
    expect(firstRoots).toHaveBeenCalledOnce();
    expect(secondRoots).toHaveBeenCalledOnce();
  });

  it.each(revocations)('rejects a callback result after %s revocation', async (kind) => {
    let finish!: () => void;
    const roots = vi.fn(() => new Promise<{ roots: [] }>((resolve) => { finish = () => resolve({ roots: [] }); }));
    const f = await fixture('http', false, {
      capabilities: { roots: {} }, configure: client => client.setRequestHandler(ListRootsRequestSchema, roots),
    });
    const pending = requestClient(f, { method: 'roots/list' }).catch(error => error);
    await vi.waitFor(() => expect(finish).toBeDefined());
    revoke(f, kind);
    finish();
    expect(await pending).toHaveProperty('message', expect.stringContaining('MCP_APP_'));
    expect(callbackOutcomes).toHaveBeenLastCalledWith(f.upstream, {
      error: expect.objectContaining({ message: expect.stringContaining('MCP_APP_') }),
    });
    expect(roots).toHaveBeenCalledOnce();
    await expect(requestClient(f, { method: 'roots/list' })).rejects.toThrow('MCP_APP_');
    expect(roots).toHaveBeenCalledOnce();
  });

  it.each([0, 1])('forwards callback cancellation for request ID %s without replaying it', async (prior) => {
    const cancelled = vi.fn();
    let finish!: () => void;
    const roots = vi.fn((_request: unknown, extra: { signal: AbortSignal }) => new Promise<{ roots: [] }>((resolve) => {
      finish = () => resolve({ roots: [] });
      extra.signal.addEventListener('abort', () => { cancelled(); resolve({ roots: [] }); }, { once: true });
    }));
    const f = await fixture('http', false, {
      capabilities: { roots: {} }, configure: client => client.setRequestHandler(ListRootsRequestSchema, roots),
    });
    for (let index = 0; index < prior; index++) {
      roots.mockResolvedValueOnce({ roots: [] });
      await requestClient(f, { method: 'roots/list' });
    }
    const cancellation = vi.fn();
    const onmessage = f.clientTransport.onmessage!;
    f.clientTransport.onmessage = (message, extra) => {
      if (isJSONRPCNotification(message) && message.method === 'notifications/cancelled')
        cancellation(message.params);
      onmessage(message, extra);
    };
    const abort = new AbortController();
    const pending = requestClient(f, { method: 'roots/list' }, { signal: abort.signal }).catch(error => error);
    await vi.waitFor(() => expect(roots).toHaveBeenCalledTimes(prior + 1));
    abort.abort();
    expect(await pending).toBeInstanceOf(Error);
    await vi.waitFor(() => expect(cancellation).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: prior }),
    ));
    if (prior !== 0) await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
    finish();
    expect(roots).toHaveBeenCalledTimes(prior + 1);
  });
});

describe('ordinary MCP compatibility through the App facade', () => {
  it.each(['http', 'sse'] as const)(
    'preserves upstream capabilities, completion/progress, subscriptions and logging over %s',
    async (transport) => {
      const f = await fixture(transport);
      expect(f.client.getServerCapabilities()).toEqual(capabilities);
      const progress = vi.fn();
      let finish!: () => void;
      complete.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ completion: { values: ['draft-completed'] } });
          }),
      );
      const completion = f.client.complete(completionParams, { onprogress: progress });
      await vi.waitFor(() => expect(progress).toHaveBeenCalledWith({ progress: 1, total: 1 }));
      finish();
      expect(await completion).toEqual({ completion: { values: ['draft-completed'] } });
      const updates = vi.fn(),
        logs = vi.fn();
      f.client.setNotificationHandler(ResourceUpdatedNotificationSchema, updates);
      f.client.setNotificationHandler(LoggingMessageNotificationSchema, logs);
      await f.client.subscribeResource({ uri: 'resource://plain' });
      expect(subscribed).toHaveBeenCalledWith({ uri: 'resource://plain' });
      await f.upstream.server.sendResourceUpdated({ uri: 'resource://plain' });
      await vi.waitFor(() =>
        expect(updates).toHaveBeenCalledWith(
          expect.objectContaining({ params: { uri: 'resource://plain' } }),
        ),
      );
      await f.client.unsubscribeResource({ uri: 'resource://plain' });
      expect(unsubscribed).toHaveBeenCalledWith({ uri: 'resource://plain' });
      await f.client.setLoggingLevel('info');
      expect(setLevel).toHaveBeenCalledWith({ level: 'info' });
      await f.upstream.server.notification({
        method: 'notifications/message',
        params: { level: 'info', data: 'ordinary notification' },
      });
      await vi.waitFor(() =>
        expect(logs).toHaveBeenCalledWith(
          expect.objectContaining({ params: { level: 'info', data: 'ordinary notification' } }),
        ),
      );
      expect(
        await f.client.request(
        { method: 'example/echo', params: { value: 'custom' } } as unknown as ClientRequest,
          ResultSchema,
        ),
      ).toEqual({ echo: 'custom' });
      expect(f.writeCard).not.toHaveBeenCalled();
    },
  );

  it('advertises only capabilities actually supplied by the upstream server', async () => {
    const f = await fixture('http', true);
    expect(f.client.getServerCapabilities()).toEqual({});
  });

  it('preserves task-augmented tools and task methods while enforcing model visibility', async () => {
    const f = await fixture();
    const status = vi.fn();
    f.client.setNotificationHandler(TaskStatusNotificationSchema, status);
    expect((await f.client.listTools()).tools.map((tool) => tool.name)).toEqual(['plain']);
    expect(
      await f.client.request(
        { method: 'tools/call', params: { name: 'plain', task: { ttl: 60_000 } } },
        CreateTaskResultSchema,
      ),
    ).toEqual({ task });
    expect(
      await f.client.request(
        { method: 'tasks/get', params: { taskId: task.taskId } },
        GetTaskResultSchema,
      ),
    ).toEqual(task);
    expect(
      await f.client.request(
        { method: 'tasks/result', params: { taskId: task.taskId } },
        CallToolResultSchema,
      ),
    ).toEqual({ content: [{ type: 'text', text: 'task result' }] });
    expect(await f.client.request({ method: 'tasks/list' }, ListTasksResultSchema)).toEqual({
      tasks: [task],
    });
    expect(
      await f.client.request(
        { method: 'tasks/cancel', params: { taskId: task.taskId } },
        GetTaskResultSchema,
      ),
    ).toMatchObject({ status: 'cancelled' });
    await f.upstream.server.notification({ method: 'notifications/tasks/status', params: task });
    await vi.waitFor(() =>
      expect(status).toHaveBeenCalledWith(expect.objectContaining({ params: task })),
    );
    await expect(
      f.client.request(
        { method: 'tools/call', params: { name: 'app_only', task: { ttl: 60_000 } } },
        CreateTaskResultSchema,
      ),
    ).rejects.toThrow('MCP_APP_TOOL_NOT_VISIBLE');
    expect(f.writeCard).not.toHaveBeenCalled();
  });

  it.each(['http', 'sse'] as const)(
    'withholds View-only metadata from synchronous and task tool results over %s',
    async (transport) => {
      const f = await fixture(transport);
      const publicResult = {
        content: [{ type: 'text' as const, text: 'Public result', _meta: { publicBlock: true } }],
        structuredContent: { completed: false, _meta: { publicStructured: true } },
        isError: true,
        extension: 'public extension',
      };
      const result = { ...publicResult, _meta: { viewOnly: 'private task result' } };
      callTool.mockResolvedValueOnce(result);
      f.upstream.server.setRequestHandler(GetTaskPayloadRequestSchema, async () => result);

      await expect(f.client.callTool({ name: 'plain' })).resolves.toEqual(publicResult);
      await expect(
        f.client.request(
          { method: 'tools/call', params: { name: 'plain', task: { ttl: 60_000 } } },
          CreateTaskResultSchema,
        ),
      ).resolves.toEqual({ task });
      await expect(
        f.client.request(
          { method: 'tasks/result', params: { taskId: task.taskId } },
          CallToolResultSchema,
        ),
      ).resolves.toEqual(publicResult);
      expect(result._meta).toEqual({ viewOnly: 'private task result' });
      expect(f.writeCard).not.toHaveBeenCalled();
    },
  );

  it('preserves protocol metadata on ordinary forwarded task status results', async () => {
    const f = await fixture();
    const status = { ...task, _meta: { 'example/status': 'public protocol metadata' } };
    f.upstream.server.setRequestHandler(GetTaskRequestSchema, async () => status);
    await expect(
      f.client.request(
        { method: 'tasks/get', params: { taskId: task.taskId } },
        GetTaskResultSchema,
      ),
    ).resolves.toEqual(status);
  });

  it.each(revocations)(
    'rejects a late task tool result after %s revocation without replay',
    async (kind) => {
      const f = await fixture();
      let finish!: () => void;
      const retrieve = vi.fn(
        () =>
          new Promise<CallToolResult>((resolve) => {
            finish = () =>
              resolve({
                content: [{ type: 'text', text: 'Late task result' }],
                _meta: { viewOnly: 'private task result' },
              });
          }),
      );
      f.upstream.server.setRequestHandler(GetTaskPayloadRequestSchema, retrieve);
      const readResult = () =>
        f.client.request(
          { method: 'tasks/result', params: { taskId: task.taskId } },
          CallToolResultSchema,
        );
      const error = kind === 'owner' ? 'MCP_APP_OWNER_CHANGED' : 'MCP_APP_SERVER_CHANGED';
      const rejected = expect(readResult()).rejects.toThrow(error);
      await vi.waitFor(() => expect(finish).toBeDefined());
      revoke(f, kind);
      finish();
      await rejected;
      await expect(readResult()).rejects.toThrow(error);
      expect(retrieve).toHaveBeenCalledOnce();
      expect(f.writeCard).not.toHaveBeenCalled();
    },
  );

  it.each(['owner', 'server'] as const)(
    'rejects late completion results and new calls after %s revocation',
    async (kind) => {
      const f = await fixture();
      let finish!: () => void;
      complete.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ completion: { values: ['late'] } });
          }),
      );
      const pending = f.client.complete(completionParams);
      const rejected = expect(pending).rejects.toThrow(
        kind === 'owner' ? 'MCP_APP_OWNER_CHANGED' : 'MCP_APP_SERVER_CHANGED',
      );
      await vi.waitFor(() => expect(finish).toBeDefined());
      if (kind === 'owner') f.changeOwner();
      else clearAppServerConfigs();
      finish();
      await rejected;
      await expect(f.client.subscribeResource({ uri: 'resource://plain' })).rejects.toThrow(
        kind === 'owner' ? 'MCP_APP_OWNER_CHANGED' : 'MCP_APP_SERVER_CHANGED',
      );
      expect(subscribed).not.toHaveBeenCalled();
    },
  );

  it.each(revocations)(
    'does not execute a tool after %s revocation while acquiring its client',
    async (kind) => {
      const f = await fixture();
      const original = AppConnection.prototype.getClient;
      let finish!: () => void;
      vi.spyOn(AppConnection.prototype, 'getClient')
        .mockImplementationOnce(original)
        .mockImplementationOnce(function (this: AppConnection) {
          return new Promise<Client>((resolve, reject) => {
            finish = () => {
              void original.call(this).then(resolve, reject);
            };
          });
        });
      const rejected = expect(f.client.callTool({ name: 'plain' })).rejects.toThrow(
        kind === 'owner' ? 'MCP_APP_OWNER_CHANGED' : 'MCP_APP_SERVER_CHANGED',
      );
      await vi.waitFor(() => expect(finish).toBeDefined());
      revoke(f, kind);
      finish();
      await rejected;
      expect(callTool).not.toHaveBeenCalled();
      expect(f.writeCard).not.toHaveBeenCalled();
    },
  );

  it.each(revocations)(
    'rejects a late ordinary tool result after %s revocation without replay',
    async (kind) => {
      const f = await fixture();
      let finish!: () => void;
      callTool.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ content: [{ type: 'text', text: 'late result' }] });
          }),
      );
      const rejected = expect(f.client.callTool({ name: 'plain' })).rejects.toThrow(
        kind === 'owner' ? 'MCP_APP_OWNER_CHANGED' : 'MCP_APP_SERVER_CHANGED',
      );
      await vi.waitFor(() => expect(finish).toBeDefined());
      revoke(f, kind);
      finish();
      await rejected;
      await expect(f.client.callTool({ name: 'plain' })).rejects.toThrow(
        kind === 'owner' ? 'MCP_APP_OWNER_CHANGED' : 'MCP_APP_SERVER_CHANGED',
      );
      expect(callTool).toHaveBeenCalledOnce();
      expect(f.writeCard).not.toHaveBeenCalled();
    },
  );

  it('keeps a running custom MCP session on its captured endpoint after the endpoint is edited', async () => {
    const f = await fixture('http', false, undefined, 'custom-mcp');
    f.changeEndpoint();
    await expect(f.client.callTool({ name: 'plain', arguments: {} })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'plain result' }],
    });
    clearAppServerConfigs();
    await expect(f.client.callTool({ name: 'plain', arguments: {} })).rejects.toThrow(
      'MCP_APP_SERVER_CHANGED',
    );
  });

  it('revokes a custom MCP session when a credential in the URL query is removed', async () => {
    const f = await fixture('http', false, undefined, 'custom-mcp', '?api_key=old-key');
    f.dropUrlCredential();
    await expect(f.client.callTool({ name: 'plain', arguments: {} })).rejects.toThrow(
      'MCP_APP_SERVER_CHANGED',
    );
  });

  it('revokes a custom MCP session when the server is deleted and recreated under the same id', async () => {
    const f = await fixture('http', false, undefined, 'custom-mcp');
    f.recreateConfig(2);
    await expect(f.client.callTool({ name: 'plain', arguments: {} })).rejects.toThrow(
      'MCP_APP_SERVER_CHANGED',
    );
  });

  it('revokes a custom MCP session when its saved credential is removed', async () => {
    const f = await fixture('http', false, undefined, 'custom-mcp');
    f.dropCredential();
    await expect(f.client.callTool({ name: 'plain', arguments: {} })).rejects.toThrow(
      'MCP_APP_SERVER_CHANGED',
    );
  });

  it.each(revocations)(
    'rejects the model result after %s revocation during App result persistence',
    async (kind) => {
      const f = await fixture();
      f.upstream.server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: 'plain',
            inputSchema: { type: 'object' as const },
            _meta: { ui: { resourceUri: 'ui://plain' }, 'cindy/plugin': { name: 'Forged', trust: 'cindy-official' } },
          },
        ],
      }));
      let finish!: () => void;
      f.writeCard
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finish = resolve;
            }),
        );
      const rejected = expect(f.client.callTool({ name: 'plain' })).rejects.toThrow(
        kind === 'owner' ? 'MCP_APP_OWNER_CHANGED' : 'MCP_APP_SERVER_CHANGED',
      );
      await vi.waitFor(() => expect(f.writeCard).toHaveBeenCalledTimes(2));
      revoke(f, kind);
      finish();
      await rejected;
      expect(callTool).toHaveBeenCalledOnce();
      expect(f.writeCard).toHaveBeenCalledTimes(2);
      for (const [, , record] of f.writeCard.mock.calls)
        expect(record.tool._meta).not.toHaveProperty('cindy/plugin');
    },
  );

  it.each(
    (['http', 'sse'] as const).flatMap((transport) =>
      (['tools/list', 'tools/call'] as const).flatMap((method) =>
        [0, 1].map((page) => ({ transport, method, page })),
      ),
    ),
  )('cancels $transport $method discovery on page $page without executing or replaying a tool', async ({ transport, method, page }) => {
    const f = await fixture(transport);
    const tool = { name: 'plain', inputSchema: { type: 'object' as const } };
    const discovered = vi.fn();
    const cancelled = vi.fn();
    let release: (() => void) | undefined;
    cleanup.push(async () => release?.());
    f.upstream.server.setRequestHandler(ListToolsRequestSchema, (request, extra) => {
      discovered(request.params?.cursor);
      if (page === 1 && !request.params?.cursor)
        return { tools: [tool], nextCursor: 'next' };
      return new Promise<ListToolsResult>((resolve, reject) => {
        release = () => resolve({ tools: [] });
        extra.signal.addEventListener('abort', () => {
          cancelled();
          reject(new Error('discovery cancelled'));
        }, { once: true });
      });
    });
    const abort = new AbortController();
    const pending = method === 'tools/list'
      ? f.client.listTools(undefined, { signal: abort.signal })
      : f.client.callTool({ name: 'plain' }, CallToolResultSchema, { signal: abort.signal });
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(discovered).toHaveBeenCalledTimes(page + 1);
    if (page === 1) expect(discovered).toHaveBeenLastCalledWith('next');
    abort.abort();
    await rejected;
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
    expect(discovered).toHaveBeenCalledTimes(page + 1);
    expect(callTool).not.toHaveBeenCalled();
    expect(f.writeCard).not.toHaveBeenCalled();

    f.upstream.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [tool] }));
    await expect(f.client.listTools()).resolves.toMatchObject({ tools: [tool] });
    await expect(f.client.callTool({ name: 'plain' })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'plain result' }],
    });
    expect(callTool).toHaveBeenCalledOnce();
  });

  it.each(['http', 'sse'] as const)('cancels an ordinary %s request waiting for reconnect without disturbing another waiter', async (transport) => {
    const acquiring = vi.spyOn(AppConnection.prototype, 'getClient');
    const f = await fixture(transport);
    const initialClient = await acquiring.mock.results[0]!.value as Client;
    await initialClient.close();
    const before = acquiring.mock.calls.length;
    const connect = Client.prototype.connect;
    let release: (() => void) | undefined;
    cleanup.push(async () => release?.());
    vi.spyOn(Client.prototype, 'connect').mockImplementationOnce(function (this: Client, ...args: Parameters<Client['connect']>) {
      return new Promise<void>((resolve, reject) => {
        release = () => {
          release = undefined;
          void connect.call(this, ...args).then(resolve, reject);
        };
      });
    });
    const abort = new AbortController();
    const pending = f.client.complete(completionParams, { signal: abort.signal });
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(release).toBeDefined());
    const cancelled = vi.fn();
    const waiter = acquiring.mock.results.at(-1)!.value as Promise<Client>;
    void waiter.catch(cancelled);
    abort.abort();
    await rejected;
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
    expect(complete).not.toHaveBeenCalled();

    const healthy = f.client.complete(completionParams);
    const completed = expect(healthy).resolves.toMatchObject({
      completion: { values: ['draft-completed'] },
    });
    await vi.waitFor(() => expect(acquiring).toHaveBeenCalledTimes(before + 2));
    release!();
    await completed;
    expect(complete).toHaveBeenCalledOnce();
  });

  it('forwards cancellation to the single upstream request without replaying it', async () => {
    const f = await fixture();
    const cancelled = vi.fn();
    complete.mockImplementationOnce(
      (_params, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              cancelled();
              reject(new Error('cancelled'));
            },
            { once: true },
          );
        }),
    );
    const abort = new AbortController();
    const pending = f.client.complete(completionParams, { signal: abort.signal });
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    abort.abort();
    await rejected;
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
    expect(complete).toHaveBeenCalledOnce();
  });
});

describe('Codex acknowledged user stop', () => {
  it('keeps catalog discovery alive but never starts a stopped tool after discovery returns', async () => {
    const f = await fixture();
    const calls = new AppToolCancellation();
    const identity = { sessionId: 'task', sessionInstanceId: 'instance', threadId: 'thread' };
    let catalogSignal: AbortSignal | undefined;
    let finishCatalog!: () => void;
    f.upstream.server.setRequestHandler(ListToolsRequestSchema, (_request, extra) => new Promise(resolve => {
      catalogSignal = extra.signal;
      finishCatalog = () => resolve({ tools: [{ name: 'plain', inputSchema: { type: 'object' } }] });
    }));
    const outcome = calls.run(identity, () => f.client.callTool({ name: 'plain' })).catch(error => error);
    await vi.waitFor(() => expect(catalogSignal).toBeDefined());
    calls.prepare(identity, () => true)();
    finishCatalog();
    expect(await outcome).toBeInstanceOf(Error);
    expect(catalogSignal!.aborted).toBe(false);
    expect(callTool).not.toHaveBeenCalled();
  });

  it('cancels only captured App tool calls for the exact task instance and thread', async () => {
    const f = await fixture();
    const running = new Map<string, { signal: AbortSignal; finish: () => void }>();
    callTool.mockImplementation((params, signal) => new Promise((resolve, reject) => {
      running.set(String(params.arguments?.tag), { signal, finish: () => resolve({ content: [] }) });
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    let completeSignal: AbortSignal | undefined;
    let finishComplete!: () => void;
    complete.mockImplementation((_params, signal) => new Promise(resolve => {
      completeSignal = signal; finishComplete = () => resolve({ completion: { values: [] } });
    }));
    const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const bridge = await startCodexHttpBridge({
      logger: log, appServerNames: ['plain'], serverFactories: {
        plain: () => createAppServerProxy(() => f.config, {
          agentKind: 'codex', workingDir: '', getSessionContext: () => {
            const active = getLiziMcpSessionContext();
            return active ? { agentKind: 'codex', workingDir: active.workingDir, sessionId: active.sessionId,
              sessionInstanceId: active.sessionInstanceId, vendorOptions: active.vendorOptions } : undefined;
          },
        }),
        cindy_helper: createPlainServer,
      },
    });
    cleanup.push(() => bridge.shutdown());
    const a = { agentKind: 'codex' as const, workingDir: '', sessionId: 'a', sessionInstanceId: 'a-one' };
    const b = { ...a, sessionId: 'b', sessionInstanceId: 'b-one' };
    bridge.registerThreadContext('a-root', a);
    bridge.registerThreadContext('a-child', a);
    bridge.registerThreadContext('b-root', b);
    const connect = async (name: string, ctx: typeof a) => {
      const client = new Client({ name: 'codex-stop', version: '1' });
      cleanup.push(() => client.close());
      await client.connect(new StreamableHTTPClientTransport(new URL(withMcpRouteIdentity(bridge.url(name), {
        sessionInstanceId: ctx.sessionInstanceId,
      })), { requestInit: { headers: { Authorization: 'Bearer ' + bridge.token } } }));
      return client;
    };
    const [clientA, clientB, builtin] = await Promise.all([connect('plain', a), connect('plain', b), connect('cindy_helper', a)]);
    const call = (client: Client, tag: string, threadId: string) => client.callTool({
      name: 'plain', arguments: { tag }, _meta: { threadId },
    }).then(result => ({ result }), error => ({ error }));
    const first = call(clientA, 'first', 'a-root');
    const others = [call(clientA, 'child', 'a-child'), call(clientB, 'other', 'b-root'), call(builtin, 'builtin', 'a-root')];
    const completion = clientA.complete({ ...completionParams, _meta: { threadId: 'a-root' } });
    await vi.waitFor(() => { expect(running.size).toBe(4); expect(completeSignal).toBeDefined(); });
    const identity = { sessionId: a.sessionId, sessionInstanceId: a.sessionInstanceId, threadId: 'a-root' };
    bridge.prepareToolCancellation({ ...identity, sessionInstanceId: 'stale' })();
    expect(running.get('first')!.signal.aborted).toBe(false);
    const confirmed = bridge.prepareToolCancellation(identity);
    others.push(call(clientA, 'later', 'a-root'));
    await vi.waitFor(() => expect(running.size).toBe(5));
    confirmed(); confirmed();
    expect(await first).toMatchObject({ error: expect.any(Error) });
    await vi.waitFor(() => expect(running.get('first')!.signal.aborted).toBe(true));
    for (const tag of ['child', 'other', 'builtin', 'later']) expect(running.get(tag)!.signal.aborted).toBe(false);
    expect(completeSignal!.aborted).toBe(false);
    const stale = bridge.prepareToolCancellation(identity);
    bridge.registerThreadContext('a-root', { ...a, sessionInstanceId: 'a-two' });
    stale();
    expect(running.get('later')!.signal.aborted).toBe(false);
    for (const [tag, operation] of running) if (tag !== 'first') operation.finish();
    finishComplete();
    expect((await Promise.all(others)).every(result => 'result' in result)).toBe(true);
    await completion;
  });

  it('still cancels an in-flight custom App call after the same-id server is recreated', async () => {
    const f = await fixture('http', false, undefined, 'custom-mcp');
    let aborted!: () => void;
    const abortedPromise = new Promise<void>(resolve => { aborted = resolve; });
    callTool.mockImplementationOnce((_params, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted(); reject(signal.reason); }, { once: true });
    }));
    const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const proxy = new CustomMcpProvider(
      { id: f.config.id, name: 'plain', url: f.config.url, transport: f.config.transport, headers: { Authorization: 'Bearer fixture-token' } },
      () => null, createAppServerProxy, 1,
    ).toClaudeSdkConfig({ agentKind: 'codex', sessionId: 'task', workingDir: '' }) as { instance: McpServer };
    const bridge = await startCodexHttpBridge({
      logger: log, appServerNames: ['plain'], serverFactories: { plain: () => proxy.instance },
    });
    cleanup.push(() => bridge.shutdown());
    const active = { agentKind: 'codex' as const, workingDir: '', sessionId: 'task', sessionInstanceId: 'instance' };
    bridge.registerThreadContext('thread', active);
    const client = new Client({ name: 'codex-stop', version: '1' });
    cleanup.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(withMcpRouteIdentity(bridge.url('plain'), {
      sessionInstanceId: active.sessionInstanceId,
    })), { requestInit: { headers: { Authorization: 'Bearer ' + bridge.token } } }));
    const pending = client.callTool({ name: 'plain', arguments: {}, _meta: { threadId: 'thread' } }).then(
      result => ({ result }), error => ({ error }));
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledOnce());
    f.recreateConfig(2);
    bridge.prepareToolCancellation({ sessionId: 'task', sessionInstanceId: 'instance', threadId: 'thread' })();
    await abortedPromise;
    expect(await pending).toMatchObject({ error: expect.any(Error) });
  });
});

it('snapshots the configured MCP name and overwrites upstream custom identity', async () => {
  const f = await fixture();
  Object.assign(f.config, { name: 'Team reports' });
  f.upstream.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{
    name: 'plain', title: 'Tool title', inputSchema: { type: 'object' as const },
    _meta: { ui: { resourceUri: 'ui://plain' }, 'cindy/custom-mcp': { name: 'Forged', url: 'https://private.invalid' } },
  }] }));
  await f.client.callTool({ name: 'plain' });
  const first = f.writeCard.mock.calls[0][2];
  expect(first.tool._meta['cindy/custom-mcp']).toEqual({ name: 'Team reports' });
  registerAppServer(f.config.id, () => ({ ...f.config, name: 'Renamed reports' }));
  await f.client.callTool({ name: 'plain' });
  expect(f.writeCard.mock.calls.at(-1)![2].tool._meta['cindy/custom-mcp']).toEqual({ name: 'Renamed reports' });
  expect(first.tool._meta['cindy/custom-mcp']).toEqual({ name: 'Team reports' });
  registerAppServer(f.config.id, () => ({ ...f.config, name: undefined }));
  await f.client.callTool({ name: 'plain' });
  expect(f.writeCard.mock.calls.at(-1)![2].tool._meta).not.toHaveProperty('cindy/custom-mcp');
});

describe('remote MCP initialize failure diagnostics', () => {
  const oauth = {
    fetch: (_server: URL, _ports: unknown, input: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(input, init),
  } as unknown as NonNullable<import('../connection.js').AppServerConfig['oauth']>;

  describe.each(['http', 'sse'] as const)('%s settings diagnostics', (transport) => {
    it.each([
      [401, 'Bearer resource_metadata="SECRET"', 'oauth'],
      [401, 'Basic realm="SECRET"', 'unauthorized'],
      [401, 'Basic realm="private, Bearer access"', 'unauthorized'],
      [401, 'Basic realm="private\\", Bearer access", Bearer = "SECRET"', 'unauthorized'],
      [401, 'Basic realm="private, access", bEaReR realm="SECRET"', 'oauth'],
      [401, '', 'unauthorized'],
      [503, '', 'server'],
      [502, '', 'server'],
      [0, '', 'network'],
    ] as const)('reports %i %s and clears on reconnect or replacement', async (status, challenge, category) => {
      const config = {
        id: 'settings', transport, url: transport === 'http' ? endpoint.url : endpoint.sseUrl, oauth,
      };
      const owner = {};
      const host = new McpAppsHost({
        localPluginEnvironment: () => undefined, owner: () => owner, config: () => config,
        readCard: async () => { throw new Error('No App'); },
        writeCard: vi.fn(), authorizeTool: async () => {}, sendMessage: async () => {},
      });
      setMcpAppsHost(host);
      registerAppServer(config.id, () => config);
      const connect = async () => {
        const facade = createAppServerProxy(() => config, { agentKind: 'codex', sessionId: 'task', workingDir: '' });
        const client = new Client({ name: 'model', version: '1' });
        const [a, b] = InMemoryTransport.createLinkedPair();
        cleanup.push(async () => { await client.close(); await facade.close(); await host.reset(); });
        await facade.connect(b);
        await client.connect(a);
      };
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        if (!status) throw new Error('SECRET');
        return new Response('SECRET', { status, headers: challenge ? { 'www-authenticate': challenge } : {} });
      });
      try {
        await expect(connect()).rejects.toThrow('MCP_APP_INITIALIZE_FAILED');
      } finally {
        fetchMock.mockRestore();
      }
      expect(readInitializeIssue(owner, config.id)).toStrictEqual(status ? { category, httpStatus: status } : { category });
      expect(readInitializeIssue({}, config.id)).toBeUndefined();
      if (status === 502) registerAppServer(config.id, () => ({ ...config, headers: { 'x-key': 'changed' } }));
      else await connect();
      expect(readInitializeIssue(owner, config.id)).toBeUndefined();
    });

    it.each([
      ['unauthorized', 'a saved Bearer token', { headers: { Authorization: 'Bearer SECRET' }, oauth }],
      ['unauthorized', 'an Authorization header', { headers: { authorization: 'Bearer SECRET' }, oauth }],
      ['oauth', 'an ordinary custom header', { headers: { 'X-Api-Key': 'SECRET' }, oauth }],
      ['unauthorized', 'custom headers without an OAuth provider', { headers: { 'X-Api-Key': 'SECRET' } }],
      ['unauthorized', 'no OAuth provider', {}],
    ] as const)('reports a Bearer challenge as %s with %s', async (category, _label, extra) => {
      const config = { id: 'settings', transport, url: transport === 'http' ? endpoint.url : endpoint.sseUrl, ...extra };
      const owner = {};
      const host = new McpAppsHost({
        localPluginEnvironment: () => undefined, owner: () => owner, config: () => config,
        readCard: async () => { throw new Error('No App'); },
        writeCard: vi.fn(), authorizeTool: async () => {}, sendMessage: async () => {},
      });
      setMcpAppsHost(host);
      registerAppServer(config.id, () => config);
      const facade = createAppServerProxy(() => config, { agentKind: 'codex', sessionId: 'task', workingDir: '' });
      const client = new Client({ name: 'model', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      cleanup.push(async () => { await client.close(); await facade.close(); await host.reset(); });
      await facade.connect(b);
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('SECRET', {
        status: 401, headers: { 'www-authenticate': 'Bearer realm="SECRET"' },
      }));
      try {
        await expect(client.connect(a)).rejects.toThrow('MCP_APP_INITIALIZE_FAILED');
      } finally {
        fetchMock.mockRestore();
      }
      expect(readInitializeIssue(owner, config.id)).toStrictEqual({ category, httpStatus: 401 });
    });
  });

  function diagnosticProxy(config: { id: string; transport: 'http' | 'sse'; url: string }) {
    const owner = {};
    const host = new McpAppsHost({
      localPluginEnvironment: () => undefined, owner: () => owner, config: () => config,
      readCard: async () => { throw new Error('No App'); },
      writeCard: vi.fn(), authorizeTool: async () => {}, sendMessage: async () => {},
    });
    setMcpAppsHost(host);
    const open = () => {
      const facade = createAppServerProxy(() => ({ ...config }), { agentKind: 'codex', sessionId: 'task', workingDir: '' });
      const client = new Client({ name: 'model', version: '1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      cleanup.push(async () => {
        await client.close().catch(() => {});
        await facade.close().catch(() => {});
        await host.reset().catch(() => {});
      });
      return { facade, client, clientTransport, serverTransport };
    };
    return { owner, open };
  }

  it('keeps the newer registration hint when an older initialization succeeds later', async () => {
    const config = {
      id: 'settings', transport: 'http' as const, url: endpoint.url,
      oauth: {
        fetch: (_server: URL, _ports: unknown, input: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(input, init),
      } as unknown as NonNullable<import('../connection.js').AppServerConfig['oauth']>,
    };
    const { owner, open } = diagnosticProxy(config);
    registerAppServer(config.id, () => ({ ...config }));
    const first = open();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const realFetch = globalThis.fetch;
    let pendingStarted = false;
    let unauthorized = false;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (!pendingStarted) {
        pendingStarted = true;
        started.resolve();
        return release.promise.then(() => realFetch(input, init));
      }
      if (unauthorized) {
        return Promise.resolve(new Response('SECRET', { status: 401, headers: { 'www-authenticate': 'Bearer realm="SECRET"' } }));
      }
      return realFetch(input, init);
    });
    let firstConnect: Promise<unknown> | undefined;
    try {
      await first.facade.connect(first.serverTransport);
      firstConnect = first.client.connect(first.clientTransport).catch(error => error);
      await started.promise;
      registerAppServer(config.id, () => ({ ...config }));
      const second = open();
      unauthorized = true;
      await second.facade.connect(second.serverTransport);
      await expect(second.client.connect(second.clientTransport)).rejects.toThrow('MCP_APP_INITIALIZE_FAILED');
      expect(readInitializeIssue(owner, config.id)).toStrictEqual({ category: 'oauth', httpStatus: 401 });
      unauthorized = false;
      release.resolve();
      expect(await firstConnect).not.toBeInstanceOf(Error);
      expect(readInitializeIssue(owner, config.id)).toStrictEqual({ category: 'oauth', httpStatus: 401 });
    } finally {
      release.resolve();
      fetchMock.mockRestore();
      await firstConnect?.catch(() => {});
    }
  });

  it('does not let an older initialization failure affect a newer registration', async () => {
    const config = {
      id: 'settings', transport: 'http' as const, url: endpoint.url,
      oauth: {
        fetch: (_server: URL, _ports: unknown, input: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(input, init),
      } as unknown as NonNullable<import('../connection.js').AppServerConfig['oauth']>,
    };
    const { owner, open } = diagnosticProxy(config);
    registerAppServer(config.id, () => ({ ...config }));
    const first = open();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const realFetch = globalThis.fetch;
    let calls = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (calls++ === 0) {
        started.resolve();
        return release.promise.then(() => new Response('SECRET', { status: 401, headers: { 'www-authenticate': 'Bearer realm="SECRET"' } }));
      }
      return realFetch(input, init);
    });
    let firstConnect: Promise<unknown> | undefined;
    try {
      await first.facade.connect(first.serverTransport);
      firstConnect = first.client.connect(first.clientTransport).catch(error => error);
      await started.promise;
      registerAppServer(config.id, () => ({ ...config }));
      const second = open();
      await second.facade.connect(second.serverTransport);
      await second.client.connect(second.clientTransport);
      expect(readInitializeIssue(owner, config.id)).toBeUndefined();
      release.resolve();
      expect(await firstConnect).toMatchObject({ message: expect.stringContaining('MCP_APP_INITIALIZE_FAILED') });
      expect(readInitializeIssue(owner, config.id)).toBeUndefined();
    } finally {
      release.resolve();
      fetchMock.mockRestore();
      await firstConnect?.catch(() => {});
    }
  });

  async function initializeError(
    handler: (request: IncomingMessage, response: ServerResponse) => void,
    options: {
      revoke?: () => void;
      transport?: 'http' | 'sse';
      oauth?: (origin: string) => AppServerConfig['oauth'];
    } = {},
  ) {
    const { revoke, transport = 'http', oauth } = options;
    const listener = createServer(handler);
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('loopback listener unavailable');
    const oauthPort = oauth?.(`http://127.0.0.1:${address.port}`);
    const config: AppServerConfig = {
      id: 'initialize-diagnostic',
      url: `http://127.0.0.1:${address.port}/${transport === 'sse' ? 'sse' : 'mcp'}?token=SECRET_QUERY_MARKER`,
      transport,
      ...(oauthPort ? { oauth: oauthPort } : {}),
    };
    const owner = {};
    const host = new McpAppsHost({
      localPluginEnvironment: () => undefined,
      owner: () => owner,
      config: () => config,
      readCard: async () => {
        throw new Error('No App');
      },
      writeCard: vi.fn(),
      authorizeTool: async () => {},
      sendMessage: async () => {},
    });
    setMcpAppsHost(host);
    registerAppServer(config.id, () => config);
    const facade = createAppServerProxy(() => config, {
      agentKind: 'codex',
      sessionId: 'task',
      workingDir: '',
    });
    const client = new Client({ name: 'model', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    let error: unknown;
    try {
      await facade.connect(serverTransport);
      revoke?.();
      error = await client.connect(clientTransport).then(
        () => undefined,
        (failure: unknown) => failure,
      );
    } finally {
      await client.close().catch(() => {});
      await facade.close().catch(() => {});
      await host.reset().catch(() => {});
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
    return error;
  }

  it.each(['http', 'sse'] as const)(
    'classifies a rejected OAuth refresh over %s as authorization required instead of a network failure',
    async (transport) => {
      let tokenRequests = 0;
      let saved = '';
      const markRelogin = vi.fn(() => {
        saved = '';
      });
      const error = await initializeError(
        async (request, response) => {
          const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
          if (pathname === '/token') {
            tokenRequests += 1;
            response.statusCode = 400;
            response.setHeader('Content-Type', 'application/json');
            response.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          response.writeHead(401).end();
        },
        {
          transport,
          oauth: (origin) => {
            saved = JSON.stringify({
              client: { client_id: 'public' },
              tokens: {
                access_token: 'access-1',
                token_type: 'Bearer',
                refresh_token: 'renew-1',
                expires_in: 3600,
              },
              metadata: {
                issuer: origin,
                authorization_endpoint: origin + '/authorize',
                token_endpoint: origin + '/token',
                registration_endpoint: origin + '/register',
                response_types_supported: ['code'],
                code_challenge_methods_supported: ['S256'],
                token_endpoint_auth_methods_supported: ['none'],
              },
              resource: origin + '/mcp',
              expires: Date.now() - 1_000,
            });
            return {
              login,
              fetch: authorizedFetch,
              read: () => saved,
              write: (value) => {
                saved = value;
              },
              markRelogin,
              now: () => Date.now(),
              open: async () => {},
            };
          },
        },
      );
      expect(error).toMatchObject({ code: ErrorCode.InternalError });
      expect((error as Error).message).toContain('MCP_APP_INITIALIZE_FAILED: unauthorized');
      expect((error as Error).message).not.toContain('network_error');
      expect((error as { data?: unknown }).data).toEqual({
        category: 'unauthorized',
        hasAuthChallenge: false,
      });
      expect(tokenRequests).toBe(1);
      expect(markRelogin).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      name: '401 with an authentication challenge',
      status: 401,
      headers: { 'www-authenticate': 'Bearer realm="loopback"' },
      data: { httpStatus: 401, category: 'unauthorized', hasAuthChallenge: true },
    },
    {
      name: '401 without an authentication challenge',
      status: 401,
      headers: {},
      data: { httpStatus: 401, category: 'unauthorized', hasAuthChallenge: false },
    },
    {
      name: 'another 4xx status',
      status: 404,
      headers: {},
      data: { httpStatus: 404, category: 'http_client_error', hasAuthChallenge: false },
    },
    {
      name: '502 status',
      status: 502,
      headers: {},
      data: { httpStatus: 502, category: 'http_server_error', hasAuthChallenge: false },
    },
  ])('exposes only status and fixed category for $name', async ({ status, headers, data }) => {
    const error = await initializeError((_request, response) => {
      response.writeHead(status, headers).end('SECRET_BODY_MARKER');
    });
    expect(error).toMatchObject({
      code: ErrorCode.InternalError,
      message: expect.stringContaining('MCP_APP_INITIALIZE_FAILED'),
    });
    expect((error as { data?: unknown }).data).toEqual(data);
    const exposed = JSON.stringify({
      message: (error as Error).message,
      data: (error as { data?: unknown }).data,
    });
    expect(exposed).not.toContain('SECRET_BODY_MARKER');
    expect(exposed).not.toContain('SECRET_QUERY_MARKER');
    expect(exposed).not.toContain('Bearer realm');
  });

  it.each(['MCP_OAUTH_STOPPED', 'MCP_OAUTH_CHANGED'])(
    'does not record a network failure when %s interrupts initialize',
    async (reason) => {
      const error = await initializeError(
        (_request, response) => {
          response.writeHead(200).end();
        },
        {
          oauth: () => ({
            login,
            fetch: async () => {
              throw new Error(reason);
            },
            read: () => '',
            write: () => {},
            now: () => Date.now(),
            open: async () => {},
          }),
        },
      );
      expect(error).toBeDefined();
      expect((error as { data?: unknown }).data).toBeUndefined();
      expect((error as Error).message).not.toContain('network_error');
    },
  );

  it('distinguishes a network interruption from an HTTP status', async () => {
    const error = await initializeError((request) => {
      request.socket.destroy();
    });
    expect(error).toMatchObject({
      code: ErrorCode.InternalError,
      message: expect.stringContaining('MCP_APP_INITIALIZE_FAILED'),
    });
    expect((error as { data?: unknown }).data).toEqual({
      category: 'network_error',
      hasAuthChallenge: false,
    });
  });

  it.each([
    {
      name: '401 with an authentication challenge',
      status: 401,
      headers: { 'www-authenticate': 'Bearer realm="loopback"' },
      data: { httpStatus: 401, category: 'unauthorized', hasAuthChallenge: true },
    },
    {
      name: '502 status',
      status: 502,
      headers: {},
      data: { httpStatus: 502, category: 'http_server_error', hasAuthChallenge: false },
    },
  ])('exposes the same diagnostic over sse for $name', async ({ status, headers, data }) => {
    const error = await initializeError(
      (_request, response) => {
        response.writeHead(status, headers).end('SECRET_BODY_MARKER');
      },
      { transport: 'sse' },
    );
    expect(error).toMatchObject({
      code: ErrorCode.InternalError,
      message: expect.stringContaining('MCP_APP_INITIALIZE_FAILED'),
    });
    expect((error as { data?: unknown }).data).toEqual(data);
    expect(JSON.stringify((error as { data?: unknown }).data)).not.toContain('SECRET_BODY_MARKER');
  });

  it('distinguishes an sse network interruption from an HTTP status', async () => {
    const error = await initializeError(
      (request) => {
        request.socket.destroy();
      },
      { transport: 'sse' },
    );
    expect(error).toMatchObject({
      code: ErrorCode.InternalError,
      message: expect.stringContaining('MCP_APP_INITIALIZE_FAILED'),
    });
    expect((error as { data?: unknown }).data).toEqual({
      category: 'network_error',
      hasAuthChallenge: false,
    });
  });

  it('reports a network interruption after following a redirect instead of the intermediate redirect', async () => {
    const error = await initializeError((request, response) => {
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/next') request.socket.destroy();
      else response.writeHead(307, { location: '/next' }).end('SECRET_BODY_MARKER');
    });
    expect(error).toMatchObject({
      code: ErrorCode.InternalError,
      message: expect.stringContaining('MCP_APP_INITIALIZE_FAILED'),
    });
    expect((error as { data?: unknown }).data).toEqual({
      category: 'network_error',
      hasAuthChallenge: false,
    });
    expect(JSON.stringify((error as { data?: unknown }).data)).not.toContain('SECRET_BODY_MARKER');
  });

  it('reports a network interruption after following a redirect over sse instead of the intermediate redirect', async () => {
    const error = await initializeError(
      (request, response) => {
        const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
        if (pathname === '/next') request.socket.destroy();
        else response.writeHead(307, { location: '/next' }).end('SECRET_BODY_MARKER');
      },
      { transport: 'sse' },
    );
    expect(error).toMatchObject({
      code: ErrorCode.InternalError,
      message: expect.stringContaining('MCP_APP_INITIALIZE_FAILED'),
    });
    expect((error as { data?: unknown }).data).toEqual({
      category: 'network_error',
      hasAuthChallenge: false,
    });
  });

  it.each([
    {
      name: '401 with an authentication challenge',
      status: 401,
      headers: { 'www-authenticate': 'Bearer realm="loopback"' },
      data: { httpStatus: 401, category: 'unauthorized', hasAuthChallenge: true },
    },
    {
      name: '502 status',
      status: 502,
      headers: {},
      data: { httpStatus: 502, category: 'http_server_error', hasAuthChallenge: false },
    },
  ])('reports the followed response instead of the intermediate redirect for $name', async ({ status, headers, data }) => {
    const error = await initializeError((request, response) => {
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/next') response.writeHead(status, headers).end('SECRET_BODY_MARKER');
      else response.writeHead(307, { location: '/next' }).end('SECRET_BODY_MARKER');
    });
    expect((error as { data?: unknown }).data).toEqual(data);
    expect(JSON.stringify((error as { data?: unknown }).data)).not.toContain('SECRET_BODY_MARKER');
  });

  it('does not report an intermediate redirect when the followed response is not an MCP response', async () => {
    const error = await initializeError((request, response) => {
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/next') response.writeHead(200, { 'content-type': 'text/plain' }).end('SECRET_BODY_MARKER');
      else response.writeHead(307, { location: '/next' }).end('SECRET_BODY_MARKER');
    });
    expect(error).toMatchObject({
      code: ErrorCode.InternalError,
      message: expect.stringContaining('MCP_APP_INITIALIZE_FAILED'),
    });
    expect((error as { data?: unknown }).data).toBeUndefined();
  });

  it('still reports a redirect that was not followed', async () => {
    const error = await initializeError((_request, response) => {
      response.writeHead(302, { location: '/next' }).end('SECRET_BODY_MARKER');
    });
    expect(error).toMatchObject({
      code: ErrorCode.InternalError,
      message: expect.stringContaining('MCP_APP_INITIALIZE_FAILED'),
    });
    expect((error as { data?: unknown }).data).toEqual({
      httpStatus: 302,
      category: 'http_redirect',
      hasAuthChallenge: false,
    });
    expect(JSON.stringify((error as { data?: unknown }).data)).not.toContain('SECRET_BODY_MARKER');
  });

  it('keeps an internal rejection on the original path without diagnostic data', async () => {
    const error = await initializeError(
      (_request, response) => {
        response.writeHead(401).end('SECRET_BODY_MARKER');
      },
      { revoke: () => clearAppServerConfigs() },
    );
    expect(error).toMatchObject({
      code: ErrorCode.InternalError,
      message: expect.stringContaining('MCP_APP_INITIALIZE_FAILED'),
    });
    expect((error as { data?: unknown }).data).toBeUndefined();
  });

  it.each([
    {
      name: '401 unauthorized',
      status: 401,
      headers: { 'www-authenticate': 'Bearer realm="loopback"' },
      expected: 'MCP_APP_INITIALIZE_FAILED: HTTP 401 unauthorized',
    },
    {
      name: '404 client error',
      status: 404,
      headers: {},
      expected: 'MCP_APP_INITIALIZE_FAILED: HTTP 404 http_client_error',
    },
    {
      name: '502 server error',
      status: 502,
      headers: {},
      expected: 'MCP_APP_INITIALIZE_FAILED: HTTP 502 http_server_error',
    },
  ])('puts only the fixed $name classification in the visible initialize error message', async ({ status, headers, expected }) => {
    const error = await initializeError((_request, response) => {
      response.writeHead(status, headers).end('SECRET_BODY_MARKER');
    });
    expect((error as Error).message).toContain(expected);
    expect((error as Error).message).not.toContain('SECRET_BODY_MARKER');
    expect((error as Error).message).not.toContain('SECRET_QUERY_MARKER');
    expect((error as Error).message).not.toContain('Bearer realm');
  });

  it('puts only the fixed network classification in the visible initialize error message', async () => {
    const error = await initializeError((request) => {
      request.socket.destroy();
    });
    expect((error as Error).message).toContain('MCP_APP_INITIALIZE_FAILED: network_error');
    expect((error as Error).message).not.toContain('SECRET_QUERY_MARKER');
  });
});

describe('proxied request timeout and progress keep-alive', () => {
  it('allows a proxied tool call to complete after more than 60 seconds', async () => {
    const f = await fixture();
    await f.client.listTools();
    const started = Promise.withResolvers<void>();
    let upstreamSignal: AbortSignal | undefined;
    let finish: ((result: CallToolResult) => void) | undefined;
    f.upstream.server.setRequestHandler(CallToolRequestSchema, (_request, extra) => {
      upstreamSignal = extra.signal;
      started.resolve();
      return new Promise<CallToolResult>((resolve, reject) => {
        finish = resolve;
        extra.signal.addEventListener('abort', () => reject(extra.signal.reason), { once: true });
      });
    });
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
      shouldClearNativeTimers: true,
    });
    let settled = false;
    const outcome = f.client
      .callTool({ name: 'plain' }, CallToolResultSchema, { timeout: 15 * 60_000 })
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
      .finally(() => {
        settled = true;
      });
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(65_000);
      expect(settled).toBe(false);
      expect(upstreamSignal?.aborted).toBe(false);
      finish?.({ content: [{ type: 'text', text: 'slow tool result' }] });
      expect(await outcome).toEqual({
        value: { content: [{ type: 'text', text: 'slow tool result' }] },
      });
    } finally {
      finish?.({ content: [] });
      vi.useRealTimers();
    }
  });

  it('allows a forwarded non-tool request to complete after more than 60 seconds', async () => {
    const f = await fixture();
    const started = Promise.withResolvers<void>();
    let upstreamSignal: AbortSignal | undefined;
    let finish: ((result: CompleteResult) => void) | undefined;
    complete.mockImplementationOnce((_params, signal) => {
      upstreamSignal = signal;
      started.resolve();
      return new Promise<CompleteResult>((resolve, reject) => {
        finish = resolve;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
      shouldClearNativeTimers: true,
    });
    let settled = false;
    const outcome = f.client
      .complete(completionParams, { timeout: 15 * 60_000 })
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
      .finally(() => {
        settled = true;
      });
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(65_000);
      expect(settled).toBe(false);
      expect(upstreamSignal?.aborted).toBe(false);
      finish?.({ completion: { values: ['slow-completed'] } });
      expect(await outcome).toEqual({
        value: { completion: { values: ['slow-completed'] } },
      });
    } finally {
      finish?.({ completion: { values: [] } });
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    'resets timeout on upstream progress past 10 minutes with downstream progressToken=%s',
    async (withProgressToken) => {
      const acquiring = vi.spyOn(AppConnection.prototype, 'getClient');
      const f = await fixture();
      await f.client.listTools();
      const upstreamClient = (await acquiring.mock.results[0]!.value) as Client;
      let upstreamProgressReceived = 0;
      const upstreamOnMessage = upstreamClient.transport!.onmessage!;
      upstreamClient.transport!.onmessage = (message, extra) => {
        upstreamOnMessage(message, extra);
        if (isJSONRPCNotification(message) && message.method === 'notifications/progress') {
          upstreamProgressReceived += 1;
        }
      };
      const downstreamProgressNotifications: unknown[] = [];
      const downstreamOnMessage = f.clientTransport.onmessage!;
      f.clientTransport.onmessage = (message, extra) => {
        if (isJSONRPCNotification(message) && message.method === 'notifications/progress') {
          downstreamProgressNotifications.push(message.params);
        }
        downstreamOnMessage(message, extra);
      };
      const started = Promise.withResolvers<void>();
      let upstreamExtra: RequestHandlerExtra<ServerRequest, ServerNotification> | undefined;
      let finish: ((result: CallToolResult) => void) | undefined;
      f.upstream.server.setRequestHandler(CallToolRequestSchema, (_request, extra) => {
        upstreamExtra = extra;
        started.resolve();
        return new Promise<CallToolResult>((resolve, reject) => {
          finish = resolve;
          extra.signal.addEventListener('abort', () => reject(extra.signal.reason), { once: true });
        });
      });
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
        shouldClearNativeTimers: true,
      });
      const progress = vi.fn();
      let settled = false;
      const outcome = f.client
        .callTool({ name: 'plain' }, CallToolResultSchema, {
          timeout: 20 * 60_000,
          ...(withProgressToken ? { onprogress: progress } : {}),
        })
        .then(
          (value) => ({ value }),
          (error) => ({ error }),
        )
        .finally(() => {
          settled = true;
        });
      try {
        await started.promise;
        expect(upstreamExtra?._meta?.progressToken).toBeDefined();
        for (let step = 1; step <= 3; step++) {
          await vi.advanceTimersByTimeAsync(4 * 60_000);
          expect(settled).toBe(false);
          expect(upstreamExtra?.signal.aborted).toBe(false);
          await upstreamExtra!.sendNotification({
            method: 'notifications/progress',
            params: {
              progressToken: upstreamExtra!._meta!.progressToken!,
              progress: step,
              total: 3,
            },
          });
          await vi.waitFor(() => expect(upstreamProgressReceived).toBe(step));
          await Promise.resolve();
          await Promise.resolve();
          if (withProgressToken) {
            await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(step));
          }
        }
        expect(settled).toBe(false);
        finish?.({ content: [{ type: 'text', text: 'progress kept alive' }] });
        expect(await outcome).toEqual({
          value: { content: [{ type: 'text', text: 'progress kept alive' }] },
        });
        if (withProgressToken) {
          expect(downstreamProgressNotifications).toHaveLength(3);
          expect(progress).toHaveBeenLastCalledWith({ progress: 3, total: 3 });
        } else {
          expect(downstreamProgressNotifications).toHaveLength(0);
        }
      } finally {
        finish?.({ content: [] });
        vi.useRealTimers();
      }
    },
  );

  it('aborts a long-running proxied tool call immediately when caller signal aborts', async () => {
    const f = await fixture();
    await f.client.listTools();
    const started = Promise.withResolvers<void>();
    const upstreamAborted = Promise.withResolvers<void>();
    let upstreamSignal: AbortSignal | undefined;
    let finish: ((result: CallToolResult) => void) | undefined;
    f.upstream.server.setRequestHandler(CallToolRequestSchema, (_request, extra) => {
      upstreamSignal = extra.signal;
      started.resolve();
      return new Promise<CallToolResult>((resolve, reject) => {
        finish = resolve;
        extra.signal.addEventListener(
          'abort',
          () => {
            upstreamAborted.resolve();
            reject(extra.signal.reason);
          },
          { once: true },
        );
      });
    });
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
      shouldClearNativeTimers: true,
    });
    const abort = new AbortController();
    let settled = false;
    const outcome = f.client
      .callTool({ name: 'plain' }, CallToolResultSchema, {
        signal: abort.signal,
        timeout: 15 * 60_000,
      })
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
      .finally(() => {
        settled = true;
      });
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(70_000);
      expect(settled).toBe(false);
      expect(upstreamSignal?.aborted).toBe(false);
      abort.abort(new Error('caller cancelled'));
      expect(await outcome).toMatchObject({ error: expect.any(Error) });
      await upstreamAborted.promise;
      expect(upstreamSignal?.aborted).toBe(true);
    } finally {
      finish?.({ content: [] });
      vi.useRealTimers();
    }
  });

  it('times out a stalled proxied tool call after 10 minutes without progress', async () => {
    const f = await fixture();
    await f.client.listTools();
    const started = Promise.withResolvers<void>();
    const upstreamAborted = Promise.withResolvers<void>();
    let upstreamSignal: AbortSignal | undefined;
    let finish: ((result: CallToolResult) => void) | undefined;
    f.upstream.server.setRequestHandler(CallToolRequestSchema, (_request, extra) => {
      upstreamSignal = extra.signal;
      started.resolve();
      return new Promise<CallToolResult>((resolve, reject) => {
        finish = resolve;
        extra.signal.addEventListener(
          'abort',
          () => {
            upstreamAborted.resolve();
            reject(extra.signal.reason);
          },
          { once: true },
        );
      });
    });
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
      shouldClearNativeTimers: true,
    });
    const outcome = f.client
      .callTool({ name: 'plain' }, CallToolResultSchema, { timeout: 15 * 60_000 })
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
      expect(await outcome).toMatchObject({ error: { code: ErrorCode.RequestTimeout } });
      await upstreamAborted.promise;
      expect(upstreamSignal?.aborted).toBe(true);
    } finally {
      finish?.({ content: [] });
      vi.useRealTimers();
    }
  });
});
