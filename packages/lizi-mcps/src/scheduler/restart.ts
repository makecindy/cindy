import { z } from 'zod';

import { buildJsonResult, buildResidentView } from './_shared.js';
import { classifySchedulerError } from './errors.js';
import type { SchedulerMcpDeps } from '../types.js';
import type { SchedulerToolRegistry } from '../cindy_schedulerToolRegistry.js';

const NOT_RESIDENT =
  '这条定时任务不是持续运行（lifecycle="oneshot"）：跑完即止的任务没有常驻执行体可重启。要让它立即跑一次用 schedule_run_now。';
const NO_EXECUTOR =
  '这条持续运行任务当前没有执行体（可能已停用、已熔断或宿主刚启动）。先 schedule_get 看 resident.state：stop 状态会在下个触发点自动拉起，需要立刻恢复请让用户在界面点「重启执行体」。';

export function registerScheduleRestartResidentTool(
  registry: SchedulerToolRegistry,
  deps: SchedulerMcpDeps,
): void {
  registry.register({
    name: 'schedule_restart',
    category: 'scheduler',
    description:
      '重启一条持续运行任务（lifecycle="resident"）的常驻执行体：先按停止宽限放掉旧进程（超时按进程树强杀），再重新拉起并等它就绪。不改启停状态（active 仍 active、paused 仍 paused），不影响 cron 节奏，也不产生新的 run。用于用户反馈执行体无响应、卡死，或改了脚本想让它重新加载时。只对本机有效；跑完即止的任务没有执行体，会返回明确状态而不是报错重试。',
    inputShape: {
      id: z.string().min(1).describe('要重启执行体的持续运行任务 id'),
    },
    handler: async ({ id }) => {
      const residentExecutor = deps.residentExecutor;
      if (!residentExecutor) {
        return buildJsonResult(
          { ok: false, error: { code: 'RESIDENT_UNSUPPORTED', message: NO_EXECUTOR } },
          true,
        );
      }
      try {
        const schedule = await deps.getScheduler().get(id);
        if (!schedule) {
          return buildJsonResult(
            { ok: false, error: { code: 'SCHEDULE_NOT_FOUND', message: `找不到定时任务 ${id}。` } },
            true,
          );
        }
        if (schedule.lifecycle !== 'resident') {
          return buildJsonResult(
            { ok: false, error: { code: 'NOT_RESIDENT', message: NOT_RESIDENT } },
            true,
          );
        }
        await residentExecutor.restart(schedule);
        return buildJsonResult({
          ok: true,
          data: {
            id,
            resident: buildResidentView(schedule, deps),
          },
        });
      } catch (err) {
        const { code, message } = classifySchedulerError(err);
        return buildJsonResult({ ok: false, error: { code, message } }, true);
      }
    },
  });
}
