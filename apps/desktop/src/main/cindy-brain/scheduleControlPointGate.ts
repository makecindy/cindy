import type { FireContext, FireResult, PreRunPluginConfig, Schedule } from '@cindy/maker-scheduler';
import type { PluginUsageSource } from '@cindy/plugin-protocol';
import type { GhostControlPointResult, GhostScheduleRunPointData } from '../../shared/ghost.js';

function isRoutineBackingSchedule(schedule: Schedule): boolean {
  return schedule.source === 'bot' && schedule.id.startsWith('routine-');
}

export function canConfirmSkippedPreRunCheck(schedule: Schedule, completed: 'plugin' | 'pr-status'): boolean {
  return !schedule.preRunHook?.command.trim() &&
    (completed === 'plugin' ? !schedule.prTrigger : !schedule.preRunPlugin);
}

export async function screenScheduleRun(
  screen: (
    point: 'will-schedule-run',
    data: GhostScheduleRunPointData,
    target: PreRunPluginConfig,
  ) => Promise<GhostControlPointResult>,
  schedule: Schedule,
  ctx: FireContext,
  notifyStopped: (errorMsg: string) => Promise<void>,
  onApplied?: (pluginId: string, source: PluginUsageSource) => void,
): Promise<FireResult | null> {
  const target = schedule.preRunPlugin;
  if (!target || ctx.resumeSessionId || isRoutineBackingSchedule(schedule)) return null;
  const startedAt = Date.now();
  const gate = await screen('will-schedule-run', {
    scheduleId: schedule.id,
    runId: ctx.runId,
    name: schedule.name,
    prompt: schedule.executionMode === 'script' ? '' : schedule.prompt,
    executionMode: schedule.executionMode === 'script' ? 'script' : 'agent',
    trigger: schedule.manual ? 'manual' : schedule.intervalMs ? 'interval' : schedule.recurring === false ? 'once' : 'cron',
    firedAt: ctx.firedAt,
  }, target);
  if (ctx.signal.aborted) throw new DOMException('aborted', 'AbortError');
  const durationMs = Math.max(0, Date.now() - startedAt);
  if (gate.action === 'allow' || gate.action === 'route') return null;
  if (!gate.failure && onApplied) {
    try {
      ctx.assertFireContext?.();
      onApplied(target.pluginId, ctx.timed || ctx.trigger || ctx.webhook ? 'automatic' : 'unspecified');
    } catch { }
  }
  const who = gate.failure
    ? `Plugin "${gate.ghostName}" was unavailable or did not answer; handled by this task's failure setting`
    : gate.reason ? `Stopped by plugin "${gate.ghostName}": ${gate.reason}` : `Stopped by plugin "${gate.ghostName}"`;
  if (gate.action === 'skip') {
    if (!gate.failure) {
      const checkSucceeded = canConfirmSkippedPreRunCheck(schedule, 'plugin');
      await ctx.onPreRunHookCompleted?.({
        status: 'skipped',
        decision: 'skip',
        exitCode: null,
        durationMs,
        ...(checkSucceeded ? { checkSucceeded: true } : {}),
        stdout: who,
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
      });
      return {
        sessionId: '',
        skipped: true,
        resultText: who,
        ...(checkSucceeded ? { preRunCheckSucceeded: true } : {}),
      };
    }
    return { sessionId: '', skipped: true, resultText: who };
  }
  await ctx.onPreRunHookCompleted?.({
    status: 'failed',
    decision: 'block',
    exitCode: null,
    durationMs,
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    aborted: false,
    error: who,
  });
  await notifyStopped(who);
  throw new Error(who);
}
