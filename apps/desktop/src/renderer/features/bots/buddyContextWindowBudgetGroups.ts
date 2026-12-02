/**
 * 「上下文上限」这一块的分组：设置页只把**单独设置过**的伙伴逐行列出，其余伙伴由上面那一行
 * 「默认上下文上限」统一管（2026-12-01 用户裁决，与「默认模型」同一结构）。
 *
 * 抽成纯函数是为了让分组口径能被直接断言：曾经每个伙伴都出一行，十几个伙伴全是
 * 「跟随模型默认」，设置页被同一句话刷满。
 */
import type { BotModelRoute } from '../../../shared/botModelChain';
import { normalizeContextWindowBudget } from '../../../shared/sessionContextWindowBudget';
import { botContextWindowBudgetRowVisible } from './BotContextWindowBudgetSetting';

export interface BuddyContextWindowBudgetCandidate {
  id: string;
  name: string;
  /** 伙伴资料里的 `capabilities.contextWindowBudget`（null / 非法 = 跟随默认）。 */
  value: number | null | undefined;
  /** 该伙伴当前主模型的路由；null = 还没定模型 / 解不出窗口。 */
  route: BotModelRoute | null;
}

export interface BuddyContextWindowBudgetGroups {
  /** 单独设置过上限的伙伴：逐行列出，选中「跟随模型默认」即清除这一行。 */
  own: BuddyContextWindowBudgetCandidate[];
  /** 还在用默认上限、且当下能解出窗口的伙伴：只出现在「为一位伙伴单独设置」的下拉里。 */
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
      // 存过值的伙伴一律保留这一行：即使换了远程 / ACP 模型后解不出窗口，这里也是唯一的
      // 清除入口（Greptile P2，2026-12-01）。
      own.push(row);
      continue;
    }
    // 没存过值的伙伴只有解得出窗口时才值得「单独设置」：解不出就没有可选的档位。
    if (botContextWindowBudgetRowVisible(catalog, row.route, null)) following.push(row);
  }
  return { own, following };
}
