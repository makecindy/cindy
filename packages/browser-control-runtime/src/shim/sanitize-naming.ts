const BRAND_EMOJI_RE = /\u{1F99E}\u{FE0F}?\s?/gu;
const BRAND_NAME_RE = new RegExp(['open', 'claw'].join('\\s*'), 'gi');
const NEUTRAL = 'browser runtime';

export function sanitizeNamingString(text: string): string {
  return text
    .replace(BRAND_EMOJI_RE, '')
    .replace(BRAND_NAME_RE, NEUTRAL)
    .replace(/ {2,}/g, ' ')
    .trimStart();
}

export function sanitizeNaming<T>(value: T): T {
  if (typeof value === 'string') {
    return sanitizeNamingString(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => sanitizeNaming(v)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeNaming(v);
    }
    return out as unknown as T;
  }
  return value;
}
