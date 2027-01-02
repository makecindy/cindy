import { afterEach, describe, expect, it, vi } from 'vitest';

const loggerWarn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: loggerWarn, debug: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { canonicalStdioEnvironment } from '../../../shared/stdioMcp.js';
import { McpToolSchemaError } from '../../../shared/customMcp.js';
import {
  AppConnection,
  localMcpEnvironment,
  stdioStartDiagnostic,
  sharedPluginConnection,
  sharedPluginConnectionCount,
  type AppServerConfig,
} from '../connection.js';

afterEach(() => vi.restoreAllMocks());
const config = { id: 'example', url: 'https://mcp.example.invalid', transport: 'http' as const };

describe('custom HTTP MCP tool schemas', () => {
  const schema = { type: 'object', properties: { any: true, never: false, text: { type: 'string' } } };

  function connectWithTools(list: object, call: object = {}) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (init?.method !== 'POST') return new Response(null, { status: 405 });
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer fixture');
      const { method, id } = JSON.parse(init.body as string);
      if (id === undefined) return new Response(null, { status: 202 });
      if (method === 'tools/list') return Response.json({ jsonrpc: '2.0', id, ...list });
      const result = method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
        : { content: [], structuredContent: call };
      return Response.json({ jsonrpc: '2.0', id, result });
    });
    return new AppConnection({ ...config, headers: { Authorization: 'Bearer fixture' } });
  }

  it.each([false, true])('preserves output validation for an instance with a forbidden property (%s)', async (forbidden) => {
    const tool = { name: 'item', inputSchema: schema, outputSchema: schema };
    const ordinary = { name: 'ordinary', inputSchema: { type: 'object' } };
    const connection = connectWithTools({ result: { tools: [ordinary, tool] } },
      { any: [1, null], text: 'unchanged', ...(forbidden ? { never: null } : {}) });
    try {
      const normalized = { type: 'object', properties: { any: {}, never: { not: {} }, text: { type: 'string' } } };
      await expect(connection.tools()).resolves.toEqual([ordinary, { ...tool, inputSchema: normalized, outputSchema: normalized }]);
      const client = await connection.getClient();
      const result = client.callTool({ name: tool.name });
      if (forbidden) await expect(result).rejects.toThrow(/structured content.*schema/i);
      else await expect(result).resolves.toMatchObject({ structuredContent: { any: [1, null], text: 'unchanged' } });
    } finally {
      await connection.close();
    }
  });

  it('classifies a malformed tool schema separately from a JSON-RPC error', async () => {
    const invalid = connectWithTools({ result: { tools: [{ name: 'item', inputSchema: { type: 'object', properties: { item: null } } }] } });
    try {
      await expect(invalid.tools()).rejects.toBeInstanceOf(McpToolSchemaError);
    } finally {
      await invalid.close();
    }
    const rpc = connectWithTools({ error: { code: -32603, message: 'fixture RPC failure' } });
    try {
      await expect(rpc.tools()).rejects.toThrow('fixture RPC failure');
    } finally {
      await rpc.close();
    }
  });
});

