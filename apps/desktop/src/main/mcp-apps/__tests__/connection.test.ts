import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  AppConnection,
  sharedPluginConnection,
  sharedPluginConnectionCount,
  type AppServerConfig,
} from '../connection.js';
import { EventEmitter } from 'node:events';
import { spawn as spawnNative, type ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import os from 'node:os';
import spawn from 'cross-spawn';
import { killProcessTree } from '../../scheduler-host/proc-util.js';
import { AppStdioTransport, stdioAppEnvironment } from '../stdioTransport.js';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn(),
}));
vi.mock('../windowsStdioLaunch.js', () => ({
  prepareWindowsStdioLaunch: vi.fn(async () => ({ command: 'job.exe', args: [] })),
}));
vi.mock('../../scheduler-host/proc-util.js', () => ({ killProcessTree: vi.fn() }));

afterEach(() => vi.restoreAllMocks());
const config = { id: 'example', url: 'https://mcp.example.invalid', transport: 'http' as const };

describe('MCP App connection recovery', () => {
  it('observes the SDK initialize-failure close while reporting failed process cleanup to the owner', async () => {
    vi.spyOn(AppStdioTransport.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(AppStdioTransport.prototype, 'send').mockImplementation(async function (this: AppStdioTransport, message) {
      if ('id' in message) queueMicrotask(() => this.onmessage?.({ jsonrpc: '2.0', id: message.id!,
        error: { code: -32603, message: 'fixture initialize rejected' } }));
    });
    vi.spyOn(AppStdioTransport.prototype, 'close').mockRejectedValue(new Error('MCP_STDIO_CLOSE_FAILED'));
    const current = new AppConnection({ id: 'stdio', transport: 'stdio', command: 'fixture', args: [], env: {} });
    await expect(current.getClient()).rejects.toThrow('MCP_STDIO_CLOSE_FAILED');
    await new Promise(resolve => setImmediate(resolve));
    expect(current.isClosed).toBe(true);
    await expect(current.getClient()).rejects.toThrow('MCP_APP_CONNECTION_CLOSED');
  });

  it('closes a stdio transport after failed initialization and rejects reuse after release', async () => {
    vi.spyOn(Client.prototype, 'connect').mockRejectedValue(new Error('MCP_STDIO_START_FAILED'));
    vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
    const close = vi.spyOn(AppStdioTransport.prototype, 'close').mockResolvedValue(undefined);
    const connection = new AppConnection({ id: 'stdio', transport: 'stdio', command: 'fixture', args: [], env: {} });
    await expect(connection.getClient()).rejects.toThrow('MCP_STDIO_START_FAILED');
    expect(close).toHaveBeenCalledOnce();
    await Promise.all([connection.close(), connection.close()]);
    await expect(connection.getClient()).rejects.toThrow('MCP_APP_CONNECTION_CLOSED');
  });

  it('retries failed stdio cleanup without reopening the connection', async () => {
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
    const close = vi.spyOn(AppStdioTransport.prototype, 'close')
      .mockRejectedValueOnce(new Error('MCP_STDIO_CLOSE_FAILED')).mockResolvedValue(undefined);
    const connection = new AppConnection({ id: 'stdio', transport: 'stdio', command: 'fixture', args: [], env: {} });
    await connection.getClient();
    await expect(connection.close()).rejects.toThrow('MCP_STDIO_CLOSE_FAILED');
    await expect(connection.close()).resolves.toBeUndefined();
    await expect(connection.close()).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(2);
    await expect(connection.getClient()).rejects.toThrow('MCP_APP_CONNECTION_CLOSED');
  });

  it('inherits execution basics without leaking unrelated host secrets and respects explicit Windows PATH', async () => {
    const env = await stdioAppEnvironment({ Path: 'selected-path', TOKEN: 'invalid-selected-token' },
      { Path: 'host-path', SystemRoot: 'system-root', CINDY_TOKEN: 'invalid-host-token', HTTPS_PROXY: 'invalid-secret-proxy' }, 'win32', 'unused');
    expect(env).toEqual({ PATH: 'selected-path', SYSTEMROOT: 'system-root', TOKEN: 'invalid-selected-token' });
  });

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

describe('stdio tree-close receipt', () => {
  function childFixture(pid: number) {
    const child = Object.assign(new EventEmitter(), { pid, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
      stdin: Object.assign(new EventEmitter(), { end: vi.fn() }), stdout: new EventEmitter() });
    vi.mocked(spawn).mockImplementation(() => {
      queueMicrotask(() => child.emit('spawn'));
      return child as unknown as ChildProcess;
    });
    return child;
  }
  it.each([true, false])('requires a POSIX exit receipt after permission denial (transient=%s)', async transient => {
    const child = childFixture(42_004);
    let probes = 0;
    vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0) throw Object.assign(new Error('group exiting'), { code: ++probes > 1 && transient ? 'ESRCH' : 'EPERM' });
      return true;
    });
    const kill = vi.mocked(killProcessTree).mockReset().mockImplementation((_pid, _child, callback) => callback!(false));
    vi.mocked(child.stdin!.end).mockImplementation(() => {
      child.exitCode = 0; child.emit('exit'); child.emit('close');
      return child.stdin!;
    });
    const transport = new AppStdioTransport({ command: 'fixture', args: [], cwd: os.tmpdir(), env: { PATH: 'fixture-path' } }, 'darwin');
    await transport.start();
    vi.useFakeTimers();
    try {
      const closing = transport.close().then(() => undefined, (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(transient ? 20 : 1_000);
      if (transient) {
        expect(await closing).toBeUndefined();
        expect(kill).not.toHaveBeenCalled();
      } else expect(await closing).toEqual(new Error('MCP_STDIO_CLOSE_FAILED'));
    } finally { vi.useRealTimers(); }
  });

  it('confirms a POSIX group that exits just before the force-kill attempt', async () => {
    const child = childFixture(42_003);
    let forceAttempted = false;
    vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0 && forceAttempted) throw Object.assign(new Error('group gone'), { code: 'ESRCH' });
      return true;
    });
    vi.mocked(killProcessTree).mockReset().mockImplementation((_pid, _child, callback) => {
      forceAttempted = true; callback!(false);
    });
    vi.mocked(child.stdin!.end).mockImplementation(() => {
      child.exitCode = 0; child.emit('exit'); child.emit('close');
      return child.stdin!;
    });
    const transport = new AppStdioTransport({ command: 'fixture', args: [], cwd: os.tmpdir(), env: { PATH: 'fixture-path' } }, 'darwin');
    await transport.start();
    vi.useFakeTimers();
    try {
      const closing = transport.close().then(() => undefined, (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(500);
      expect(await closing).toBeUndefined();
      expect(forceAttempted).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  function windowsJob(receipt?: string) {
    const child = Object.assign(childFixture(42_002), { stderr: new PassThrough(), kill: vi.fn() });
    const spawned = Promise.withResolvers<void>();
    vi.mocked(spawnNative).mockImplementationOnce(() => {
      if (receipt !== undefined) queueMicrotask(() => child.stderr.end(receipt));
      spawned.resolve();
      return child as unknown as ChildProcess;
    });
    const transport = new AppStdioTransport({ command: 'fixture.exe', args: [], cwd: os.tmpdir(), env: {} }, 'win32');
    return { transport, child, spawned: spawned.promise };
  }

  it.each([0, 3])('closes stdin and waits for the Windows job receipt (%s)', async code => {
    const { transport, child } = windowsJob('READY\n');
    await transport.start();
    const closing = transport.close();
    expect(child.stdin.end).toHaveBeenCalledOnce();
    child.emit('close', code);
    if (code === 0) await closing;
    else {
      await expect(closing).rejects.toThrow('MCP_STDIO_CLOSE_FAILED');
      await expect(transport.close()).rejects.toThrow('MCP_STDIO_CLOSE_FAILED');
    }
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('reports a missing Windows tool without confusing startup failure with cleanup failure', async () => {
    const { transport, child } = windowsJob('NOT_FOUND\n');
    await expect(transport.start()).rejects.toThrow('MCP_STDIO_COMMAND_NOT_FOUND');
    child.emit('close', 2);
    await expect(transport.close()).resolves.toBeUndefined();
  });

  it('bounds startup when a Windows supervisor never confirms that it launched the tool', async () => {
    const { transport, child, spawned } = windowsJob();
    vi.useFakeTimers();
    try {
      const starting = expect(transport.start()).rejects.toThrow('MCP_STDIO_START_FAILED');
      await spawned;
      await vi.advanceTimersByTimeAsync(30_000);
      await starting;
      child.emit('close', 2);
      await transport.close();
    } finally { vi.useRealTimers(); }
  });

  it('bounds an unresponsive Windows job and accepts a later confirmed close', async () => {
    const { transport, child } = windowsJob('READY\n');
    await transport.start();
    vi.useFakeTimers();
    try {
      const closing = expect(transport.close()).rejects.toThrow('MCP_STDIO_CLOSE_FAILED');
      await vi.advanceTimersByTimeAsync(3_000);
      await closing;
      expect(child.kill).toHaveBeenCalledOnce();
      child.emit('close', 0);
      await expect(transport.close()).resolves.toBeUndefined();
      expect(child.kill).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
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
