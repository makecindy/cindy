/** Learn 的 Electron IPC 注册与窗口事件转发。 */

import { BrowserWindow, ipcMain } from 'electron';

import { createLogger } from '../logger';
import { tapWindowBroadcast } from '../device-link/broadcast-tap';
import { isCindyLearnSkillEnabled } from '../skillhub/activationPreferences';
import type { LearnEventPayload, LearnStartRequest } from '../../shared/learnTypes';
import { getLearnController } from './index';
import { createLearnOperations } from './operationsCore';

const log = createLogger('learn-host:ipc');

/** learn:* channel 常量 —— preload 与 renderer 按同名字符串消费。 */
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
      // 单窗口挂了不影响其它窗口
    }
  }
  // device-link:旁路给控制端(账号级 → sessions topic,控制端按设备订阅即达;
  // 远程 /learn 的状态卡 / 审查面板据此驱动)。无控制链路时 O(1) no-op。
  tapWindowBroadcast(LEARN_CHANNELS.EVENT, payload);
}

/** 幂等保护:registerLearnIpc 位于 splash 后的可重试注册块内(makerIpcsRegistered
 *  flag 在块尾才置位),后续步骤抛错重试会二次执行到这里 —— ipcMain.handle 同名
 *  二次注册直接 throw,反而让重试永远无法恢复(Greptile review,含复现)。 */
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
