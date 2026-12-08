export interface BotContextWindowBudgetChange {
  previous: number | null;
  next: number | null;
}

type BotContextWindowBudgetApply = (
  sessionId: string,
  change: BotContextWindowBudgetChange,
) => Promise<void>;

let applyChange: BotContextWindowBudgetApply | null = null;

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
  }
}
