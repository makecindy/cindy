/**
 * 伙伴级默认上下文预算（`capabilities.contextWindowBudget`）落库后的运行时通知。
 *
 * 持久层（`localDb/ipc/bots.ts` 的伙伴资料保存）不能直接 import `register.ts`：后者已经静态
 * import 了前者，反向再 import 会成环。这里只放一个组合根端口，由 `register.ts` 把「应用预算」
 * 的运行时入口接进来（与 botRuntimeEpochRefreshSignal 同一写法）。
 *
 * 语义：伙伴预算改了，该伙伴**已存在的活任务**也要换到新窗口，不必等任务重建。逐会话应用的
 * 入口自己处理「maker 未就绪 / 无活实例 / 有效窗口没变」的 no-op；这里只吞异常——资料已经
 * 落库，运行时应用失败不该让保存失败，下一次启动或发送边界对账会兜住。
 */

export interface BotContextWindowBudgetChange {
  previous: number | null;
  next: number | null;
}

type BotContextWindowBudgetApply = (
  sessionId: string,
  change: BotContextWindowBudgetChange,
) => Promise<void>;

let applyChange: BotContextWindowBudgetApply | null = null;

/** Composition-root bridge: the storage layer requests, the Maker runtime applies. */
export function configureBotContextWindowBudgetApply(
  handler: BotContextWindowBudgetApply | null,
): void {
  applyChange = handler;
}

export async function applyBotContextWindowBudgetChange(
  sessionId: string,
  change: BotContextWindowBudgetChange,
): Promise<void> {
  if (!applyChange) return;
  try {
    await applyChange(sessionId, change);
  } catch {
    // 落库已成功；运行时应用失败由下一次启动 / 发送边界对账兜住。
  }
}
