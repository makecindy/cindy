export function codexResetCreditExpiries(raw: unknown): number[] {
  const credits = (raw as { rateLimitResetCredits?: { credits?: unknown } } | null)?.rateLimitResetCredits?.credits;
  if (!Array.isArray(credits)) return [];
  return credits.flatMap((credit) => {
    const { status, resetType, expiresAt } = (credit ?? {}) as Record<string, unknown>;
    return status === 'available' && resetType === 'codexRateLimits'
      && typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > 0
      ? [expiresAt * 1000] : [];
  }).sort((a, b) => a - b);
}
