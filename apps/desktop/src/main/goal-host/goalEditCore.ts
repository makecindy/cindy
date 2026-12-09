import type { GoalState, GoalUpdatePatch } from './types.js';

export interface GoalEditTransaction {
  read(sessionId: string): GoalState | null;
  write(state: GoalState): undefined;
  insertUpdatedObjective(sessionId: string, clientId: string, objective: string, at: number): undefined;
  // Checks the captured DB, owner, migration/hold and goal lifecycle in this transaction.
  assertWritable(): undefined;
}

export interface GoalEdit {
  expected: GoalState;
  normalized: GoalUpdatePatch;
  clientId: string;
  at: number;
}

export interface CommittedGoalEdit {
  state: GoalState;
  retireTurn: boolean;
  resume: 'objective' | 'budget' | null;
}

export function commitGoalEdit(
  edit: GoalEdit,
  transaction: (work: (tx: GoalEditTransaction) => CommittedGoalEdit) => CommittedGoalEdit,
): CommittedGoalEdit {
  return transaction(tx => {
    tx.assertWritable();
    const current = tx.read(edit.expected.sessionId);
    if (!current || !Object.entries(edit.expected).every(([key, value]) =>
      current[key as keyof GoalState] === value)) {
      throw new Error('Goal changed before the edit was committed');
    }
    const state = { ...current, ...edit.normalized, updatedAt: edit.at };
    const overBudget = (state.maxTurns !== null && state.turnsUsed >= state.maxTurns)
      || (state.budgetTokens !== null && state.tokensUsed >= state.budgetTokens);
    const retireTurn = current.status === 'active' && overBudget;
    if (retireTurn) {
      state.status = 'budgetLimited';
      state.lastReason = 'budget limit lowered below current usage';
    }
    tx.write(state);
    const edited = state.objective !== current.objective;
    if (edited) tx.insertUpdatedObjective(state.sessionId, edit.clientId, state.objective, edit.at);
    tx.assertWritable();
    let resume: CommittedGoalEdit['resume'] = null;
    if (current.status === 'budgetLimited' && !overBudget) resume = 'budget';
    if (edited && ['paused', 'blocked', 'usageLimited'].includes(current.status)) resume = 'objective';
    return { state, retireTurn, resume };
  });
}

// One instance belongs to the captured reservation. The worker transaction and
// its receipt may be asynchronous; event delivery never waits inside SQLite.
export function createGoalEditBoundary(isCurrent: () => boolean, retire: () => void) {
  let tail = Promise.resolve();
  let retired = false;
  let settled = false;
  function order<T>(work: () => Promise<T>) {
    const result = tail.then(work);
    tail = result.then(() => {}, () => {});
    return result;
  }
  return {
    edit(commit: () => Promise<CommittedGoalEdit>) {
      return order(async () => {
        if (retired || !isCurrent()) throw new Error('Goal turn was superseded');
        const result = await commit();
        if (result.retireTurn && isCurrent()) {
          retired = true;
          retire();
        }
        return result;
      });
    },
    done(finish: () => Promise<void>) {
      return order(async () => {
        if (retired || settled || !isCurrent()) return;
        settled = true;
        await finish();
      });
    },
  };
}
