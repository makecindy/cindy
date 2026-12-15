import { createSessionGoalControls, throwGoalControllerIpcError } from './sessionGoalControlCore.js';
import { ipcMain, BrowserWindow } from 'electron';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { throwIpcError, requireString, requireObject } from '../utils/ipcValidate.js';
import {
  GoalControllerInputError,
  GoalSessionRestoreError,
  GoalUpdateSupersededError,
} from '../goal-host/controller.js';
import { getGoalController, waitForGoalController } from '../goal-host/index.js';
import { assertTaskAcceptsInput } from '../task-migration/moveFence.js';
import { tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import type { GoalStatusUpdate } from '../goal-host/types.js';
import { MAKER_INVOKE, MAKER_PUSH } from './channels.js';

const log = createLogger('maker-ipc:goal');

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
  const controls = createSessionGoalControls(requireGoalController, assertTaskAcceptsInput);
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

  ipcMain.handle(MAKER_INVOKE.GOAL_CLEAR, (_e, sessionId: unknown) => controls.clear(sessionId));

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

  ipcMain.handle(MAKER_INVOKE.GOAL_PAUSE, (_e, sessionId: unknown) => controls.pause(sessionId));

  ipcMain.handle(MAKER_INVOKE.GOAL_RESUME, (_e, sessionId: unknown) => controls.resume(sessionId));

  ipcMain.handle(MAKER_INVOKE.GOAL_UPDATE, (_e, input: unknown) => controls.update(input));

  log.info('goal IPC handlers registered');
}
