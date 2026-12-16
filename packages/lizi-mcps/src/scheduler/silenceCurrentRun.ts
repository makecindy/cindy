import { z } from 'zod';

import { resolveSchedulerRunIdCandidates, withScheduler } from './_shared.js';
import type { LiziMcpSessionContext, SchedulerMcpDeps } from '../types.js';
import type { SchedulerToolRegistry } from '../cindy_schedulerToolRegistry.js';

export function registerScheduleSilenceCurrentRunTool(
  registry: SchedulerToolRegistry,
  deps: SchedulerMcpDeps,
  getSessionContext?: () => LiziMcpSessionContext,
): void {
  registry.register({
    name: 'schedule_silence_current_run',
    category: 'scheduler',
    description:
      '把本轮正在执行的这一条 run 标记为静默:完成后不发桌面/飞书通知、不产生未读小红点(运行历史保留)。供自动化任务内的 agent 在确认"本轮无需用户关注"(如巡检无新动态)后调用。通常**无需传任何参数** —— 工具会自动定位你这个会话当前正在跑的 run。只有在无法识别调用会话的特殊场景才需要显式传 runId。run 已结束或当前会话没有进行中的 run 时返回 NOT_FOUND;run 失败时标记自动失效(异常仍会通知)。',
    inputShape: {
      runId: z
        .string()
        .min(1)
        .optional()
        .describe(
          '可选,通常不传。仅当工具无法从会话上下文识别本轮 run 时,才回退使用此显式 runId。',
        ),
      completed: z.boolean().optional().describe(
        '仅在本轮工作全部完成、无需报告且有意不输出最终正文时设为 true。Pi 用调用任务当前运行的成功回执区分主动静默完成与空响应；省略或 false 仍只控制通知。',
      ),
    },
    handler: async ({ runId, completed }) =>
      withScheduler(deps, async (scheduler) => {
        const { sessionId, runIds } = resolveSchedulerRunIdCandidates(
          scheduler,
          getSessionContext?.(),
          runId,
        );
        if (completed === true && !sessionId) {
          throw new Error('current session not found — silent completion requires the calling session’s in-flight run');
        }
        for (const targetRunId of runIds) {
          if (scheduler.silenceRun(targetRunId)) {
            return { silenced: true, runId: targetRunId, ...(completed === true ? { completed: true } : {}) };
          }
        }
        if (sessionId) {
          throw new Error(
            'in-flight run not found for current session — silence can only be called while this session has an automation run executing',
          );
        }
        throw new Error(
          `in-flight run not found: ${runIds[0] ?? 'unknown'} — silence can only be called while this run is executing`,
        );
      }),
  });
}
