import { MAX_CONTEXT_WINDOW_BUDGET, MIN_CONTEXT_WINDOW_BUDGET } from '../../shared/sessionContextWindowBudget.js';
import { throwIpcError } from '../utils/ipcValidate';

export function assertSessionContextWindowBudgetPatch<P extends { contextWindowBudget?: unknown }>(
  p: P,
): asserts p is P & { contextWindowBudget?: number | null } {
    if (
      p.contextWindowBudget !== undefined &&
      p.contextWindowBudget !== null &&
      (typeof p.contextWindowBudget !== 'number' ||
        !Number.isInteger(p.contextWindowBudget) ||
        p.contextWindowBudget < MIN_CONTEXT_WINDOW_BUDGET ||
        p.contextWindowBudget > MAX_CONTEXT_WINDOW_BUDGET)
    ) {
      throwIpcError(
        'INVALID_PARAMS',
        `contextWindowBudget must be null or an integer within [${MIN_CONTEXT_WINDOW_BUDGET}, ${MAX_CONTEXT_WINDOW_BUDGET}]`,
      );
    }
}
