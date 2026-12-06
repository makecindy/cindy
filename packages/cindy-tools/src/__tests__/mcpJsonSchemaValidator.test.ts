import Ajv from 'ajv';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import {
  createMcpJsonSchemaValidator,
  getSharedMcpJsonSchemaValidator,
  prepareStartupGhostToolInputSchema,
  resetSharedMcpJsonSchemaValidatorForTests,
} from '../index.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((close) => close()));
  resetSharedMcpJsonSchemaValidatorForTests();
  vi.restoreAllMocks();
});

function readAjvScopeRetainedCount(ajv: Ajv, prefix: string): number {
  const scope = (ajv as unknown as {
    scope?: { _scope?: Record<string, unknown[]>; _values?: Record<string, Map<unknown, unknown>> };
  }).scope;
  return Math.max(
    scope?._scope?.[prefix]?.length ?? 0,
    scope?._values?.[prefix]?.size ?? 0,
  );
}

describe('MCP shared JSON Schema validator', () => {
  it.each([
    ['int8', -128, 127, -129, 128],
    ['int16', -32_768, 32_767, -32_769, 32_768],
    ['int32', -2_147_483_648, 2_147_483_647, -2_147_483_649, 2_147_483_648],
    ['int64', -(2 ** 63), 2 ** 63 - 1024, -(2 ** 63) - 2048, 2 ** 63],
    ['int128', -(2 ** 127), 2 ** 127 - 2 ** 74, -(2 ** 127) - 2 ** 75, 2 ** 127],
    ['int', -(2 ** 63), 2 ** 63 - 1024, -(2 ** 63) - 2048, 2 ** 63],
    ['uint8', 0, 255, -1, 256],
    ['uint16', 0, 65_535, -1, 65_536],
    ['uint32', 0, 4_294_967_295, -1, 4_294_967_296],
    ['uint64', 0, 2 ** 64 - 2048, -1, 2 ** 64],
    ['uint128', 0, 2 ** 128 - 2 ** 75, -1, 2 ** 128],
    ['uint', 0, 2 ** 64 - 2048, -1, 2 ** 64],
  ] as const)(
    'validates schemars numeric format %s with real bit-width bounds and zero unknown-format warnings',
    (format, minValid, maxValid, belowMin, aboveMax) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const validator = createMcpJsonSchemaValidator();
      const check = validator.getValidator({
        type: 'object',
        properties: {
          value: { type: ['integer', 'null'], format },
        },
        required: ['value'],
      });

      expect(warnSpy).not.toHaveBeenCalled();
      expect(check({ value: minValid }).valid).toBe(true);
      expect(check({ value: maxValid }).valid).toBe(true);
      expect(check({ value: null }).valid).toBe(true);
      expect(check({ value: belowMin }).valid).toBe(false);
      expect(check({ value: aboveMax }).valid).toBe(false);
      expect(check({ value: 1.5 }).valid).toBe(false);
    },
  );

  it('preserves compatibility for exact 64-bit integer 2**53 in MCP clients and startup plugin schemas', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const exactTwoPow53 = 2 ** 53; // 9007199254740992 — exact IEEE-754 integer within int64/uint64

    const validator = createMcpJsonSchemaValidator();
    const checkInt64 = validator.getValidator({
      type: 'object',
      properties: { id: { type: 'integer', format: 'int64' } },
      required: ['id'],
    });
    expect(checkInt64({ id: exactTwoPow53 }).valid).toBe(true);
    expect(checkInt64({ id: -exactTwoPow53 }).valid).toBe(true);
    expect(checkInt64({ id: 2 ** 63 }).valid).toBe(false);

    const checkUint64 = validator.getValidator({
      type: 'object',
      properties: { id: { type: 'integer', format: 'uint64' } },
      required: ['id'],
    });
    expect(checkUint64({ id: exactTwoPow53 }).valid).toBe(true);
    expect(checkUint64({ id: -1 }).valid).toBe(false);
    expect(checkUint64({ id: 2 ** 64 }).valid).toBe(false);

    const startupSchema = prepareStartupGhostToolInputSchema({
      type: 'object',
      properties: {
        cursor: { type: 'integer', format: 'int64' },
        frame: { type: 'integer', format: 'uint64' },
      },
      required: ['cursor', 'frame'],
      additionalProperties: false,
    })!;
    expect(startupSchema.safeParse({ args: { cursor: exactTwoPow53, frame: exactTwoPow53 } }).success).toBe(true);
    expect(startupSchema.safeParse({ args: { cursor: 2 ** 63, frame: 0 } }).success).toBe(false);
    expect(startupSchema.safeParse({ args: { cursor: 0, frame: -1 } }).success).toBe(false);
    expect(startupSchema.safeParse({ args: { cursor: 0, frame: 2 ** 64 } }).success).toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('keeps standard ajv-formats active and does not silence genuinely unknown formats', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const validator = createMcpJsonSchemaValidator();

    const standardCheck = validator.getValidator({
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' },
        ratio: { type: 'number', format: 'float' },
      },
      required: ['id', 'ratio'],
    });
    expect(warnSpy).not.toHaveBeenCalled();
    expect(standardCheck({ id: '550e8400-e29b-41d4-a716-446655440000', ratio: 0.5 }).valid).toBe(true);
    expect(standardCheck({ id: 'not-a-uuid', ratio: 0.5 }).valid).toBe(false);

    validator.getValidator({
      type: 'object',
      properties: { custom: { type: 'string', format: 'x-unregistered-format' } },
    });
    expect(
      warnSpy.mock.calls.some((args) => args.map(String).join(' ').includes('unknown format "x-unregistered-format"')),
    ).toBe(true);
  });

  it('deduplicates compilation with bounded LRU eviction and isolates $id collisions', () => {
    const compileSpy = vi.spyOn(Ajv.prototype, 'compile');
    const validator = createMcpJsonSchemaValidator({ maxCacheEntries: 2 });

    const schemaA = { type: 'object' as const, properties: { a: { type: 'integer' as const, format: 'uint32' } }, required: ['a'] };
    const schemaAReordered = { required: ['a'], properties: { a: { format: 'uint32', type: 'integer' as const } }, type: 'object' as const };
    const schemaB = { type: 'object' as const, properties: { b: { type: 'integer' as const, format: 'uint64' } }, required: ['b'] };
    const schemaC = { type: 'object' as const, properties: { c: { type: 'integer' as const, format: 'uint16' } }, required: ['c'] };

    validator.getValidator(schemaA);
    validator.getValidator(schemaAReordered);
    expect(compileSpy).toHaveBeenCalledTimes(1);

    validator.getValidator(schemaB);
    expect(compileSpy).toHaveBeenCalledTimes(2);

    // Touch schemaA so schemaB becomes least-recently-used; inserting schemaC evicts schemaB.
    validator.getValidator(schemaA);
    validator.getValidator(schemaC);
    expect(compileSpy).toHaveBeenCalledTimes(3);

    validator.getValidator(schemaA);
    expect(compileSpy).toHaveBeenCalledTimes(3);

    validator.getValidator(schemaB);
    expect(compileSpy).toHaveBeenCalledTimes(4);

    // Distinct schemas carrying the same $id must validate independently without collision.
    const idV1 = validator.getValidator({
      $id: 'urn:cindy:test:output',
      type: 'object',
      properties: { count: { type: 'integer', format: 'uint8' } },
      required: ['count'],
    });
    const idV2 = validator.getValidator({
      $id: 'urn:cindy:test:output',
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
    });
    expect(idV1({ count: 255 }).valid).toBe(true);
    expect(idV1({ count: 256 }).valid).toBe(false);
    expect(idV2({ label: 'ok' }).valid).toBe(true);
    expect(idV2({ count: 1 }).valid).toBe(false);
  });

  it('isolates compilation Ajv scopes so eviction, repeated oversized schemas, and failed compilations never accumulate state', () => {
    const compileSpy = vi.spyOn(Ajv.prototype, 'compile');
    const validator = createMcpJsonSchemaValidator({
      maxCacheEntries: 2,
      maxCacheableSchemaChars: 120,
    });

    // 1. Trigger real LRU evictions across 6 distinct cacheable schemas (< 120 chars each).
    const cachedSchemas = Array.from({ length: 6 }, (_, i) => ({
      type: 'object' as const,
      properties: { [`k${i}`]: { type: 'integer' as const, format: 'uint32' } },
    }));
    for (const schema of cachedSchemas) {
      validator.getValidator(schema);
    }
    // Verify the last 2 schemas actually reside in the LRU cache (0 extra compiles).
    validator.getValidator(cachedSchemas[4]);
    validator.getValidator(cachedSchemas[5]);
    expect(compileSpy).toHaveBeenCalledTimes(6);

    // 2. Repeat an oversized uncacheable schema (> 120 chars) several times.
    const largeSchema = {
      type: 'object' as const,
      properties: {
        delivered_count: { type: 'integer' as const, format: 'uint32', description: 'x'.repeat(160) },
      },
      required: ['delivered_count'],
    };
    for (let i = 0; i < 3; i += 1) {
      const checkLarge = validator.getValidator(largeSchema);
      expect(checkLarge({ delivered_count: 10 }).valid).toBe(true);
      expect(checkLarge({ delivered_count: -1 }).valid).toBe(false);
    }

    // 3. Trigger repeated compilation failures.
    const invalidSchema = {
      type: 'object' as const,
      properties: { bad: { $ref: '#/definitions/missing_target' } },
    };
    for (let i = 0; i < 2; i += 1) {
      expect(() => validator.getValidator(invalidSchema)).toThrow();
    }

    // Evicted earliest schema must recompile; surviving cached schema still hits cache.
    validator.getValidator(cachedSchemas[5]);
    expect(compileSpy).toHaveBeenCalledTimes(11);
    validator.getValidator(cachedSchemas[0]);
    expect(compileSpy).toHaveBeenCalledTimes(12);

    // Every cache-miss compilation must run on its own isolated Ajv instance with at most 1 schema/validator in scope.
    const ajvInstances = compileSpy.mock.contexts as Ajv[];
    expect(ajvInstances).toHaveLength(12);
    expect(new Set(ajvInstances).size).toBe(12);
    for (const instance of ajvInstances) {
      expect(readAjvScopeRetainedCount(instance, 'schema')).toBeLessThanOrEqual(1);
      expect(readAjvScopeRetainedCount(instance, 'validate')).toBeLessThanOrEqual(1);
    }
  });

  it('handles shared sub-schema DAG references safely', () => {
    const sharedU32 = { type: 'integer' as const, format: 'uint32' };
    const validator = createMcpJsonSchemaValidator();
    const checkDag = validator.getValidator({
      type: 'object',
      properties: { first: sharedU32, second: sharedU32 },
      required: ['first', 'second'],
    });
    expect(checkDag({ first: 1, second: 2 }).valid).toBe(true);
    expect(checkDag({ first: -1, second: 2 }).valid).toBe(false);
  });

  it('works with real MCP Client output validation and prepareStartupGhostToolInputSchema', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const compileSpy = vi.spyOn(Ajv.prototype, 'compile');

    const outputSchema = {
      type: 'object' as const,
      properties: {
        delivered_count: { type: 'integer' as const, format: 'uint32' },
        elapsed_ms: { type: 'integer' as const, format: 'uint64' },
      },
      required: ['delivered_count', 'elapsed_ms'],
    };

    let nextResult: CallToolResult = {
      content: [],
      structuredContent: { delivered_count: 2, elapsed_ms: 2 ** 53 },
    };

    const server = new Server(
      { name: 'schemars-fixture', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [{ name: 'measure', inputSchema: { type: 'object' }, outputSchema }],
    }));
    server.setRequestHandler(CallToolRequestSchema, () => nextResult);

    const client = new Client(
      { name: 'schemars-client', version: '1.0.0' },
      { jsonSchemaValidator: getSharedMcpJsonSchemaValidator() },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    cleanups.push(() => client.close(), () => server.close());

    await client.listTools();
    await expect(client.callTool({ name: 'measure' })).resolves.toMatchObject({
      structuredContent: { delivered_count: 2, elapsed_ms: 2 ** 53 },
    });

    nextResult = {
      content: [],
      structuredContent: { delivered_count: -1, elapsed_ms: 15 },
    };
    await expect(client.callTool({ name: 'measure' })).rejects.toThrow('Structured content does not match');

    // Startup ghost tool schema preparation reuses the same shared validator and enforces uint32 bounds.
    const pluginParams = {
      type: 'object',
      properties: { retries: { type: 'integer', format: 'uint32' } },
      required: ['retries'],
      additionalProperties: false,
    };
    const startupSchema1 = prepareStartupGhostToolInputSchema(pluginParams)!;
    const startupSchema2 = prepareStartupGhostToolInputSchema(pluginParams)!;
    expect(startupSchema1.safeParse({ args: { retries: 0 } }).success).toBe(true);
    expect(startupSchema1.safeParse({ args: { retries: -1 } }).success).toBe(false);
    expect(startupSchema2.safeParse({ args: { retries: 4_294_967_296 } }).success).toBe(false);

    expect(warnSpy).not.toHaveBeenCalled();
    // 1 compile for MCP Client outputSchema + 1 compile shared across both startup schema preparations.
    expect(compileSpy).toHaveBeenCalledTimes(2);
  });
});
