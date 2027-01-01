import type { GoalController } from '../goal-host/controller.js';
import type { GoalUpdatePatch, SetGoalInput } from '../goal-host/types.js';
import { GoalControllerInputError, GoalSessionRestoreError, GoalUpdateSupersededError, GoalControllerDisposedError } from '../goal-host/controller.js';
import { noteUserTokenRequest } from '../maker-host/tokenRefreshBackoff.js';
import { throwIpcError, requireString, requireObject } from '../utils/ipcValidate.js';

type GoalLimitPatchKey = 'maxTurns' | 'budgetTokens' | 'noProgressLimit';

export function throwGoalControllerIpcError(error: unknown): never {
  if (error instanceof GoalControllerInputError) {
    throwIpcError('INVALID_PARAMS', error.message);
  }
  if (
    error instanceof GoalSessionRestoreError ||
    error instanceof GoalUpdateSupersededError ||
    error instanceof GoalControllerDisposedError
  ) {
    throwIpcError('PRECONDITION_FAILED', error.message);
  }
  throw error;
}

function readLimitValue(value: unknown, name: GoalLimitPatchKey): number | null {
  if (value === null || typeof value === 'number') return value;
  throwIpcError('INVALID_PARAMS', `${name} must be a number or null`);
}

export function readSetGoalInput(input: unknown): SetGoalInput {
  const obj = requireObject(input, 'goal');
  const sessionId = requireString(obj.sessionId, 'sessionId');
  const objective = requireString(obj.objective, 'objective');
  if (!objective.trim()) throwIpcError('INVALID_PARAMS', 'objective must not be empty');
  if (obj.limits === undefined) return { sessionId, objective };
  const lim = requireObject(obj.limits, 'limits');
  return {
    sessionId,
    objective,
    limits: {
      maxTurns: readLimitValue(lim.maxTurns, 'maxTurns'),
      budgetTokens: readLimitValue(lim.budgetTokens, 'budgetTokens'),
      noProgressLimit: readLimitValue(lim.noProgressLimit, 'noProgressLimit'),
    },
  };
}

function readOptionalLimit(value: unknown, name: GoalLimitPatchKey, patch: GoalUpdatePatch): void {
  if (value === undefined) return;
  if (value === null || typeof value === 'number') {
    patch[name] = value;
    return;
  }
  throwIpcError('INVALID_PARAMS', `${name} must be a number or null`);
}

export function createSessionGoalControls(
  requireGoalController: () => Promise<Pick<GoalController, 'clearGoal' | 'pauseGoal' | 'resumeGoal' | 'updateGoal'>>,
  assertTaskAcceptsInput: (sessionId: string) => void,
) {
  return {
    async clear(sessionId: unknown) {
      const id = requireString(sessionId, 'sessionId');
      await (await requireGoalController()).clearGoal(id);
      return { ok: true };
    },
    async pause(sessionId: unknown) {
      const id = requireString(sessionId, 'sessionId');
      await (await requireGoalController()).pauseGoal(id);
      return { ok: true };
    },
    async resume(sessionId: unknown) {
      const id = requireString(sessionId, 'sessionId');
      assertTaskAcceptsInput(id);
      try {
        const controller = await requireGoalController();
        noteUserTokenRequest();
        await controller.resumeGoal(id);
      } catch (error) {
        throwGoalControllerIpcError(error);
      }
      return { ok: true };
    },
    async update(input: unknown) {
      const obj = requireObject(input, 'goal');
      const sessionId = requireString(obj.sessionId, 'sessionId');
      const rawPatch = requireObject(obj.patch, 'patch');
      const patch: GoalUpdatePatch = {};
      if (rawPatch.objective !== undefined) {
        patch.objective = requireString(rawPatch.objective, 'objective');
      }
      readOptionalLimit(rawPatch.maxTurns, 'maxTurns', patch);
      readOptionalLimit(rawPatch.budgetTokens, 'budgetTokens', patch);
      readOptionalLimit(rawPatch.noProgressLimit, 'noProgressLimit', patch);
      assertTaskAcceptsInput(sessionId);
      const controller = await requireGoalController();
      try {
        noteUserTokenRequest();
        const updated = await controller.updateGoal(sessionId, patch);
        if (!updated) throwIpcError('GOAL_NOT_FOUND', 'goal not found');
        return { ok: true };
      } catch (err) {
        throwGoalControllerIpcError(err);
      }
    },
  };
}
