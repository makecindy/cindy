/**
 * A browser task's tabs are safe to reclaim after a turn only when no follow-up
 * input is already waiting and no Goal will continue the task automatically.
 * Handoff tabs are filtered by the user-browser backend itself.
 */
export function shouldCloseTaskTabsAfterTurn(input: {
  inTurn: boolean;
  goalOwned: boolean;
  pendingInteractions: number;
  queuedInput: boolean;
}): boolean {
  return !input.inTurn && !input.goalOwned && input.pendingInteractions === 0 && !input.queuedInput;
}
