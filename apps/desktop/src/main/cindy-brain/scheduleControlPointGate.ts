import type { FireContext, FireResult, PreRunPluginConfig, Schedule } from '@cindy/maker-scheduler';
import type { PluginUsageSource } from '@cindy/plugin-protocol';
import type { GhostControlPointResult, GhostScheduleRunPointData } from '../../shared/ghost.js';

/**
 * Backing schedule of a removed V1 teammate routine. Old rows may linger in the store; they were
 * screened by the routine's own setting, never by this gate, so keep skipping them.
 */
function isRoutineBackingSchedule(schedule: Schedule): boolean {
  return schedule.source === 'bot' && schedule.id.startsWith('routine-');
}

/**
 * 插件前置检查：放行返回 null；跳过返回跳过结果；停止时先发失败通知再抛错，
 * 用户配置的失败提醒与检查脚本拦下时一致。
 */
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
  // route 只属于开新任务时，运行前不会出现，按不反对处理。
  if (gate.action === 'allow' || gate.action === 'route') return null;
  if (!gate.failure && onApplied) {
    try {
      ctx.assertFireContext?.();
      onApplied(target.pluginId, ctx.timed || ctx.trigger || ctx.webhook ? 'automatic' : 'unspecified');
    } catch { /* An obsolete run or telemetry failure does not alter its verdict. */ }
  }
  const who = gate.failure
    ? `Plugin "${gate.ghostName}" was unavailable or did not answer; handled by this task's failure setting`
    : gate.reason ? `Stopped by plugin "${gate.ghostName}": ${gate.reason}` : `Stopped by plugin "${gate.ghostName}"`;
  if (gate.action === 'skip') return { sessionId: '', skipped: true, resultText: who };
  await notifyStopped(who);
  throw new Error(who);
}
