/**
 * 只放得下一个数字的地方怎么写订阅余额(2026-11-29 用户裁决：全应用一条规则。智能路由的关系图、模型选择器左栏、
 * 任务右下角的用量指示器在选的是路由或有几个账号的供应商时都用这一份——2026-11-30；供应商页摘要待改)：
 *   - 一个账号：没过期的窗口里最紧的那个的剩余百分比——任何地方看到的数，都不比写两段(5 小时、周限)的地方更乐观。
 *   - 几个成员合成的一格(几个账号的供应商、一台电脑、一条路由)：成员各自那个数的平均；没有订阅余额的成员
 *     (按量计费、读不到)不算。平均会盖住个别用完的成员，所以这种格子的悬停卡片要逐个列出成员。
 *   - 变色用各端共用的那条规则(@cindy/maker-shared/quota-level：剩 30% 以下黄、10% 以下红)，不另设阈值。
 */
import { quotaLevelFromRemaining, type QuotaLevel } from '@cindy/maker-shared/quota-level';

const percent = (value: number): number => Math.round(Math.max(0, Math.min(100, value)));

/** 几个窗口各自的剩余百分比里最紧的那个；一个可用的读数都没有时为 null。调用方先去掉已过重置时刻的窗口。 */
export function tightestRemainingPercent(remaining: readonly (number | null | undefined)[]): number | null {
  const values = remaining.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  return values.length > 0 ? percent(Math.min(...values)) : null;
}

/** 几个成员各自余额的平均；读不到的成员不算，全都读不到时为 null。 */
export function averageRemainingPercent(members: readonly (number | null | undefined)[]): number | null {
  const values = members.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  return values.length > 0 ? percent(values.reduce((sum, value) => sum + value, 0) / values.length) : null;
}

/** 这个剩余百分比该按哪一档着色。 */
export function remainingQuotaLevel(remainingPercent: number): QuotaLevel {
  return quotaLevelFromRemaining(remainingPercent);
}
