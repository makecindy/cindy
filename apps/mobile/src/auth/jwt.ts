export const ACCESS_TOKEN_EXPIRY_SKEW_MS = 30_000;

function base64UrlDecode(segment: string): string | null {
  const decode = (globalThis as { atob?: (input: string) => string }).atob;
  if (typeof decode !== 'function') return null;
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  try {
    return decode(padded);
  } catch {
    return null;
  }
}

export function decodeJwtOrgSlug(token: string): string | null {
  const parts = token.split('.');
  if (parts.length < 2) return null;
  const json = base64UrlDecode(parts[1]);
  if (json === null) return null;
  try {
    const payload = JSON.parse(json) as { orgSlug?: unknown };
    return typeof payload.orgSlug === 'string' && payload.orgSlug.length > 0
      ? payload.orgSlug
      : null;
  } catch {
    return null;
  }
}

export function decodeJwtExpMs(token: string): number | null {
  const parts = token.split('.');
  if (parts.length < 2) return null;
  const json = base64UrlDecode(parts[1]);
  if (json === null) return null;
  try {
    const payload = JSON.parse(json) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

export function isAccessTokenExpiring(token: string, nowMs: number = Date.now()): boolean {
  const expMs = decodeJwtExpMs(token);
  if (expMs === null) return false;
  return expMs - nowMs <= ACCESS_TOKEN_EXPIRY_SKEW_MS;
}
