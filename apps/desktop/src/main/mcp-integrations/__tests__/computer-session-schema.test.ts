import Ajv from 'ajv';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';

const { nextClientTransport } = vi.hoisted(() => ({
  nextClientTransport: {
    factory: null as null | (() => InMemoryTransport & { stderr?: PassThrough }),
  },
}));

vi.mock('../../../shared/brandRegion.js', () => ({ CURRENT_CINDY_REGION: 'cn' }));
vi.mock('../../linuxPasswordStore.js', () => ({ linuxDesktopIdentity: vi.fn(() => '') }));
vi.mock('../../input-handoff/macDriver.js', () => ({ isSecureInputTarget: vi.fn(async () => false) }));
vi.mock('../../maker-host/outbound-proxy-resolver.js', () => ({
  resolveDesktopOutboundProxy: vi.fn(async () => undefined),
}));
vi.mock('electron', () => ({
  app: {
    getAppPath: () => process.cwd(),
    getPath: vi.fn(() => '/tmp'),
  },
  powerMonitor: {
    getSystemIdleTime: () => 3600,
    getSystemIdleState: () => 'active',
    on: vi.fn(),
  },
}));
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: vi.fn().mockImplementation(() => {
    if (!nextClientTransport.factory) {
      throw new Error('Test did not register a fake cua-driver MCP transport');
    }
    return nextClientTransport.factory();
  }),
}));

import { resetSharedMcpJsonSchemaValidatorForTests } from 'cindy-tools/json-schema-validator';
import {
  callComputerDriverTool,
  cleanupAllComputerDriverSessions,
} from '../computer.desktop.js';

function makeDriverOutputSchema(versionTag: 'v1' | 'v2' = 'v1'): NonNullable<Tool['outputSchema']> {
  return {
    type: 'object',
    anyOf: [
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', enum: ['satisfied', 'unsatisfied', 'unknown'] },
          elapsed_ms: { type: 'integer', format: 'uint64' },
          seq_id: { type: 'integer', format: 'int64' },
          signed_offset: { type: 'integer', format: 'int' },
          delivery: {
            type: ['object', 'null'],
            additionalProperties: false,
            properties: {
              mode: { type: 'string' },
              delivered_count: { type: ['integer', 'null'], format: 'uint32' },
              ...(versionTag === 'v2'
                ? { schema_revision: { type: 'integer', format: 'uint16' } }
                : {}),
            },
            required: ['mode', ...(versionTag === 'v2' ? ['schema_revision'] : [])],
          },
        },
        required: ['status', 'elapsed_ms'],
      },
    ],
  };
}

const activeServers: Server[] = [];

afterEach(async () => {
  nextClientTransport.factory = null;
  await cleanupAllComputerDriverSessions();
  await Promise.allSettled(activeServers.splice(0).map((server) => server.close()));
  resetSharedMcpJsonSchemaValidatorForTests();
  vi.restoreAllMocks();
});

function installFakeDriverMcpServer(options: {
  getTools: () => Tool[];
  onCall: (name: string, args: Record<string, unknown>) => CallToolResult;
}): void {
  nextClientTransport.factory = () => {
    const server = new Server(
      { name: 'fake-cua-driver', version: '0.23.2' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: options.getTools(),
    }));
    server.setRequestHandler(CallToolRequestSchema, (request) =>
      options.onCall(
        request.params.name,
        (request.params.arguments ?? {}) as Record<string, unknown>,
      ),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    activeServers.push(server);
    void server.connect(serverTransport);
    return Object.assign(clientTransport, { stderr: new PassThrough() });
  };
}

