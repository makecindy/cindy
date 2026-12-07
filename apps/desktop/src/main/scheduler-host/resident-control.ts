/**
 * IPC 与调度宿主之间的执行体入口。
 *
 * 只暴露读状态、读日志、重启三个动作，都落在监督器的公开方法上；IPC 层不碰
 * 租约库或状态文件。Host 侧没有监督器，读查询返回明确的未知空态而不是报错。
 */

import {
  UNKNOWN_RESIDENT_EXECUTOR,
  projectResidentExecutorStatus,
  type ResidentExecutorStatus,
} from '@cindy/maker-shared/resident-executor';
import type { ResidentSupervisor } from './resident-supervisor.js';

let current: ResidentSupervisor | null = null;

export function setResidentSupervisorForIpc(supervisor: ResidentSupervisor | null): void {
  current = supervisor;
}

export function residentSupervisorForIpc(): ResidentSupervisor | null {
  return current;
}

/** 执行体状态；没有监督器或读不到执行体时是 unknown，不猜测也不抛错。 */
export function residentStatusSnapshot(
  scheduleId: string,
  supervisor: ResidentSupervisor | null = current,
): ResidentExecutorStatus {
  return supervisor
    ? projectResidentExecutorStatus(supervisor.statusFor(scheduleId))
    : { ...UNKNOWN_RESIDENT_EXECUTOR };
}

/** 远程资源只带状态、开始时间与重启次数；没有监督器时返回 null（字段省略）。 */
export function residentExecutorForRemote(
  scheduleId: string,
  supervisor: ResidentSupervisor | null = current,
): { state: ResidentExecutorStatus['state']; startedAt?: number; restartCount?: number } | null {
  if (!supervisor) return null;
  const status = projectResidentExecutorStatus(supervisor.statusFor(scheduleId));
  return {
    state: status.state,
    ...(status.startedAt !== null ? { startedAt: status.startedAt } : {}),
    restartCount: status.restartCount,
  };
}

/** 日志尾部；没有执行体时给空列表，界面据此显示空态。 */
export function residentLogSnapshot(
  scheduleId: string,
  supervisor: ResidentSupervisor | null = current,
): { lines: string[]; restartMarkers: Array<{ afterLine: number; count: number }> } {
  return supervisor?.logTailFor(scheduleId) ?? { lines: [], restartMarkers: [] };
}
