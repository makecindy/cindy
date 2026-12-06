/** Resolve image paths against the verified provider origin, independent of its API prefix. */
export function resolveImageResultUrl(raw: string, baseUrl: string): string {
  if (!raw || raw !== raw.trim() || /^[a-z][a-z\d+.-]*:/i.test(raw) || /^[?#]/.test(raw) ||
      raw.startsWith('//') || raw.includes('\\') || /[\t\r\n]/.test(raw)) return raw;
  const origin = new URL(baseUrl).origin;
  const url = new URL(raw.startsWith('/') ? raw : '/' + raw, origin);
  return url.origin === origin ? url.href : raw;
}
