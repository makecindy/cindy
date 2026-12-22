import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { jsonObjectArg } from '../json-object-arg.js';

describe('jsonObjectArg — runtime coercion', () => {
  const schema = z.object({ args: jsonObjectArg('desc') });

  it('passes through a real object unchanged', () => {
    const r = schema.safeParse({ args: { prompt: 'hi', n: 1 } });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.args).toEqual({ prompt: 'hi', n: 1 });
  });

  it('parses a JSON-stringified object back into an object', () => {
    const r = schema.safeParse({ args: JSON.stringify({ prompt: 'x'.repeat(3000) }) });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(typeof r.data.args).toBe('object');
      expect((r.data.args as { prompt: string }).prompt).toHaveLength(3000);
    }
  });

  it('rejects a string that is not valid JSON (keeps original error semantics)', () => {
    expect(schema.safeParse({ args: 'not json at all' }).success).toBe(false);
  });

  it('rejects a JSON string that parses to a non-object (e.g. a number)', () => {
    expect(schema.safeParse({ args: '42' }).success).toBe(false);
  });

  it('treats a null args field as an empty object (host collapses {} into null)', () => {
    const r = schema.safeParse({ args: null });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.args).toEqual({});
  });

  it('accepts an omitted args field (no-parameter tools called without args)', () => {
    const r = schema.safeParse({});
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.args).toBeUndefined();
  });
});

async function makeEchoHarness() {
  const server = new McpServer({ name: 'json-object-arg-test', version: '0.0.0' });
  server.tool(
    'call_tool',
    'echo back received args for assertions',
    { name: z.string(), args: jsonObjectArg('工具参数(JSON 对象)。') },
    async ({ name, args }) => ({
      content: [{ type: 'text' as const, text: JSON.stringify({ name, argsType: typeof args, args }) }],
    }),
  );

  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'json-object-arg-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  return {
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
    },
  };
}

function readEcho(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }) {
  const text = result.content.find((c) => c.type === 'text')?.text ?? '';
  return JSON.parse(text) as { name: string; argsType: string; args: unknown };
}

describe('jsonObjectArg — end-to-end through real MCP SDK validation (issue #350)', () => {
  it('accepts a long STRINGIFIED args payload and delivers it to the handler as an object', async () => {
    const h = await makeEchoHarness();
    try {
      const longPrompt = 'a'.repeat(2500);
      const result = (await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'schedule_create', args: JSON.stringify({ prompt: longPrompt, cron: '0 9 * * *' }) },
      })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };

      expect(result.isError ?? false).toBe(false);
      const echo = readEcho(result);
      expect(echo.argsType).toBe('object');
      expect((echo.args as { prompt: string }).prompt).toHaveLength(2500);
      expect((echo.args as { cron: string }).cron).toBe('0 9 * * *');
    } finally {
      await h.cleanup();
    }
  });

  it('still accepts a normal object args payload', async () => {
    const h = await makeEchoHarness();
    try {
      const result = (await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'schedule_create', args: { prompt: 'short', cron: '* * * * *' } },
      })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
      expect(result.isError ?? false).toBe(false);
      expect(readEcho(result).argsType).toBe('object');
    } finally {
      await h.cleanup();
    }
  });

  it('rejects a non-JSON string at the entry schema (no silent pass-through of garbage)', async () => {
    const h = await makeEchoHarness();
    try {
      const result = (await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'schedule_create', args: 'this is not json' },
      })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
      expect(result.isError).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it('accepts a call that omits args entirely (no-parameter tool, e.g. memory_list)', async () => {
    const h = await makeEchoHarness();
    try {
      const result = (await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'memory_list' },
      })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
      expect(result.isError ?? false).toBe(false);
      const echo = readEcho(result);
      expect(echo.name).toBe('memory_list');
      expect(echo.argsType).toBe('undefined');
    } finally {
      await h.cleanup();
    }
  });

  it('accepts the null args the host produces from an empty-object args payload', async () => {
    const h = await makeEchoHarness();
    try {
      const result = (await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'memory_list', args: null },
      })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
      expect(result.isError ?? false).toBe(false);
      expect(readEcho(result).argsType).toBe('object');
    } finally {
      await h.cleanup();
    }
  });
});

async function inputSchemaOf(shape: z.ZodRawShape): Promise<unknown> {
  const server = new McpServer({ name: 'schema-probe', version: '0.0.0' });
  server.tool('call_tool', 'probe', shape, async () => ({ content: [] }));
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'schema-probe-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  try {
    const { tools } = await client.listTools();
    return tools.find((t) => t.name === 'call_tool')?.inputSchema;
  } finally {
    await client.close();
    await server.close();
  }
}

describe('jsonObjectArg — model-facing JSON Schema is byte-identical to legacy z.record', () => {
  const descriptions = [
    '工具参数(JSON 对象)。不确定 schema 时可先传 {} 触发错误反馈。',
    '工具参数（JSON 对象）。不确定 schema 时可先传 {} 触发错误反馈。',
    'Arguments object for the tool',
  ];

  for (const desc of descriptions) {
    it(`stays identical for: ${desc.slice(0, 16)}…`, async () => {
      const legacy = await inputSchemaOf({
        name: z.string().describe('t'),
        args: z
          .record(z.string(), z.unknown())
          .describe(`${desc}（传 JSON 对象本身，不要序列化成字符串）`)
          .optional(),
      });
      const next = await inputSchemaOf({
        name: z.string().describe('t'),
        args: jsonObjectArg(desc),
      });
      expect(JSON.stringify(next)).toBe(JSON.stringify(legacy));
      const schema = next as { required?: string[]; properties: Record<string, { type?: string }> };
      expect(schema.required ?? []).not.toContain('args');
      expect(schema.properties.args.type).toBe('object');
    });
  }
});
