/** Resolve only root-relative image paths. Leave all other inputs to the download gate. */
export function resolveImageResultUrl(raw: string, baseUrl: string): string {
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || /[\t\r\n]/.test(raw)) return raw;
  const origin = new URL(baseUrl).origin;
  const url = new URL(raw, origin);
  return url.origin === origin ? url.href : raw;
}
