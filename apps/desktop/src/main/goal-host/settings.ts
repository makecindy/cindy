/** 三个护栏默认值;`null` 表示"不设该上限"。 */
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

/**
 * 归一化一个护栏值:
 *  - 显式 null → 保留 null(用户选了"不设上限",是有意的合法值,不能被 default 顶掉)
 *  - 正整数 → 取整保留(向下取整,>0)
 *  - 其它(缺失 / 非数 / <=0)→ 回落到该项默认值
 */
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
