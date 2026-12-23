import { z } from 'zod';

import { runOnDevice, writeDeviceShapeFor } from './_devices.js';
import type { SchedulerMcpDeps } from '../types.js';
import type { SchedulerToolRegistry } from '../cindy_schedulerToolRegistry.js';

export function registerScheduleRunNowTool(
  registry: SchedulerToolRegistry,
  deps: SchedulerMcpDeps,
): void {
  registry.register({
    name: 'schedule_run_now',
    category: 'scheduler',
    description:
      '立即触发一次定时任务（手动 fire；默认本机，其它电脑上的已有任务可传单台 deviceId，在任务所在电脑上运行，不支持 device="all"）。返回目标电脑受理本次触发的 runId（仅表示已受理，不代表最终运行结果，需用 schedule_list_runs 查看最终状态；遇 REMOTE_TIMEOUT / REMOTE_RESULT_UNKNOWN 时结果未知，请先查询再决定是否重试，勿自动重试）。注意：不改 nextFireAt / lastFiredAt（cron 节奏不变），但 GUI 列表的"最近触发"会刷新。',
    inputShape: {
      id: z.string().min(1).describe('要立即触发的 schedule id'),
      ...writeDeviceShapeFor(deps, 'run-now'),
    },
    handler: async ({ id, device }) => {
      const expected = deps.getApprovedScheduleGuard?.();
      return runOnDevice(deps, device,
        (scheduler) => scheduler.runNow(id, expected ? { expectedSchedule: expected } : undefined),
        { op: 'run-now', args: expected ? [id, { expectedSchedule: expected }] : [id] });
    },
  });
}
