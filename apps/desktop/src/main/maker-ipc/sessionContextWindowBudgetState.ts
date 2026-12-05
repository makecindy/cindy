/**
 * The context window budget bookkeeping of the desktop's maker IPC (register.ts): which budget a live
 * runtime was rebuilt for, and which budget rebuilds are still owed. Moved verbatim out of register.ts
 * (same names; register.ts imports these objects and its writes are unchanged) so the budget
 * reconcile, shared with the Node Host, reads and writes the same two tables.
 */
/**
 * 已按某个预算值重建过活实例的会话：并发通知（双窗口/连点）会带着**同一个终值**进来，
 * 没有这层去重就会对同一值连续冷重建两次。会话关闭（含删除/归档/取消切换）时清理 ——
 * 否则条目常驻内存，且「关掉期间改了预算、重开后再改回旧值」会被旧条目挡掉一次。
 * 模块级而非闭包内：会话关闭的清理在 registerMakerIpc 之外。
 */
export const appliedContextWindowBudgets = new Map<string, number | null>();

/**
 * 一条待生效的预算重建意图：登记时的「上一值 + 来源」必须一起留着。
 * 发送边界重放时若用当下的伙伴值当 `previous`，首次设置伙伴默认会被比成「没变」
 * 而跳过重建（Greptile P1）。
 */
export interface PendingContextWindowBudgetReconcile {
  previous: number | null;
  source: 'session' | 'bot';
}

/**
 * 已登记、但还没真正落到活实例的预算重建意图（会话 id）。
 *
 * 只在这条集合里重放（发送边界），而不是「dedup 缺失就重放」：任务启动时
 * `applySessionContextWindowBudgetToCreateOpts` 已把偏好预算带给引擎，此时 dedup 里
 * 还没有条目，靠「缺失」判断会误判窗口变化，把刚配置好的实例再关一次
 * （首条直发多等一次冷启动；Greptile P2，2026-10-24）。
 *
 * 保持 `Set` 形态：这条集合由 desktop 与 Node Host 共用，Host 侧（含测试桩）按
 * 集合语义 add/has/delete，改成 Map 会让 Host 的注入静默失效。
 */
/**
 * 集合的 `delete` 顺带清掉同名意图：会话关闭等调用点只按 `Set` 语义删这一处
 * （register.ts 不额外 import 写入口），意图表也不会留下幽灵条目（Greptile P2，2026-12-01）。
 */
class PendingReconcileSet extends Set<string> {
  override delete(sessionId: string): boolean {
    pendingSessionContextWindowBudgetIntents.delete(sessionId);
    return super.delete(sessionId);
  }
}

export const pendingSessionContextWindowBudgetReconciles = new PendingReconcileSet();

/**
 * 每条待生效意图的登记信息（上一值 + 来源）。
 *
 * 与上面的集合一一对应，但单独存放：集合本身必须保持 Host 侧认可的 `Set` 形态。
 * 读取方（发送边界重放）拿不到条目时按「任务级未设过」处理，与首次登记同义。
 */
export const pendingSessionContextWindowBudgetIntents = new Map<
  string,
  PendingContextWindowBudgetReconcile
>();

/** 登记一条待生效意图：两个表必须一起写，读的一方只看向集合。 */
export function registerPendingSessionContextWindowBudget(
  sessionId: string,
  intent: PendingContextWindowBudgetReconcile,
): void {
  pendingSessionContextWindowBudgetReconciles.add(sessionId);
  pendingSessionContextWindowBudgetIntents.set(sessionId, intent);
}

/** 清除待生效意图（两个表一起清，避免只清一半留下的幽灵条目）。 */
export function clearPendingSessionContextWindowBudget(sessionId: string): void {
  pendingSessionContextWindowBudgetReconciles.delete(sessionId);
  pendingSessionContextWindowBudgetIntents.delete(sessionId);
}
