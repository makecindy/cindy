import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  coerceArgsForJsonSchema,
  coerceArgsForZodSchema,
  parseStrictBooleanString,
  parseStrictNumberString,
} from '../shared/coerceSchemaArgs.js';

describe('parseStrictNumberString / parseStrictBooleanString', () => {
  it('parses finite decimal numbers and rejects non-numeric or unsafe integer strings', () => {
    expect(parseStrictNumberString('20000')).toBe(20000);
    expect(parseStrictNumberString(' -42 ')).toBe(-42);
    expect(parseStrictNumberString('0')).toBe(0);
    expect(parseStrictNumberString('-0')).toBe(0);
    expect(parseStrictNumberString('1.5')).toBe(1.5);
    expect(parseStrictNumberString('1e3')).toBe(1000);

    expect(parseStrictNumberString('')).toBeUndefined();
    expect(parseStrictNumberString('   ')).toBeUndefined();
    expect(parseStrictNumberString('NaN')).toBeUndefined();
    expect(parseStrictNumberString('Infinity')).toBeUndefined();
    expect(parseStrictNumberString('-Infinity')).toBeUndefined();
    expect(parseStrictNumberString('1e999')).toBeUndefined();
    expect(parseStrictNumberString('0x10')).toBeUndefined();
    expect(parseStrictNumberString('12px')).toBeUndefined();
    expect(parseStrictNumberString('1_000')).toBeUndefined();
    expect(parseStrictNumberString('9007199254740993')).toBeUndefined();
    for (const raw of ['9007199254740993.0', '9007199254740993e0', '-9007199254740993e0', '1e20']) {
      expect(parseStrictNumberString(raw)).toBeUndefined();
      expect(coerceArgsForZodSchema(raw, z.number())).toBe(raw);
      expect(coerceArgsForJsonSchema(raw, { type: 'number' })).toBe(raw);
    }
    expect(parseStrictNumberString('9007199254740991.0')).toBe(Number.MAX_SAFE_INTEGER);
    expect(parseStrictNumberString('9007199254740991e0')).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('parses only true/false strings for booleans', () => {
    expect(parseStrictBooleanString('true')).toBe(true);
    expect(parseStrictBooleanString('false')).toBe(false);
    expect(parseStrictBooleanString(' TRUE ')).toBe(true);
    expect(parseStrictBooleanString('False')).toBe(false);

    expect(parseStrictBooleanString('1')).toBeUndefined();
    expect(parseStrictBooleanString('0')).toBeUndefined();
    expect(parseStrictBooleanString('yes')).toBeUndefined();
    expect(parseStrictBooleanString('')).toBeUndefined();
  });
});

describe('coerceArgsForZodSchema', () => {
  it('coerces nested numbers, integers, booleans, literals, arrays, tuples, records, and wrappers', () => {
    const schema = z.strictObject({
      maxChars: z.number().int().nonnegative().optional(),
      ratio: z.number().nullable().default(1),
      includeScreenshot: z.boolean().optional(),
      forcedFalse: z.literal(false).optional(),
      coords: z.tuple([z.number(), z.number()]).optional(),
      counts: z.array(z.number().int()).optional(),
      flags: z.record(z.string(), z.boolean()).optional(),
      nested: z.object({
        timeoutMs: z.number().int().positive(),
        keep: z.boolean(),
      }).optional(),
      label: z.string(),
    });

    const input = {
      maxChars: '20000',
      ratio: '1.25',
      includeScreenshot: 'false',
      forcedFalse: 'false',
      coords: ['10', '20.5'],
      counts: ['1', '2', '3'],
      flags: { a: 'true', b: 'false' },
      nested: { timeoutMs: '8000', keep: 'true' },
      label: '12345',
    };

    const coerced = coerceArgsForZodSchema(input, schema);
    expect(coerced).toEqual({
      maxChars: 20000,
      ratio: 1.25,
      includeScreenshot: false,
      forcedFalse: false,
      coords: [10, 20.5],
      counts: [1, 2, 3],
      flags: { a: true, b: false },
      nested: { timeoutMs: 8000, keep: true },
      label: '12345',
    });
    expect(schema.safeParse(coerced).success).toBe(true);
  });

  it('never coerces strings when the target schema allows string, unknown, or any', () => {
    const schema = z.object({
      strOrNum: z.union([z.string(), z.number()]),
      strOrBool: z.union([z.string(), z.boolean()]),
      dyn: z.unknown(),
      free: z.any(),
      bag: z.record(z.string(), z.unknown()),
      numOrBool: z.union([z.number(), z.boolean()]),
    });

    const input = {
      strOrNum: '42',
      strOrBool: 'true',
      dyn: '100',
      free: 'false',
      bag: { timeoutMs: '5000', enabled: 'true' },
      numOrBool: '7',
    };

    expect(coerceArgsForZodSchema(input, schema)).toEqual({
      strOrNum: '42',
      strOrBool: 'true',
      dyn: '100',
      free: 'false',
      bag: { timeoutMs: '5000', enabled: 'true' },
      numOrBool: 7,
    });
  });

  it('coerces discriminated unions, intersections, and lazy recursive schemas without mutating inputs', () => {
    const actionSchema = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('wait'), timeoutMs: z.number().int().positive() }),
      z.object({ kind: z.literal('type'), text: z.string(), slowly: z.boolean().optional() }),
    ]);
    const combinedSchema = z.intersection(
      z.object({ pid: z.number().int() }),
      z.object({ active: z.boolean() }),
    );
    interface TreeNode {
      count: number;
      child?: TreeNode;
    }
    const treeSchema: z.ZodType<TreeNode> = z.lazy(() => z.object({
      count: z.number().int(),
      child: treeSchema.optional(),
    }));

    const waitInput = { kind: 'wait', timeoutMs: '8000' };
    expect(coerceArgsForZodSchema(waitInput, actionSchema)).toEqual({ kind: 'wait', timeoutMs: 8000 });
    expect(waitInput.timeoutMs).toBe('8000');

    expect(coerceArgsForZodSchema({ kind: 'type', text: '123', slowly: 'true' }, actionSchema)).toEqual({
      kind: 'type',
      text: '123',
      slowly: true,
    });

    expect(coerceArgsForZodSchema({ pid: '12', active: 'false' }, combinedSchema)).toEqual({
      pid: 12,
      active: false,
    });

    expect(coerceArgsForZodSchema({ count: '1', child: { count: '2' } }, treeSchema)).toEqual({
      count: 1,
      child: { count: 2 },
    });
  });

  it('returns the same reference when no coercion is needed and leaves invalid strings for Zod', () => {
    const schema = z.object({
      limit: z.number().int().positive(),
      enabled: z.boolean(),
    });

    const alreadyTyped = { limit: 10, enabled: true };
    expect(coerceArgsForZodSchema(alreadyTyped, schema)).toBe(alreadyTyped);

    const invalid = { limit: 'abc', enabled: '1' };
    const after = coerceArgsForZodSchema(invalid, schema);
    expect(after).toBe(invalid);
    expect(schema.safeParse(after).success).toBe(false);

    expect(coerceArgsForZodSchema({ limit: '10', enabled: 'true' }, schema, { booleans: false })).toEqual({
      limit: 10,
      enabled: 'true',
    });
  });

  it('handles __proto__ keys without mutating Object.prototype', () => {
    const schema = z.object({ limit: z.number().int() });
    const raw = JSON.parse('{"limit":"5","__proto__":{"polluted":true}}') as Record<string, unknown>;
    const coerced = coerceArgsForZodSchema(raw, schema);
    expect(coerced.limit).toBe(5);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });
});

