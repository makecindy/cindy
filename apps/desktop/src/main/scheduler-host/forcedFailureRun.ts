import type { Logger, Notifier, Schedule, ScheduleNotificationGuard, ScheduleRun } from '@cindy/maker-scheduler';
import { imText } from '../im/shared/imText.js';

export function buildForcedFailureRun(input: {
  scheduleId: string;
  runId: string;
  errorMsg: string;
  run: ScheduleRun | undefined;
  now: number;
  autoPaused?: boolean;
}): ScheduleRun {
  const { scheduleId, runId, errorMsg, run, now } = input;
  if (run !== undefined && run.status !== 'running') {
    if (!input.autoPaused) return run;
    return {
      ...run,
      id: `${run.id}:auto-paused`,
      completionNotificationRequested: true,
      errorMsg,
      resultText: [run.resultText?.trim(), errorMsg].filter(Boolean).join('\n\n'),
    };
  }
  return {
    ...(run ?? { id: runId, scheduleId, firedAt: now }),
    status: 'failed',
    finishedAt: run?.finishedAt ?? now,
    errorMsg,
  };
}

export async function deliverScheduleRunNotification(input: {
  schedule: Schedule;
  run: ScheduleRun;
  now?: number;
  notifier: Notifier;
  touchUserSendInDb?: (sessionId: string, atMs?: number) => Promise<void>;
  logger?: Logger;
  logTag?: string;
  swallowNotifyError?: boolean;
  guard?: ScheduleNotificationGuard;
}): Promise<ScheduleRun> {
  const { guard } = input;
  if (guard && (!await guard.confirmCurrent() || !guard.isCurrent())) return input.run;
  const targetSessionId = input.run.sessionId || input.schedule.targetSessionId;
  if (targetSessionId && input.touchUserSendInDb) {
    const activityAt = Math.max(input.run.firedAt, input.run.finishedAt ?? input.now ?? 0);
    try {
      await input.touchUserSendInDb(targetSessionId, activityAt);
    } catch (err) {
      input.logger?.warn?.(input.logTag ?? '[scheduler-host] touchUserSend before notify failed', {
        scheduleId: input.schedule.id,
        runId: input.run.id,
        sessionId: targetSessionId,
        ...(!guard ? { error: err instanceof Error ? err.message : String(err) } : {}),
      });
    }
  }
  if (input.swallowNotifyError) {
    try {
      if (guard) {
        if (guard.isCurrent()) await input.notifier.notify(input.schedule, input.run, guard);
      } else {
        await input.notifier.notify(input.schedule, input.run);
      }
    } catch (err) {
      if (guard) input.logger?.warn?.('guarded schedule notification failed');
      else input.logger?.warn?.('notifier.notify threw (should not happen)', err);
    }
  } else {
    await input.notifier.notify(input.schedule, input.run);
  }
  return input.run;
}

export async function deliverForcedFailureNotification(input: {
  schedule: Schedule;
  runId: string;
  errorMsg: string;
  run: ScheduleRun | undefined;
  now: number;
  autoPaused?: boolean;
  permissionBlocks?: { count: number; tools: string[] };
  notifier: Notifier;
  touchUserSendInDb?: (sessionId: string, atMs?: number) => Promise<void>;
  logger?: Logger;
}): Promise<ScheduleRun> {
  const blocks = input.permissionBlocks;
  const errorMsg = input.autoPaused && blocks
    ? imText('scheduler.permissionAutoPaused', {
        runs: blocks.count,
        tools: blocks.tools.length ? ` (${blocks.tools.join(', ')})` : '',
      })
    : input.errorMsg;
  const forcedRun = buildForcedFailureRun({
    scheduleId: input.schedule.id,
    runId: input.runId,
    errorMsg,
    run: input.run,
    now: input.now,
    ...(input.autoPaused ? { autoPaused: true } : {}),
  });
  return deliverScheduleRunNotification({
    schedule: input.schedule,
    run: forcedRun,
    now: input.now,
    notifier: input.notifier,
    touchUserSendInDb: input.touchUserSendInDb,
    logger: input.logger,
    logTag: '[scheduler-host] touchUserSend on forced failure failed',
  });
}
