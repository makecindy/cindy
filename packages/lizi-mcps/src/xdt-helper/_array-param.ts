import { z } from 'zod';

export function coerceStringArrayParam(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.some((item) => Array.isArray(item)) ? (value as unknown[]).flat(1) : value;
  }
  if (value && typeof value === 'object') {
    const item = (value as { item?: unknown }).item;
    if (item === undefined) return value;
    value = item;
    if (Array.isArray(value)) {
      return value.some((x) => Array.isArray(x)) ? (value as unknown[]).flat(1) : value;
    }
  }
  if (typeof value === 'string' && value.trim().length > 0) return [value];
  return value;
}

export function stringArrayParam<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(coerceStringArrayParam, schema);
}
