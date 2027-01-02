import type { AutomationScheduleSessionInfo } from '../../cc-agent/lib/automationSidebarGrouping';
import type { ScheduleSidebarIndexRun } from './scheduleSidebarIndexRuns';
import { isUnreadFailedScheduleRun, isUnreadScheduleRun } from './runUnread';
import {
  activeScheduleFailures,
  isMissedOnceRunId,
  outranksFailedScheduleRun,
  readPrecheckContext,
  readPrCheckDiagnosis,
} from '@cindy/maker-shared/schedule-model';

export function projectScheduleSidebarIndex(
  runs: readonly ScheduleSidebarIndexRun[],
): Map<string, AutomationScheduleSessionInfo> {
  const next = new Map<string, AutomationScheduleSessionInfo>();
  const activeFailures = activeScheduleFailures(runs.map((run) => ({ ...run, id: run.runId })));
  const latestUnreadFailedFiredAt = new Map<string, number>();
  const failedScheduleIdsBySession = new Map<string, Set<string>>();
  for (const run of runs) {
    if (!run.sessionId) continue;
    const existing = next.get(run.sessionId);
    const unreadRunIds = existing?.unreadRunIds ? [...existing.unreadRunIds] : [];
    const unreadFailedRunIds = existing?.unreadFailedRunIds ? [...existing.unreadFailedRunIds] : [];
    const isUnreadFailure = activeFailures.has(run.runId) && isUnreadFailedScheduleRun(run);
    const isRunUnread = isUnreadScheduleRun(run) && (run.status === 'success' || isUnreadFailure);
    if (isRunUnread) unreadRunIds.push(run.runId);
    let latestFailedRun = existing?.latestFailedRun;
    if (activeFailures.has(run.runId)) {
      const failedIds = failedScheduleIdsBySession.get(run.sessionId) ?? new Set<string>();
      failedIds.add(run.scheduleId);
      failedScheduleIdsBySession.set(run.sessionId, failedIds);
      const candidate = {
        runId: run.runId, firedAt: run.firedAt ?? 0, scheduleId: run.scheduleId,
        ...(run.scheduleStatus ? { scheduleStatus: run.scheduleStatus } : {}),
        finishedAt: run.finishedAt,
        nextFireAt: run.scheduleStatus === 'active' ? run.nextFireAt : undefined,
        failureKind: run.failureKind,
        ...(run.status === 'failed' && run.preRunBlocked === true ? {
          preRunBlocked: true as const,
          scheduleName: run.scheduleName,
          precheckContext: readPrecheckContext(run.precheckContext),
        } : {}),
        ...(isMissedOnceRunId(run.runId) ? { scheduleName: run.scheduleName } : {}),
        errorMsg: run.status === 'failed' ? run.errorMsg : undefined,
        prCheckDiagnosis: run.status === 'failed' ? readPrCheckDiagnosis(run.prCheckDiagnosis) : undefined,
        missingPlugin: run.status === 'failed' ? run.missingPlugin : undefined,
      };
      if (outranksFailedScheduleRun(candidate, latestFailedRun)) latestFailedRun = candidate;
    }
    let latestUnreadFailedRunId = existing?.latestUnreadFailedRunId;
    if (isUnreadFailure) {
      unreadFailedRunIds.push(run.runId);
      const firedAt = run.firedAt ?? 0;
      if (firedAt >= (latestUnreadFailedFiredAt.get(run.sessionId) ?? Number.NEGATIVE_INFINITY)) {
        latestUnreadFailedFiredAt.set(run.sessionId, firedAt);
        latestUnreadFailedRunId = run.runId;
      }
    }
    const failedScheduleIds = failedScheduleIdsBySession.get(run.sessionId);
    next.set(run.sessionId, {
      scheduleId: run.scheduleId,
      scheduleName: run.scheduleName,
      scheduleStatus: run.scheduleStatus,
      scheduleSource: run.scheduleSource,
      nextFireAt: run.nextFireAt,
      workingDir: run.workingDir,
      projectConfigId: run.projectConfigId,
      ...(run.canSwitchPluginEngine && { canSwitchPluginEngine: true }),
      unreadRunIds,
      unreadFailedRunIds,
      ...(failedScheduleIds?.size ? { failedScheduleIds: [...failedScheduleIds].sort() } : {}),
      latestUnreadFailedRunId,
      latestFailedRun,
      hasFailedRun: !!latestFailedRun,
      hasUnreadRun: unreadRunIds.length > 0,
      hasUnreadFailedRun: unreadFailedRunIds.length > 0,
    });
  }
  return next;
}
