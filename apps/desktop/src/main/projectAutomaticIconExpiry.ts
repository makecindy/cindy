export const PROJECT_AUTO_ICON_HIT_TTL_MS = 24 * 60 * 60_000;
export const PROJECT_AUTO_ICON_MISS_TTL_MS = 60 * 60_000;

export function projectAutomaticIconExpiresAt(entry: { checkedAt: number; icon: string | null }): number {
  return entry.checkedAt + (entry.icon ? PROJECT_AUTO_ICON_HIT_TTL_MS : PROJECT_AUTO_ICON_MISS_TTL_MS);
}
