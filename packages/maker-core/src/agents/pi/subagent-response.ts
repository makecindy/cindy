export const PI_SUBAGENT_HOOK_TIMEOUT_MS = 8_000;

export function isPiInternalInput(title: unknown): title is 'cindy:tool-lifecycle' | 'cindy:model-request-control' | 'cindy:request-preferences' {
  return title === 'cindy:tool-lifecycle' || title === 'cindy:model-request-control' || title === 'cindy:request-preferences';
}

export function piSubagentInputResponse(title: string | undefined, value: string): string | null {
  if (title === 'cindy:permission') {
    return value === 'allow' || /^(?:auto-review|system|user)-deny(?::[\s\S]{1,240})?$/.test(value)
      ? value : 'system-deny';
  }
  if (!title?.startsWith('cindy:')) {
    if (!value.length) return 'system-deny';
    return Buffer.byteLength(value) <= 1024 * 1024 ? value : null;
  }
  const limit = title === 'cindy:model-request-control' ? 4 * 1024 * 1024
    : title === 'cindy:tool-lifecycle' ? 1024 * 1024 : 1024;
  return value.length > 0 && Buffer.byteLength(value) <= limit
    ? value : JSON.stringify({ error: 'Invalid internal response' });
}
