let cachedOrgSlugToken: string | null = null;
let cachedOrgSlugValue: string | null = null;

export function decodeAccessTokenOrgSlug(token: string | null): string | null {
  if (!token) return null;
  if (token === cachedOrgSlugToken) return cachedOrgSlugValue;
  const payload = token.split('.')[1];
  let slug: string | null = null;
  if (payload) {
    try {
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        orgSlug?: unknown;
      };
      slug = typeof claims.orgSlug === 'string' && claims.orgSlug.length > 0 ? claims.orgSlug : null;
    } catch {
      slug = null;
    }
  }
  cachedOrgSlugToken = token;
  cachedOrgSlugValue = slug;
  return slug;
}

export function accessTokenRefreshDelayMs(token: string, nowMs: number): number {
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf-8'));
  return (payload.exp - 300) * 1000 - nowMs;
}
