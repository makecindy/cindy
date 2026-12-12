import type { FireContext, PreRunHookRunResult, Schedule } from '@cindy/maker-scheduler';

export const PRE_RUN_HOOK_SKIP_EXIT_CODE = 2;

export const PRE_RUN_HOOK_UTILITY_SERVICE_NAME = 'cindy-schedule-hook';

export interface PreRunHookStdinPayload extends Pick<FireContext, 'runId' | 'firedAt' | 'webhook' | 'trigger'> {
  event: 'schedule-pre-run';
  scheduleId: string;
  scheduleName: string;
  workingDir?: string;
  lastFinishedAt?: number;
  webhookHealthy?: boolean;
}

export function isPreRunHookAborted(hook: Pick<PreRunHookRunResult, 'status' | 'aborted'>, signal: AbortSignal): boolean {
  return hook.status === 'aborted' || hook.aborted || signal.aborted;
}

export function buildPreRunHookPayload(
  schedule: Pick<Schedule, 'id' | 'name' | 'lastFinishedAt'>,
  ctx: Pick<FireContext, 'runId' | 'firedAt' | 'webhook' | 'trigger'>,
  workingDir: string | undefined,
  webhookHealthy: boolean,
): PreRunHookStdinPayload {
  return {
    event: 'schedule-pre-run',
    scheduleId: schedule.id,
    scheduleName: schedule.name,
    runId: ctx.runId,
    firedAt: ctx.firedAt,
    ...(workingDir !== undefined ? { workingDir } : {}),
    lastFinishedAt: schedule.lastFinishedAt,
    ...(ctx.webhook ? { webhook: ctx.webhook } : {}),
    ...(ctx.trigger ? { trigger: ctx.trigger } : {}),
    ...(webhookHealthy ? { webhookHealthy: true } : {}),
  };
}

export function parseCindyNodeScriptPath(command: string): string | undefined {
  return /^cindy-node-script\s+"([^"\r\n]+)"\s*$/.exec(command.trim())?.[1];
}
