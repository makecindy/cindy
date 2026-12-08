import type { BotModelRoute } from '../../../shared/botModelChain';
import { normalizeContextWindowBudget } from '../../../shared/sessionContextWindowBudget';
import { botContextWindowBudgetRowVisible } from './BotContextWindowBudgetSetting';

export interface BuddyContextWindowBudgetCandidate {
  id: string;
  name: string;
  value: number | null | undefined;
  route: BotModelRoute | null;
}

export interface BuddyContextWindowBudgetGroups {
  own: BuddyContextWindowBudgetCandidate[];
  following: BuddyContextWindowBudgetCandidate[];
}

export function splitBuddyContextWindowBudgets(
  catalog: Parameters<typeof botContextWindowBudgetRowVisible>[0],
  rows: readonly BuddyContextWindowBudgetCandidate[],
): BuddyContextWindowBudgetGroups {
  const own: BuddyContextWindowBudgetCandidate[] = [];
  const following: BuddyContextWindowBudgetCandidate[] = [];
  for (const row of rows) {
    if (normalizeContextWindowBudget(row.value) !== null) {
      own.push(row);
      continue;
    }
    if (botContextWindowBudgetRowVisible(catalog, row.route, null)) following.push(row);
  }
  return { own, following };
}
