import { ipcMain, BrowserWindow } from 'electron';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { throwIpcError, requireString, requireObject } from '../utils/ipcValidate.js';
import {
  GoalControllerInputError,
  GoalSessionRestoreError,
  GoalUpdateSupersededError,
  GoalControllerDisposedError,
} from '../goal-host/controller.js';
import { getGoalController, waitForGoalController } from '../goal-host/index.js';
import { assertTaskAcceptsInput } from '../task-migration/moveFence.js';
import { tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import type { GoalUpdatePatch, GoalStatusUpdate } from '../goal-host/types.js';
import { MAKER_INVOKE, MAKER_PUSH } from './channels.js';

const log = createLogger('maker-ipc:goal');

type GoalLimitPatchKey = 'maxTurns' | 'budgetTokens' | 'noProgressLimit';

function throwGoalControllerIpcError(error: unknown): never {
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

async function readGoalStatusForIpc(
  controller: NonNullable<ReturnType<typeof getGoalController>>,
  sessionId: string,
) {
  try {
    return await controller.getStatus(sessionId);
  } catch {
    throwIpcError('INTERNAL', 'failed to read goal status');
  }
}

function readOptionalLimit(value: unknown, name: GoalLimitPatchKey, patch: GoalUpdatePatch): void {
  if (value === undefined) return;
  if (value === null || typeof value === 'number') {
    patch[name] = value;
    return;
  }
  throwIpcError('INVALID_PARAMS', `${name} must be a number or null`);
}

function readLimitValue(value: unknown, name: string): number | null {
  if (value === null) return null;
  if (typeof value === 'number') return value;
  throwIpcError('INVALID_PARAMS', `${name} must be a number or null`);
}

export function broadcastGoalStatus(update: GoalStatusUpdate): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(MAKER_PUSH.GOAL_STATUS_CHANGED, update);
    } catch (e) {
      log.warn(`broadcast goal status failed: ${String(e)}`);
    }
  }
  tapWindowBroadcast(MAKER_PUSH.GOAL_STATUS_CHANGED, update);
}

async function requireGoalController() {
  const scope = activeOwnerScopeKey();
  if (isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'account is changing');
  try {
    const controller = await waitForGoalController();
    if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
      throwIpcError('PRECONDITION_FAILED', 'account changed while waiting for startup');
    }
    if (!controller) throwIpcError('INTERNAL', 'goal controller not started');
    return controller;
  } catch (error) {
    throwGoalControllerIpcError(error);
  }
}

export function registerGoalHandlers(): void {
  ipcMain.handle(MAKER_INVOKE.GOAL_SET, async (_e, input: unknown) => {
    const obj = requireObject(input, 'goal');
    const sessionId = requireString(obj.sessionId, 'sessionId');
    const objective = requireString(obj.objective, 'objective');
    if (!objective.trim()) throwIpcError('INVALID_PARAMS', 'objective must not be empty');
    let limits: { maxTurns: number | null; budgetTokens: number | null; noProgressLimit: number | null } | undefined;
    if (obj.limits !== undefined) {
      const lim = requireObject(obj.limits, 'limits');
      limits = {
        maxTurns: readLimitValue(lim.maxTurns, 'maxTurns'),
        budgetTokens: readLimitValue(lim.budgetTokens, 'budgetTokens'),
        noProgressLimit: readLimitValue(lim.noProgressLimit, 'noProgressLimit'),
      };
    }
    assertTaskAcceptsInput(sessionId);
    const controller = await requireGoalController();
    try {
      await controller.setGoal({ sessionId, objective, ...(limits ? { limits } : {}) });
    } catch (err) {
      throwGoalControllerIpcError(err);
    }
    return { ok: true };
  });

  ipcMain.handle(MAKER_INVOKE.GOAL_CLEAR, async (_e, sessionId: unknown) => {
    const id = requireString(sessionId, 'sessionId');
    await (await requireGoalController()).clearGoal(id);
    return { ok: true };
  });

  ipcMain.handle(MAKER_INVOKE.GOAL_GET_STATUS, async (_e, sessionId: unknown) => {
    const id = requireString(sessionId, 'sessionId');
    const controller = await requireGoalController();
    let status = await readGoalStatusForIpc(controller, id);
    if (status?.status === 'active') {
      try {
        await controller.resumeOnOpen(id, { waitForDispatch: false });
      } catch (error) {
        if (
          error instanceof GoalControllerInputError ||
          error instanceof GoalSessionRestoreError ||
          error instanceof GoalUpdateSupersededError
        ) {
          throwGoalControllerIpcError(error);
        }
        throwIpcError('INTERNAL', 'failed to restore goal status');
      }
      status = await readGoalStatusForIpc(controller, id);
    }
    return status;
  });

  ipcMain.handle(MAKER_INVOKE.GOAL_PAUSE, async (_e, sessionId: unknown) => {
    const id = requireString(sessionId, 'sessionId');
    await (await requireGoalController()).pauseGoal(id);
    return { ok: true };
  });

  ipcMain.handle(MAKER_INVOKE.GOAL_RESUME, async (_e, sessionId: unknown) => {
    const id = requireString(sessionId, 'sessionId');
    assertTaskAcceptsInput(id);
    try {
      await (await requireGoalController()).resumeGoal(id);
    } catch (error) {
      throwGoalControllerIpcError(error);
    }
    return { ok: true };
  });

  ipcMain.handle(MAKER_INVOKE.GOAL_UPDATE, async (_e, input: unknown) => {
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
      const updated = await controller.updateGoal(sessionId, patch);
      if (!updated) throwIpcError('GOAL_NOT_FOUND', 'goal not found');
      return { ok: true };
    } catch (err) {
      throwGoalControllerIpcError(err);
    }
  });

  log.info('goal IPC handlers registered');
}
