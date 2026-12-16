export const TOKEN_MILESTONES = [
  100_000_000, 200_000_000, 500_000_000, 1_000_000_000,
  2_000_000_000, 5_000_000_000, 10_000_000_000,
] as const;

export type TokenMilestone = (typeof TOKEN_MILESTONES)[number];
type ReachedMilestone = TokenMilestone | 0;

export function readReachedMilestone(value: string | null): ReachedMilestone | null {
  if (value === '0') return 0;
  return TOKEN_MILESTONES.find((milestone) => String(milestone) === value) ?? null;
}

export function highestReachedMilestone(days: readonly { tokens?: number }[]): ReachedMilestone {
  let total = 0;
  for (const { tokens } of days) {
    if (tokens && Number.isSafeInteger(tokens) && tokens > 0) total += tokens;
  }
  return TOKEN_MILESTONES.findLast((milestone) => total >= milestone) ?? 0;
}
