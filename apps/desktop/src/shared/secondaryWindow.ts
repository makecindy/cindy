/**
 * 会话多开副窗口(secondary-windows)的跨进程共享协议。
 *
 * 覆盖两类本机窗口协调能力(均不进入 device-link 远程白名单):
 *  1. 预热 spare 副窗生命周期:renderer-ready / assign / presentation-ready；
 *  2. 任务右侧栏归属移交:老窗口收起并释放独占资源、可选转交非持久化 tab 快照，
 *     新窗口确保展示该任务的右侧栏。
 */

import type { RsbWindowTabSnapshot } from './rightSidebarWindow.js';

/** main → prewarmed secondary renderer:指派具体任务并唤醒离开待命壳。 */
export const SECONDARY_WINDOW_ASSIGN_CHANNEL = 'maker:secondary-window:assign';
/** secondary renderer → main:已过 Auth / LocalDbGate 并挂载 BootGate，可接收指派。 */
export const SECONDARY_WINDOW_RENDERER_READY_CHANNEL = 'maker:secondary-window:renderer-ready';
/** secondary renderer → main:目标任务路由首帧已提交，可以安全 show+focus。 */
export const SECONDARY_WINDOW_PRESENTATION_READY_CHANNEL =
  'maker:secondary-window:presentation-ready';

/** main → 其它应用窗口:目标任务已在新窗口打开，若本窗口正展示该任务的右侧栏则关闭并让出。 */
export const SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL =
  'maker:secondary-window:yield-right-sidebar';
/** secondary renderer → main:新窗口落地 canonical session 后一次性认领该任务的右侧栏。 */
export const SECONDARY_WINDOW_CLAIM_RIGHT_SIDEBAR_CHANNEL =
  'maker:secondary-window:claim-right-sidebar';
/**
 * 老窗口 → main(invoke) / main → 新窗口(push):老窗口让出右侧栏后，通知新窗口确保展开，
 * 并对不可持久化会话附带内存态 tab 快照。
 */
export const SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL =
  'maker:secondary-window:handoff-right-sidebar';

export interface SecondaryWindowAssignment {
  /** 本次指派代次(>0 表示预热热窗指派；0 表示冷建窗口)。 */
  assignmentId: number;
  sessionId: string;
  deviceId?: string | null;
  messageClientId?: string | null;
}

export interface SecondaryWindowYieldRightSidebarPayload {
  sessionId: string;
  targetWindowId: number;
}

export interface SecondaryWindowRightSidebarHandoffPayload {
  targetWindowId: number;
  sessionId: string;
  reveal: boolean;
  snapshot?: RsbWindowTabSnapshot | null;
}

export interface SecondaryWindowRightSidebarClaimResult {
  reveal: boolean;
  snapshot: RsbWindowTabSnapshot | null;
}
