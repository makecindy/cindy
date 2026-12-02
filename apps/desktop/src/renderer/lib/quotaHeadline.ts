/**
 * 只放得下一个数字的地方怎么写订阅余额(2026-11-29 用户裁决：全应用一条规则。智能路由的关系图、模型选择器左栏、
 * 任务右下角的用量指示器在选的是路由或有几个账号的供应商时都用这一份——2026-11-30；供应商页摘要待改)：
 *   - 一个账号：没过期的窗口里最紧的那个的剩余百分比——任何地方看到的数，都不比写两段(5 小时、周限)的地方更乐观。
 *   - 几个成员合成的一格(几个账号的供应商、一台电脑、一条路由)：成员各自那个数的平均；没有订阅余额的成员
 *     (按量计费、读不到)不算。平均会盖住个别用完的成员，所以这种格子的悬停卡片要逐个列出成员。
 *   - 变色用各端共用的那条规则(@cindy/maker-shared/quota-level：剩 30% 以下黄、10% 以下红)，不另设阈值。
 */
import { quotaLevelFromRemaining, type QuotaLevel } from '@cindy/maker-shared/quota-level';

// 算法在各端共用的模块里(Mobile 的选择器与任务菜单用同一份)，这里只转出来给 Desktop 的界面用。
export { averageRemainingPercent, tightestRemainingPercent } from '@cindy/maker-shared/mixed-balance';

/** 这个剩余百分比该按哪一档着色。 */
export function remainingQuotaLevel(remainingPercent: number): QuotaLevel {
  return quotaLevelFromRemaining(remainingPercent);
}
