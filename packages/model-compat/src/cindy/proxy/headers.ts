export const STABLE_THREAD_ID_HEADERS = [
  'x-claude-code-session-id',
  'thread-id',
] as const;

export const DEFAULT_THREAD_ID_HEADERS = [
  ...STABLE_THREAD_ID_HEADERS,
  'x-client-request-id',
] as const;

export function headerValue(headers: Readonly<Record<string, string>>, name: string): string {
  const direct = headers[name];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && value.trim()) return value.trim();
  }
  return '';
}

export function selectedHeaderValue(
  headers: Readonly<Record<string, string>>,
  names: readonly string[],
): string {
  for (const name of names) {
    const value = headerValue(headers, name);
    if (value) return value;
  }
  return '';
}
