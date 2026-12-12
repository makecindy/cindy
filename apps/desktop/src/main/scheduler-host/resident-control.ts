import {
  UNKNOWN_RESIDENT_EXECUTOR,
  projectResidentExecutorStatus,
  type ResidentExecutorStatus,
} from '@cindy/maker-shared/resident-executor';
import type { ResidentSupervisor } from './resident-supervisor.js';
import type { Scheduler } from '@cindy/maker-scheduler';

let current: ResidentSupervisor | null = null;

export function setResidentSupervisorForIpc(supervisor: ResidentSupervisor | null): void {
  current = supervisor;
}

export function residentSupervisorForIpc(): ResidentSupervisor | null {
  return current;
}

export async function restartResidentExecutor(scheduler: Scheduler, scheduleId: string, getSupervisor = residentSupervisorForIpc): Promise<void> {
  await scheduler.restartResidentExecutor(scheduleId, async schedule => {
    const supervisor = getSupervisor();
    if (!supervisor || supervisor.statusFor(scheduleId).state === 'unknown') {
      throw new Error('Resident executor is not available');
    }
    await supervisor.restart(schedule);
  });
}

export function residentStatusSnapshot(
  scheduleId: string,
  supervisor: ResidentSupervisor | null = current,
): ResidentExecutorStatus {
  return supervisor
    ? projectResidentExecutorStatus(supervisor.statusFor(scheduleId))
    : { ...UNKNOWN_RESIDENT_EXECUTOR };
}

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

export function residentLogSnapshot(
  scheduleId: string,
  supervisor: ResidentSupervisor | null = current,
): { lines: string[]; restartMarkers: Array<{ afterLine: number; count: number }> } {
  return supervisor?.logTailFor(scheduleId) ?? { lines: [], restartMarkers: [] };
}