describe('coerceArgsForJsonSchema', () => {
  it('preserves ambiguous object and array union inputs, including permissive and referenced branches', () => {
    const objectBranch = { type: 'object', properties: { value: { type: 'number' } } };
    const arrayBranch = { type: 'array', items: { type: 'number' } };
    for (const keyword of ['anyOf', 'oneOf']) {
      for (const alternate of [{}, true, { $ref: '#/$defs/free' }]) {
        const objectInput = { value: '123' };
        const arrayInput = ['123'];
        expect(coerceArgsForJsonSchema(objectInput, {
          $defs: { free: {} }, [keyword]: [objectBranch, alternate],
        })).toBe(objectInput);
        expect(coerceArgsForJsonSchema(arrayInput, {
          $defs: { free: {} }, [keyword]: [arrayBranch, alternate],
        })).toBe(arrayInput);
      }
    }
    const input = { kind: 'wait', value: '123' };
    expect(coerceArgsForJsonSchema(input, {
      anyOf: [
        { type: 'object', properties: { kind: { const: 'wait' }, value: { type: 'number' } } },
        {},
      ],
    })).toBe(input);
    expect(coerceArgsForJsonSchema(['123'], {
      anyOf: [arrayBranch, { type: 'null' }],
    })).toEqual([123]);
  });

  it('uses additionalProperties only for undeclared fields', () => {
    expect(coerceArgsForJsonSchema({ query: '123', denied: '456', extra: '789' }, {
      type: 'object',
      properties: { query: true, denied: false },
      additionalProperties: { type: 'number' },
    })).toEqual({ query: '123', denied: '456', extra: 789 });
  });

  it('coerces numbers and booleans across properties, items, $ref, allOf, and nullable anyOf', () => {
    const schema = {
      type: 'object',
      $defs: {
        range: {
          type: 'object',
          properties: {
            start: { type: 'integer' },
            inclusive: { type: 'boolean' },
          },
        },
      },
      properties: {
        limit: { type: 'integer' },
        dryRun: { type: ['boolean', 'null'] },
        idOrNum: { type: ['string', 'integer'] },
        range: { $ref: '#/$defs/range' },
        optionalBox: {
          anyOf: [
            { type: 'object', properties: { width: { type: 'number' } } },
            { type: 'null' },
          ],
        },
        steps: {
          type: 'array',
          items: {
            oneOf: [
              { type: 'object', properties: { kind: { const: 'wait' }, timeoutMs: { type: 'integer' } } },
              { type: 'object', properties: { kind: { const: 'type' }, text: { type: 'string' } } },
            ],
          },
        },
        untyped: {},
      },
    };

    expect(coerceArgsForJsonSchema({
      limit: '25',
      dryRun: 'true',
      idOrNum: '99',
      range: { start: '3', inclusive: 'false' },
      optionalBox: { width: '1280' },
      steps: [
        { kind: 'wait', timeoutMs: '8000' },
        { kind: 'type', text: '8000' },
      ],
      untyped: '42',
    }, schema)).toEqual({
      limit: 25,
      dryRun: true,
      idOrNum: '99',
      range: { start: 3, inclusive: false },
      optionalBox: { width: 1280 },
      steps: [
        { kind: 'wait', timeoutMs: 8000 },
        { kind: 'type', text: '8000' },
      ],
      untyped: '42',
    });
  });
});
