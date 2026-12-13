import { BrowserWindow, ipcMain } from 'electron';

import { createLogger } from '../logger';
import { tapWindowBroadcast } from '../device-link/broadcast-tap';
import { isCindyLearnSkillEnabled } from '../skillhub/activationPreferences';
import type { LearnEventPayload, LearnStartRequest } from '../../shared/learnTypes';
import { getLearnController } from './index';
import { createLearnOperations } from './operationsCore';

const log = createLogger('learn-host:ipc');

export const LEARN_CHANNELS = {
  START: 'learn:start',
  LIST_RUNS: 'learn:list-runs',
  GET_PROPOSAL_DIFF: 'learn:get-proposal-diff',
  APPLY: 'learn:apply',
  DISCARD: 'learn:discard',
  CANCEL: 'learn:cancel',
  EVENT: 'learn:event',
} as const;

export function broadcastLearnEvent(payload: LearnEventPayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(LEARN_CHANNELS.EVENT, payload);
    } catch {
    }
  }
  tapWindowBroadcast(LEARN_CHANNELS.EVENT, payload);
}

let _learnIpcRegistered = false;

export function registerLearnIpc(): void {
  if (_learnIpcRegistered) return;
  _learnIpcRegistered = true;
  const operations = createLearnOperations({
    getController: () => getLearnController(),
    isEnabled: () => isCindyLearnSkillEnabled(),
    warn: (...args) => log.warn(...args),
  });
  ipcMain.handle(LEARN_CHANNELS.START, (_event, req: LearnStartRequest) => operations.start(req));
  ipcMain.handle(LEARN_CHANNELS.LIST_RUNS, () => operations.listRuns());
  ipcMain.handle(LEARN_CHANNELS.GET_PROPOSAL_DIFF, (_event, params: { runId: string }) => operations.getProposalDiff(params));
  ipcMain.handle(LEARN_CHANNELS.APPLY, (_event, params: { runId: string }) => operations.apply(params));
  ipcMain.handle(LEARN_CHANNELS.DISCARD, (_event, params: { runId: string }) => operations.discard(params));
  ipcMain.handle(LEARN_CHANNELS.CANCEL, (_event, params: { runId: string }) => operations.cancel(params));
}
