import {
  GoalControllerDisposedError, GoalSessionRestoreError, GoalUpdateSupersededError,
} from '../../../desktop/src/main/goal-host/controller.js';
import type { GoalStatusPayload, SetGoalInput } from '../../../desktop/src/main/goal-host/types.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostGoalRuntime } from '../agent/goal-runtime.js';
import type { HostIpcBinding, ResultFields } from './index.js';

export const MAKER_GOAL_RESULT_FIELDS = {
  'maker:goal:get-status': {
    result: {
      sessionId: 'required', objective: 'required', status: 'required', turnsUsed: 'required', tokensUsed: 'required',
      maxTurns: 'required', noProgressLimit: 'required', budgetTokens: 'required',
      usageResetAt: 'required', startedAt: 'required', lastReason: 'required', waitingSince: 'optional',
    } satisfies ResultFields<GoalStatusPayload>,
  },
  'maker:goal:set': { result: { ok: 'required' } satisfies ResultFields<Awaited<ReturnType<HostGoalRuntime['set']>>> },
} as const;

export interface MakerGoalDeps {
  goal: Pick<HostGoalRuntime, 'getStatus' | 'set'>;
}

export function makerGoalIpcBindings({ goal }: MakerGoalDeps): Record<string, HostIpcBinding> {
  return {
    'maker:goal:get-status': ([id], ctx) => goal.getStatus(id as string, ctx.owner),
    'maker:goal:set': async ([value], ctx) => {
      const input = value as SetGoalInput;
      if (!input.sessionId.trim() || !input.objective.trim()) {
        throwIpcError('INVALID_PARAMS', 'Goal task and objective are required');
      }
      if (input.limits && Object.values(input.limits).some(limit => limit !== null && limit < 1)) {
        throwIpcError('INVALID_PARAMS', 'Goal limits must be positive integers or null');
      }
      try {
        return await goal.set(input, ctx.owner, ctx.signal);
      } catch (error) {
        if (error instanceof GoalSessionRestoreError || error instanceof GoalUpdateSupersededError
          || error instanceof GoalControllerDisposedError) {
          throwIpcError('PRECONDITION_FAILED', error.message);
        }
        throw error;
      }
    },
  };
}