describe('MCP App connection recovery', () => {
  it('retries a failed connection only for a later independent request', async () => {
    const connect = vi.spyOn(Client.prototype, 'connect')
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
    const connection = new AppConnection(config);
    await expect(connection.getClient()).rejects.toThrow('offline');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connection.isClosed).toBe(false);
    const [first, second] = await Promise.all([connection.getClient(), connection.getClient()]);
    expect(first).toBe(second);
    expect(connect).toHaveBeenCalledTimes(2);
    await connection.close();
    await expect(connection.getClient()).rejects.toThrow('MCP_APP_CONNECTION_CLOSED');
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('does not replay an in-flight tool when the transport closes, or retire its replacement', async () => {
    const connect = vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
    const connection = new AppConnection(config);
    const first = await connection.getClient();
    const call = vi.spyOn(first, 'callTool').mockImplementation(async () => {
      first.onclose?.();
      throw new Error('connection lost after send');
    });
    await expect(first.callTool({ name: 'submit' })).rejects.toThrow('connection lost');
    expect(call).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
    const second = await connection.getClient();
    expect(second).not.toBe(first);
    first.onclose?.();
    expect(await connection.getClient()).toBe(second);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledOnce();
    await connection.close();
  });

  it('never revives a connection closed while initialization was pending', async () => {
    let finish!: () => void;
    vi.spyOn(Client.prototype, 'connect').mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
    const connection = new AppConnection(config);
    const pending = connection.getClient();
    await connection.close();
    finish();
    await expect(pending).rejects.toThrow('MCP_APP_CONNECTION_CLOSED');
    await expect(connection.getClient()).rejects.toThrow('MCP_APP_CONNECTION_CLOSED');
  });
});

describe.each(['http', 'sse'] as const)('MCP App %s discovery cancellation', (transport) => {
  it('does not establish an authenticated connection for an already cancelled request', async () => {
    const connect = vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({ tools: [] });
    const connection = new AppConnection({ ...config, transport });
    const cancelled = new AbortController();
    const reason = new Error('discovery cancelled before connect');
    cancelled.abort(reason);
    try {
      await expect(connection.tools(cancelled.signal)).rejects.toBe(reason);
      expect(connect).not.toHaveBeenCalled();
    } finally {
      await connection.close();
    }
  });

  it.each([false, true])('cancels one initialization waiter without cancelling its peer (reconnect=%s)', async (reconnect) => {
    let finish!: () => void;
    const connect = vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
    const list = vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({ tools: [] });
    const connection = new AppConnection({ ...config, transport });
    if (reconnect) (await connection.getClient()).onclose?.();
    connect.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const cancelled = new AbortController();
    const reason = new Error('discovery cancelled during connect');
    const pending = connection.tools(cancelled.signal);
    const peer = connection.tools();
    try {
      const settled = pending.then(() => 'resolved', (error: unknown) => error);
      cancelled.abort(reason);
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(await Promise.race([settled, Promise.resolve('still waiting')])).toBe(reason);
      expect(list).not.toHaveBeenCalled();
      finish();
      await expect(peer).resolves.toEqual([]);
      expect(list).toHaveBeenCalledOnce();
      expect(connect).toHaveBeenCalledTimes(reconnect ? 2 : 1);
      await expect(connection.tools()).resolves.toEqual([]);
      expect(connect).toHaveBeenCalledTimes(reconnect ? 2 : 1);
    } finally {
      finish();
      await Promise.allSettled([pending, peer]);
      await connection.close();
    }
  });
});

it('reports local startup failures without command arguments or environment values', async () => {
  loggerWarn.mockClear();
  vi.spyOn(Client.prototype, 'connect').mockRejectedValue(new Error('spawn fixture-secret'));
  vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
  const connection = new AppConnection({ id: 'local', url: '', transport: 'stdio',
    stdio: { command: 'node', args: ['fixture-secret'], env: {} } });
  await expect(connection.tools()).rejects.toThrow(/^MCP_STDIO_START_FAILED$/);
  expect(loggerWarn).toHaveBeenCalledWith('stdio mcp start failed', {
    stage: 'connect', reason: 'start_failed', stderr: false,
  });
  expect(JSON.stringify(loggerWarn.mock.calls[0])).not.toContain('fixture-secret');
  await connection.close();
});

it('classifies safe stdio startup diagnostics from error codes', () => {
  const enoent = Object.assign(new Error('spawn node ENOENT /secret'), { code: 'ENOENT' });
  expect(stdioStartDiagnostic(enoent, true)).toEqual({ stage: 'connect', reason: 'executable_missing', stderr: true });
  const denied = Object.assign(new Error('spawn node EACCES'), { code: 'EACCES' });
  expect(stdioStartDiagnostic(denied, false)).toEqual({ stage: 'connect', reason: 'permission_denied', stderr: false });
  expect(stdioStartDiagnostic(new Error('Connection timed out after 60000ms'), false))
    .toEqual({ stage: 'connect', reason: 'init_timeout', stderr: false });
});

it('preserves explicit environment overrides under Windows and POSIX semantics', () => {
  const inherited = process.env.PATH;
  const windows = localMcpEnvironment({ Path: 'fixture-path', tEmP: 'fixture-temp' }, 'win32');
  expect(windows.PATH).toBe('fixture-path');
  expect(windows.Path).toBeUndefined();
  expect(windows.TEMP).toBe('fixture-temp');
  expect(localMcpEnvironment({ Path: 'first', PATH: 'last' }, 'win32').PATH).toBe('last');
  const posix = localMcpEnvironment({ Path: 'separate-variable' }, 'linux');
  expect(posix.Path).toBe('separate-variable');
  expect(posix.PATH).toBe(inherited);
  expect(process.env.PATH).toBe(inherited);
});

it('folds Windows environment aliases to the value the child receives', () => {
  expect(canonicalStdioEnvironment({ Path: 'first', PATH: 'last' }, 'win32')).toEqual({ PATH: 'last' });
  expect(canonicalStdioEnvironment({ PATH: 'last', Path: 'first' }, 'win32')).toEqual({ PATH: 'first' });
  expect(canonicalStdioEnvironment({ Path: 'first', PATH: 'last' }, 'linux')).toEqual({ Path: 'first', PATH: 'last' });
});

describe('MCP App tool list caching, coalescing and plugin connection reclamation', () => {
  it('caches tools for listChanged servers and invalidates before listeners and on disconnect', async () => {
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, 'getServerCapabilities').mockReturnValue({ tools: { listChanged: true } });
    const handlers = new Map<unknown, (message: unknown) => void>();
    vi.spyOn(Client.prototype, 'setNotificationHandler').mockImplementation(function (this: Client, schema, handler) {
      handlers.set(schema, handler as (message: unknown) => void);
    });
    const listTools = vi.spyOn(Client.prototype, 'listTools')
      .mockResolvedValueOnce({ tools: [{ name: 'v1', inputSchema: { type: 'object' } }] })
      .mockResolvedValueOnce({ tools: [{ name: 'v2', inputSchema: { type: 'object' } }] })
      .mockResolvedValueOnce({ tools: [{ name: 'v3', inputSchema: { type: 'object' } }] });

    const connection = new AppConnection(config);
    try {
      const first = await connection.tools();
      expect(first.map((t) => t.name)).toEqual(['v1']);
      first.push({ name: 'mutated', inputSchema: { type: 'object' } });
      const cached = await connection.tools();
      expect(cached.map((t) => t.name)).toEqual(['v1']);
      expect(listTools).toHaveBeenCalledTimes(1);

      let refreshedFromListener: Promise<string[]> | undefined;
      connection.listen((message) => {
        if (message.method === 'notifications/tools/list_changed') {
          refreshedFromListener = connection.tools().then((items) => items.map((t) => t.name));
        }
      });
      handlers.get(ToolListChangedNotificationSchema)?.({ method: 'notifications/tools/list_changed' });
      expect(await refreshedFromListener).toEqual(['v2']);
      expect(listTools).toHaveBeenCalledTimes(2);

      const client = await connection.getClient();
      client.onclose?.();
      expect((await connection.tools()).map((t) => t.name)).toEqual(['v3']);
      expect(listTools).toHaveBeenCalledTimes(3);
    } finally {
      await connection.close();
    }
  });

  it('coalesces concurrent tools() without cross-call caching on non-listChanged servers and only aborts upstream when the last waiter aborts', async () => {
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, 'getServerCapabilities').mockReturnValue({});
    let resolveFirst!: (value: { tools: Array<{ name: string; inputSchema: { type: 'object' } }> }) => void;
    let firstSignal: AbortSignal | undefined;
    let secondSignal: AbortSignal | undefined;
    const listTools = vi.spyOn(Client.prototype, 'listTools')
      .mockImplementationOnce((_params, options) => {
        firstSignal = options?.signal;
        return new Promise((resolve) => { resolveFirst = resolve; });
      })
      .mockResolvedValueOnce({ tools: [{ name: 'fresh', inputSchema: { type: 'object' } }] })
      .mockImplementationOnce((_params, options) => {
        secondSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
        });
      });

    const connection = new AppConnection(config);
    try {
      const c1 = new AbortController();
      const c2 = new AbortController();
      const reason1 = new Error('waiter-1-cancelled');
      const p1 = connection.tools(c1.signal);
      const p2 = connection.tools(c2.signal);
      await vi.waitFor(() => expect(listTools).toHaveBeenCalledTimes(1));

      c1.abort(reason1);
      await expect(p1).rejects.toBe(reason1);
      expect(firstSignal?.aborted).toBe(false);

      resolveFirst({ tools: [{ name: 'shared', inputSchema: { type: 'object' } }] });
      expect((await p2).map((t) => t.name)).toEqual(['shared']);

      expect((await connection.tools()).map((t) => t.name)).toEqual(['fresh']);
      expect(listTools).toHaveBeenCalledTimes(2);

      const sole = new AbortController();
      const soleReason = new Error('sole-waiter-cancelled');
      const p3 = connection.tools(sole.signal);
      await vi.waitFor(() => expect(listTools).toHaveBeenCalledTimes(3));
      sole.abort(soleReason);
      await expect(p3).rejects.toBe(soleReason);
      expect(secondSignal?.aborted).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it('caches immutable plugin tools while enforcing assertCurrent and evicts closed sharedPluginConnection', async () => {
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
    const listTools = vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({
      tools: [{ name: 'plugin_tool', inputSchema: { type: 'object' } }],
    });
    const owner = {};
    let current = true;
    const assertCurrent = vi.fn(() => {
      if (!current) throw new Error('MCP_APP_SERVER_CHANGED');
    });
    const pluginConfig: AppServerConfig = {
      id: 'plugin-cache-test',
      url: '',
      transport: 'in-process',
      plugin: {
        instance: 'demo',
        revision: 'r1',
        packageSha256: 'sha',
        directory: '/tmp/demo',
        title: 'Demo',
        trust: 'approved',
        assetPage: () => undefined,
        browserFeatures: () => undefined,
        domains: [],
        assertCurrent,
        createTransport: () => ({ start: async () => {}, send: async () => {}, close: async () => {} }),
      },
    };

    const conn = sharedPluginConnection(pluginConfig, owner);
    expect(sharedPluginConnectionCount(owner)).toBe(1);
    expect((await conn.tools()).map((t) => t.name)).toEqual(['plugin_tool']);
    expect((await conn.tools()).map((t) => t.name)).toEqual(['plugin_tool']);
    expect(listTools).toHaveBeenCalledTimes(1);
    const checksBeforeRevoke = assertCurrent.mock.calls.length;

    current = false;
    await expect(conn.tools()).rejects.toThrow('MCP_APP_SERVER_CHANGED');
    expect(assertCurrent.mock.calls.length).toBeGreaterThan(checksBeforeRevoke);

    await conn.close();
    expect(sharedPluginConnectionCount(owner)).toBe(0);
  });

  it('freezes cached tools and prevents an in-flight fetchTools from populating stale cache after list_changed arrives', async () => {
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, 'getServerCapabilities').mockReturnValue({ tools: { listChanged: true } });
    const handlers = new Map<unknown, (message: unknown) => void>();
    vi.spyOn(Client.prototype, 'setNotificationHandler').mockImplementation(function (this: Client, schema, handler) {
      handlers.set(schema, handler as (message: unknown) => void);
    });
    let resolveStale!: (value: { tools: Array<{ name: string; inputSchema: { type: 'object'; properties: { a: { type: string } } } }> }) => void;
    const listTools = vi.spyOn(Client.prototype, 'listTools')
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
      .mockResolvedValueOnce({
        tools: [{ name: 'fresh_v2', inputSchema: { type: 'object', properties: { b: { type: 'string' } } } }],
      });

    const connection = new AppConnection(config);
    try {
      const pendingV1 = connection.tools();
      await vi.waitFor(() => expect(listTools).toHaveBeenCalledTimes(1));

      handlers.get(ToolListChangedNotificationSchema)?.({ method: 'notifications/tools/list_changed' });
      resolveStale({
        tools: [{ name: 'stale_v1', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } }],
      });
      expect((await pendingV1).map((t) => t.name)).toEqual(['stale_v1']);

      const v2 = await connection.tools();
      expect(v2.map((t) => t.name)).toEqual(['fresh_v2']);
      expect(listTools).toHaveBeenCalledTimes(2);
      expect(Object.isFrozen(v2[0])).toBe(true);
      expect(Object.isFrozen(v2[0].inputSchema)).toBe(true);
      expect(() => {
        (v2[0].inputSchema as Record<string, unknown>).type = 'array';
      }).toThrow(TypeError);
    } finally {
      await connection.close();
    }
  });
});
