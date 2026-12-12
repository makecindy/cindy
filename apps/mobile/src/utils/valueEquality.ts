export function isPlainObjectOrArray(value: unknown): value is object {
  return !!value && typeof value === 'object';
}

export function deepValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (isPlainObjectOrArray(a) && isPlainObjectOrArray(b)) {
    const sa = safeStableStringify(a);
    return sa !== null && sa === safeStableStringify(b);
  }
  return false;
}

export function sameArrayIdentity<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function mapContentEqual<K, V>(
  a: ReadonlyMap<K, V>,
  b: ReadonlyMap<K, V>,
  valueEqual: (x: V, y: V) => boolean = deepValueEqual,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (!b.has(key)) return false;
    if (!valueEqual(value, b.get(key) as V)) return false;
  }
  return true;
}

export function dataPropsEqual(
  prev: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
): boolean {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const key of keys) {
    const a = prev[key];
    const b = next[key];
    if (typeof a === 'function' && typeof b === 'function') continue;
    if (!deepValueEqual(a, b)) return false;
  }
  return true;
}

function safeStableStringify(value: unknown): string | null {
  try {
    return JSON.stringify(value) ?? null;
  } catch {
    return null;
  }
}
