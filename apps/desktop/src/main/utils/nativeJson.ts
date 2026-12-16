const SURROGATE_ESCAPE_PATTERN = /\\ud[89a-f][0-9a-f]{2}/;

export function stringifyWellFormedJson(payload: unknown): string {
  const raw = JSON.stringify(payload);
  if (raw === undefined) {
    throw new TypeError('Native JSON payload cannot be serialized to JSON');
  }
  if (!SURROGATE_ESCAPE_PATTERN.test(raw)) return raw;
  let seen: WeakMap<object, Record<string, unknown>> | null = null;
  const sanitized = JSON.stringify(payload, (_key, value: unknown): unknown => {
    if (typeof value === 'string') return value.toWellFormed();
    if (value instanceof String) return value.valueOf().toWellFormed();
    if (
      value !== null
      && typeof value === 'object'
      && !Array.isArray(value)
      && !(value instanceof Number)
      && !(value instanceof Boolean)
    ) {
      for (const key in value) {
        if (Object.hasOwn(value, key) && !key.isWellFormed()) {
          const existing = seen?.get(value);
          if (existing) return existing;
          const clone = Object.create(null) as Record<string, unknown>;
          seen ??= new WeakMap();
          seen.set(value, clone);
          const record = value as Record<string, unknown>;
          for (const ownKey in value) {
            if (Object.hasOwn(value, ownKey)) {
              clone[ownKey.toWellFormed()] = record[ownKey];
            }
          }
          return clone;
        }
      }
    }
    return value;
  });
  if (sanitized === undefined) {
    throw new TypeError('Native JSON payload cannot be serialized to JSON');
  }
  return sanitized;
}

export function encodeNativeJsonLine(payload: unknown): string {
  return `${stringifyWellFormedJson(payload)}\n`;
}
