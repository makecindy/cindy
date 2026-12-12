export const appliedContextWindowBudgets = new Map<string, number | null>();

export interface PendingContextWindowBudgetReconcile {
  previous: number | null;
  source: 'session' | 'bot';
}

class PendingReconcileSet extends Set<string> {
  override delete(sessionId: string): boolean {
    pendingSessionContextWindowBudgetIntents.delete(sessionId);
    return super.delete(sessionId);
  }
}

export const pendingSessionContextWindowBudgetReconciles = new PendingReconcileSet();

export const pendingSessionContextWindowBudgetIntents = new Map<
  string,
  PendingContextWindowBudgetReconcile
>();

export function registerPendingSessionContextWindowBudget(
  sessionId: string,
  intent: PendingContextWindowBudgetReconcile,
): void {
  pendingSessionContextWindowBudgetReconciles.add(sessionId);
  pendingSessionContextWindowBudgetIntents.set(sessionId, intent);
}

export function clearPendingSessionContextWindowBudget(sessionId: string): void {
  pendingSessionContextWindowBudgetReconciles.delete(sessionId);
  pendingSessionContextWindowBudgetIntents.delete(sessionId);
}

