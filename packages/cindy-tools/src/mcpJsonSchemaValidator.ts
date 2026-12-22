import Ajv, { type FormatDefinition } from 'ajv';
import addFormats from 'ajv-formats';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type {
  JsonSchemaType,
  JsonSchemaValidator,
  jsonSchemaValidator,
} from '@modelcontextprotocol/sdk/validation/index.js';

const MIN_INT8 = -(2 ** 7);
const MAX_INT8 = 2 ** 7 - 1;
const MIN_INT16 = -(2 ** 15);
const MAX_INT16 = 2 ** 15 - 1;
const MIN_INT64 = -(2 ** 63);
const MAX_INT64_IEEE754 = 2 ** 63;
const MIN_INT128 = -(2 ** 127);
const MAX_INT128_IEEE754 = 2 ** 127;

const MAX_UINT8 = 2 ** 8 - 1;
const MAX_UINT16 = 2 ** 16 - 1;
const MAX_UINT32 = 2 ** 32 - 1;
const MAX_UINT64_IEEE754 = 2 ** 64;
const MAX_UINT128_IEEE754 = 2 ** 128;

const DEFAULT_MAX_CACHED_VALIDATORS = 256;
const DEFAULT_MAX_CACHEABLE_SCHEMA_CHARS = 65_536;
const MAX_CACHEABLE_SCHEMA_DEPTH = 64;

function isIntInRange(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

export const MCP_NUMERIC_SCHEMA_FORMATS: Readonly<Record<string, FormatDefinition<number>>> = {
  int8: { type: 'number', validate: (value) => isIntInRange(value, MIN_INT8, MAX_INT8) },
  int16: { type: 'number', validate: (value) => isIntInRange(value, MIN_INT16, MAX_INT16) },
  int: { type: 'number', validate: (value) => isIntInRange(value, MIN_INT64, MAX_INT64_IEEE754) },
  int128: { type: 'number', validate: (value) => isIntInRange(value, MIN_INT128, MAX_INT128_IEEE754) },
  uint8: { type: 'number', validate: (value) => isIntInRange(value, 0, MAX_UINT8) },
  uint16: { type: 'number', validate: (value) => isIntInRange(value, 0, MAX_UINT16) },
  uint32: { type: 'number', validate: (value) => isIntInRange(value, 0, MAX_UINT32) },
  uint64: { type: 'number', validate: (value) => isIntInRange(value, 0, MAX_UINT64_IEEE754) },
  uint: { type: 'number', validate: (value) => isIntInRange(value, 0, MAX_UINT64_IEEE754) },
  uint128: { type: 'number', validate: (value) => isIntInRange(value, 0, MAX_UINT128_IEEE754) },
};

export interface McpJsonSchemaValidatorOptions {
  maxCacheEntries?: number;
  maxCacheableSchemaChars?: number;
}

export function createMcpAjvInstance(): Ajv {
  const ajv = new Ajv({
    strict: false,
    validateFormats: true,
    validateSchema: false,
    allErrors: true,
    addUsedSchema: false,
  });
  addFormats(ajv);
  for (const [name, format] of Object.entries(MCP_NUMERIC_SCHEMA_FORMATS)) {
    ajv.addFormat(name, format);
  }
  return ajv;
}

function serializeSchemaCacheKey(schema: unknown, maxChars: number): string | undefined {
  if (maxChars <= 0) return undefined;
  let remaining = maxChars;
  const ancestors = new Set<object>();

  const consume = (chunk: string): string | undefined => {
    remaining -= chunk.length;
    return remaining < 0 ? undefined : chunk;
  };

  const visit = (value: unknown, depth: number): string | undefined => {
    if (depth > MAX_CACHEABLE_SCHEMA_DEPTH) return undefined;
    if (value === null) return consume('null');
    switch (typeof value) {
      case 'boolean':
        return consume(value ? 'true' : 'false');
      case 'number':
        if (!Number.isFinite(value)) return undefined;
        return consume(Object.is(value, -0) ? '0' : String(value));
      case 'string':
        return consume(JSON.stringify(value));
      case 'object':
        break;
      default:
        return undefined;
    }

    const obj = value as object;
    if (ancestors.has(obj)) return undefined;

    if (Array.isArray(obj)) {
      if (obj.length * 2 > remaining) return undefined;
      if (consume('[') === undefined) return undefined;
      ancestors.add(obj);
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i += 1) {
        if (i > 0 && consume(',') === undefined) {
          ancestors.delete(obj);
          return undefined;
        }
        const item = visit(obj[i], depth + 1);
        if (item === undefined) {
          ancestors.delete(obj);
          return undefined;
        }
        parts.push(item);
      }
      ancestors.delete(obj);
      if (consume(']') === undefined) return undefined;
      return `[${parts.join(',')}]`;
    }

    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) return undefined;

    const keys = Object.keys(obj);
    if (keys.length * 4 > remaining) return undefined;
    keys.sort();
    if (consume('{') === undefined) return undefined;
    ancestors.add(obj);
    const parts: string[] = [];
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const propValue = (obj as Record<string, unknown>)[key];
      if (propValue === undefined) {
        ancestors.delete(obj);
        return undefined;
      }
      if (i > 0 && consume(',') === undefined) {
        ancestors.delete(obj);
        return undefined;
      }
      const encodedKey = consume(`${JSON.stringify(key)}:`);
      if (encodedKey === undefined) {
        ancestors.delete(obj);
        return undefined;
      }
      const encodedValue = visit(propValue, depth + 1);
      if (encodedValue === undefined) {
        ancestors.delete(obj);
        return undefined;
      }
      parts.push(`${encodedKey}${encodedValue}`);
    }
    ancestors.delete(obj);
    if (consume('}') === undefined) return undefined;
    return `{${parts.join(',')}}`;
  };

  return visit(schema, 0);
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

export function createMcpJsonSchemaValidator(
  options: McpJsonSchemaValidatorOptions = {},
): jsonSchemaValidator {
  const maxCacheEntries = normalizeLimit(options.maxCacheEntries, DEFAULT_MAX_CACHED_VALIDATORS);
  const maxCacheableSchemaChars = normalizeLimit(
    options.maxCacheableSchemaChars,
    DEFAULT_MAX_CACHEABLE_SCHEMA_CHARS,
  );
  const cache = new Map<string, JsonSchemaValidator<unknown>>();

  return {
    getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
      const cacheKey = maxCacheEntries > 0
        ? serializeSchemaCacheKey(schema, maxCacheableSchemaChars)
        : undefined;
      if (cacheKey !== undefined) {
        const cached = cache.get(cacheKey);
        if (cached) {
          cache.delete(cacheKey);
          cache.set(cacheKey, cached);
          return cached as JsonSchemaValidator<T>;
        }
      }

      const compiled = new AjvJsonSchemaValidator(createMcpAjvInstance()).getValidator<T>(schema);

      if (cacheKey !== undefined) {
        cache.set(cacheKey, compiled as JsonSchemaValidator<unknown>);
        if (cache.size > maxCacheEntries) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey !== undefined) cache.delete(oldestKey);
        }
      }

      return compiled;
    },
  };
}

let sharedMcpJsonSchemaValidator: jsonSchemaValidator | undefined;

export function getSharedMcpJsonSchemaValidator(): jsonSchemaValidator {
  sharedMcpJsonSchemaValidator ??= createMcpJsonSchemaValidator();
  return sharedMcpJsonSchemaValidator;
}

export function resetSharedMcpJsonSchemaValidatorForTests(): void {
  sharedMcpJsonSchemaValidator = undefined;
}