describe('Computer Use cua-driver MCP session schema validation (real MCP Client + Ajv)', () => {
  it('compiles schemars uint32/uint64 outputSchemas once with zero unknown-format warnings and enforces numeric bounds', async () => {
    let nextResult: CallToolResult = {
      content: [],
      structuredContent: {
        status: 'satisfied',
        elapsed_ms: 42,
        delivery: { mode: 'background', delivered_count: 3 },
      },
    };
    let schemaVersion: 'v1' | 'v2' = 'v1';

    installFakeDriverMcpServer({
      getTools: () => [
        {
          name: 'verify_state',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: makeDriverOutputSchema(schemaVersion),
        },
      ],
      onCall: () => nextResult,
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const compileSpy = vi.spyOn(Ajv.prototype, 'compile');

    // Session 1: valid uint32/uint64 values pass without any unknown-format warnings.
    const first = await callComputerDriverTool('verify_state', {}, { sessionId: 'schema-sess-1' });
    expect(first).toEqual({
      status: 'satisfied',
      elapsed_ms: 42,
      delivery: { mode: 'background', delivered_count: 3 },
    });

    // Nullable uint32 + exact IEEE-754 2**53 + Rust u64::MAX / i64::MAX JSON.parse values pass.
    const parsedU64Max = JSON.parse('18446744073709551615') as number;
    const parsedI64Max = JSON.parse('9223372036854775807') as number;
    nextResult = {
      content: [],
      structuredContent: {
        status: 'satisfied',
        elapsed_ms: 2 ** 53,
        seq_id: parsedI64Max,
        signed_offset: parsedI64Max,
        delivery: { mode: 'background', delivered_count: null },
      },
    };
    await expect(
      callComputerDriverTool('verify_state', {}, { sessionId: 'schema-sess-1' }),
    ).resolves.toMatchObject({ elapsed_ms: 2 ** 53, seq_id: parsedI64Max, signed_offset: parsedI64Max });

    nextResult = {
      content: [],
      structuredContent: {
        status: 'satisfied',
        elapsed_ms: parsedU64Max,
        delivery: { mode: 'background', delivered_count: 4_294_967_295 },
      },
    };
    await expect(
      callComputerDriverTool('verify_state', {}, { sessionId: 'schema-sess-1' }),
    ).resolves.toMatchObject({ elapsed_ms: parsedU64Max, delivery: { delivered_count: 4_294_967_295 } });

    // Out-of-range uint32 (-1 and 2^32) and uint64 (-1 and 2^65) must fail output validation.
    for (const badContent of [
      { status: 'satisfied', elapsed_ms: 1, delivery: { mode: 'background', delivered_count: -1 } },
      { status: 'satisfied', elapsed_ms: 1, delivery: { mode: 'background', delivered_count: 4_294_967_296 } },
      { status: 'satisfied', elapsed_ms: -1, delivery: { mode: 'background', delivered_count: 0 } },
      { status: 'satisfied', elapsed_ms: 2 ** 65, delivery: { mode: 'background', delivered_count: 0 } },
    ]) {
      nextResult = { content: [], structuredContent: badContent };
      await expect(
        callComputerDriverTool('verify_state', {}, { sessionId: 'schema-sess-1' }),
      ).rejects.toMatchObject({ code: 'DRIVER_OUTPUT_SCHEMA_MISMATCH' });
    }

    // Session 2 with identical schema reuses the cached validator: still 1 total compile.
    nextResult = {
      content: [],
      structuredContent: {
        status: 'satisfied',
        elapsed_ms: 7,
        delivery: { mode: 'background', delivered_count: 1 },
      },
    };
    await expect(
      callComputerDriverTool('verify_state', {}, { sessionId: 'schema-sess-2' }),
    ).resolves.toMatchObject({ elapsed_ms: 7 });

    const unknownFormatWarnings = warnSpy.mock.calls
      .map((args) => args.map(String).join(' '))
      .filter((msg) => msg.includes('unknown format'));
    expect(unknownFormatWarnings).toEqual([]);
    expect(compileSpy).toHaveBeenCalledTimes(1);

    // Driver upgrade changes the schema: session 3 compiles the updated schema and enforces the new uint16 field.
    schemaVersion = 'v2';
    nextResult = {
      content: [],
      structuredContent: {
        status: 'satisfied',
        elapsed_ms: 9,
        delivery: { mode: 'background', delivered_count: 1, schema_revision: 70_000 },
      },
    };
    await expect(
      callComputerDriverTool('verify_state', {}, { sessionId: 'schema-sess-3' }),
    ).rejects.toMatchObject({ code: 'DRIVER_OUTPUT_SCHEMA_MISMATCH' });
    expect(compileSpy).toHaveBeenCalledTimes(2);
  });
});
