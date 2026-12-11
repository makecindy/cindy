import { z } from 'zod';

function coerceStringifiedJson(value: unknown): unknown {
  if (value === null) return {};
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

const OBJECT_HINT = '（传 JSON 对象本身，不要序列化成字符串）';

export function jsonObjectArg(description: string) {
  return z.preprocess(
    coerceStringifiedJson,
    z.record(z.string(), z.unknown()).describe(`${description}${OBJECT_HINT}`),
  ).optional();
}
