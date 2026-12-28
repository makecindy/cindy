import v8 from 'node:v8';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Logger } from '@cindy/maker-core';

const probe = vi.hoisted(() => ({ retainedHeap: vi.fn((): number | undefined => undefined) }));
vi.mock('../../process-monitor/v8-retained-heap.js', () => ({ readV8RetainedHeapBytes: probe.retainedHeap }));
vi.mock('../../process-monitor/v8-code-space.js', () => ({
  V8_CODE_RANGE_LIMIT_BYTES: undefined,
  readV8CodeSpace: () => ({ usedBytes: 0, committedBytes: 0 }),
}));

import { startCodexHttpBridge, type CodexHttpBridge } from '../codexHttpBridge.desktop.js';

const HEAP_LIMIT = 4 * 1024 ** 3;
const logger: Logger = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger,
};

let bridge: CodexHttpBridge;
const clients: Client[] = [];

beforeEach(async () => {
  vi.spyOn(v8, 'getHeapStatistics').mockImplementation(() => ({
    used_heap_size: 0.6 * HEAP_LIMIT, heap_size_limit: HEAP_LIMIT,
  }) as ReturnType<typeof v8.getHeapStatistics>);
  const createServer = () => {
    const server = new McpServer({ name: 'cindy_test', version: '1.0.0' });
    server.tool('ping', {}, async () => ({ content: [{ type: 'text' as const, text: 'pong' }] }));
    return server;
  };
  bridge = await startCodexHttpBridge({
    serverFactories: { first: createServer, second: createServer, third: createServer },
    ownedTransportIdleTimeoutMs: 0,
    ownedTransportHandshakeGraceMs: 0,
    sweepIntervalMs: 60_000,
    logger,
  });
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()));
  await bridge.shutdown();
  vi.restoreAllMocks();
});

async function connect(serverName: string): Promise<Client> {
  const client = new Client({ name: 'heap-pressure-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(
    new URL(`${bridge.url(serverName)}?instance=instance-1`),
    { requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } } },
  ));
  clients.push(client);
  return client;
}

it.each([
  { state: 'uncollected garbage', retained: 0.27, connections: 3 },
  { state: 'retained objects', retained: 0.6, connections: 1 },
])('leaves $connections idle tool connections when the heap is filled by $state', async ({ retained, connections }) => {
  probe.retainedHeap.mockReturnValue(retained * HEAP_LIMIT);
  await connect('first');
  await connect('second');
  const active = await connect('third');
  await active.listTools();
  await vi.waitFor(() => expect(bridge.mcpSessionCount()).toBe(connections));
});
