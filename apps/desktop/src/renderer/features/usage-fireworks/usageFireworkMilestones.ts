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

export interface TokenUsageDay {
  day: string;
  tokens?: number;
}

export function tokenMilestoneProgress(days: readonly TokenUsageDay[]) {
  let total = 0;
  let reached: ReachedMilestone = 0;
  const unlocked: Partial<Record<TokenMilestone, string>> = {};
  for (const { day, tokens } of [...days].sort((a, b) => a.day.localeCompare(b.day))) {
    if (!tokens || !Number.isSafeInteger(tokens) || tokens <= 0) continue;
    total += tokens;
    for (const milestone of TOKEN_MILESTONES) {
      if (total < milestone) break;
      unlocked[milestone] ??= day;
      reached = milestone;
    }
  }
  return { total, reached, unlocked };
}
