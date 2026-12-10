import type { Schedule, ScheduleRunObserver } from '@cindy/maker-scheduler';
import { stripXdtFileLinks, stripXdtImageLinks } from '@cindy/im';
import { and, eq, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';

import { isAppSessionBoundaryPending } from '../appSessionState';
import { getCurrentDbClientSnapshot } from '../localDb/client/current';
import { orcaTeams, orcaWorkers, sessions } from '../localDb/schema';
import { createLogger } from '../logger';
import { orcaScheduledReportObserver } from '../maker-ipc/orcaScheduledReportObserver';
import { dispatchInterAgentMessage, isScheduledWorkerReportBlocked } from '../maker-ipc/register';

const log = createLogger('orca-scheduled-worker-report');
const workerSession = alias(sessions, 'scheduled_worker');
const leadSession = alias(sessions, 'scheduled_worker_lead');
const MAX_RESULT_LENGTH = 6000;

export async function observeScheduledWorkerRun(
  schedule: Schedule,
  runId: string,
): Promise<ScheduleRunObserver | undefined> {
  const workerSessionId = schedule.targetSessionId;
  const owner = getCurrentDbClientSnapshot();
  if (!workerSessionId || !owner) return;
  const ownerIsCurrent = () => !isAppSessionBoundaryPending() && getCurrentDbClientSnapshot() === owner;
  const readTarget = async () => {
    if (!ownerIsCurrent()) return;
    const [target] = await owner.client.drizzle
      .select({ workerId: orcaWorkers.id, teamId: orcaTeams.id, leadSessionId: leadSession.id })
      .from(orcaWorkers)
      .innerJoin(orcaTeams, eq(orcaWorkers.teamId, orcaTeams.id))
      .innerJoin(workerSession, eq(orcaWorkers.sessionId, workerSession.id))
      .innerJoin(leadSession, eq(orcaTeams.leadSessionId, leadSession.id))
      .where(and(
        eq(workerSession.id, workerSessionId),
        eq(workerSession.status, 'active'),
        eq(workerSession.orcaRole, 'worker'),
        eq(leadSession.status, 'active'),
        eq(leadSession.orcaRole, 'lead'),
        eq(orcaTeams.status, 'active'),
        isNull(orcaWorkers.executionDeviceId),
        isNull(workerSession.agentDeviceId),
        isNull(workerSession.remoteHostId),
        isNull(workerSession.orcaRemoteLead),
        isNull(leadSession.remoteHostId),
      ))
      .limit(1);
    if (ownerIsCurrent()) return target;
  };

  const target = await readTarget();
  if (!target) return;
  const observation = orcaScheduledReportObserver.watch(runId, target);
  let reported = false;
  return {
    dispose: observation.dispose,
    completed(run) {
      if (reported || run.sessionId !== workerSessionId) return;
      reported = true;
      observation.dispose();
      const canSend = () => ownerIsCurrent() && !observation.hasReport() && !isScheduledWorkerReportBlocked(workerSessionId);
      if (!canSend()) return;

      const resultText = stripXdtFileLinks(stripXdtImageLinks(run.resultText ?? '')).trim();
      const conclusion = resultText.length > MAX_RESULT_LENGTH
        ? `${resultText.slice(0, MAX_RESULT_LENGTH)}…`
        : resultText || '本轮已完成，未返回文字结论。';
      void dispatchInterAgentMessage({
        source: 'worker',
        targetSessionId: target.leadSessionId,
        workerId: target.workerId,
        senderLabel: 'Worker',
        autoBridge: true,
        reportClientId: `schedule-worker-report:${runId}`,
        rawContent: `【定时任务：${schedule.name}】Worker 任务已按原设置处理本轮提醒。若没有新事项，请静默结束本轮。\n\n${conclusion}`,
        silent: true,
        delivery: 'queue',
        queueNoticeIfCurrent: canSend,
        verifyQueueNotice: async () => {
          const current = await readTarget();
          return current?.teamId === target.teamId && current.workerId === target.workerId
            && current.leadSessionId === target.leadSessionId;
        },
        meta: { source: 'scheduler-host', context: `scheduled-worker-report/${runId}` },
      }).then((result) => {
        if (!result.ok) log.warn('Scheduled Worker report was not accepted', { runId });
      }).catch((error) => {
        log.warn('Could not send scheduled Worker report', { runId, error: String(error) });
      });
    },
  };
}
