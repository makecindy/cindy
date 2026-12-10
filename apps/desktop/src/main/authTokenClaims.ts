export function decodeAccessTokenOrgSlug(token: string | null): string | null {
  if (!token) return null;
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      orgSlug?: unknown;
    };
    return typeof claims.orgSlug === 'string' && claims.orgSlug.length > 0 ? claims.orgSlug : null;
  } catch {
    return null;
  }
}

export function accessTokenRefreshDelayMs(token: string, nowMs: number): number {
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf-8'));
  return (payload.exp - 300) * 1000 - nowMs;
}
