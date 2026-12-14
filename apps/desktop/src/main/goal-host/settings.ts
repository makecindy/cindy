export interface GoalSettings {
  maxTurns: number | null;
  budgetTokens: number | null;
  noProgressLimit: number | null;
}

export const DEFAULT_GOAL_SETTINGS: GoalSettings = {
  maxTurns: null,
  budgetTokens: null,
  noProgressLimit: 3,
};

function normLimit(v: unknown, dflt: number | null): number | null {
  if (v === null) return null;
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v);
  return dflt;
}

export function normalizeGoalSettings(raw: unknown): GoalSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_GOAL_SETTINGS };
  const r = raw as Record<string, unknown>;
  return {
    maxTurns: normLimit(r.maxTurns, DEFAULT_GOAL_SETTINGS.maxTurns),
    budgetTokens: normLimit(r.budgetTokens, DEFAULT_GOAL_SETTINGS.budgetTokens),
    noProgressLimit: normLimit(r.noProgressLimit, DEFAULT_GOAL_SETTINGS.noProgressLimit),
  };
}
