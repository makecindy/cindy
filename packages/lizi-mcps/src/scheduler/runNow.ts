import { z } from 'zod';

import { runOnDevice, writeDeviceShape } from './_devices.js';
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
      '立即触发一次定时任务（手动 fire；默认本机，其它电脑上的任务传 device，在任务所在电脑上运行）。返回新建出来的 runId。注意：不改 nextFireAt / lastFiredAt（cron 节奏不变），但 GUI 列表的"最近触发"会刷新。' +
      '持续运行（lifecycle="resident"）的任务不会被再拉起一个实例，而是向常驻执行体投递一条事件；传 note 可附一句说明，脚本在事件元数据的 note 字段里收到它（例如「用户手动叫醒：检查一下 downloads 目录」）。',
    inputShape: {
      id: z.string().min(1).describe('要立即触发的 schedule id'),
      note: z
        .string()
        .max(2000)
        .optional()
        .describe(
          '可选说明，随手动事件投递给脚本。仅持续运行（lifecycle="resident"）的任务会把它交给执行体；跑完即止的任务忽略。' +
            '脚本在事件帧的 metadata.note 里读到它，可用来区分「定时到点」与「用户手动叫醒」。',
        ),
      ...writeDeviceShape,
    },
    handler: async ({ id, note, device }) => {
      const expected = deps.getApprovedScheduleGuard?.();
      const trimmedNote = note?.trim();
      const options = {
        ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(expected ? { expectedSchedule: expected } : {}),
      };
      return runOnDevice(deps, device,
        (scheduler) => scheduler.runNow(id, Object.keys(options).length ? options : undefined),
        {
          op: 'run-now',
          args: Object.keys(options).length ? [id, options] : [id],
        });
    },
  });
}
