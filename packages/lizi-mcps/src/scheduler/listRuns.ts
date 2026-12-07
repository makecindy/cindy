/**
 * scheduler/listRuns.ts — schedule_list_runs tool
 */

import { z } from 'zod';

import { readDeviceShape, readOnDevices } from './_devices.js';
import type { SchedulerMcpDeps } from '../types.js';
import type { SchedulerToolRegistry } from '../cindy_schedulerToolRegistry.js';
import type { ScheduleRun } from '@cindy/maker-scheduler';

export function registerScheduleListRunsTool(
  registry: SchedulerToolRegistry,
  deps: SchedulerMcpDeps,
): void {
  registry.register({
    name: 'schedule_list_runs',
    category: 'scheduler',
    description:
      '列出某条定时任务的历史触发记录（按 firedAt 倒序）。默认查本机；其它电脑传 device=<deviceId>。可用 runId 从近期历史核对一轮。插件单主机任务可返回主机校验原因，完成时 execution_device_id 取自该轮已验证的设备。',
    inputShape: {
      scheduleId: z.string().min(1).describe('Schedule id'),
      runId: z.string().min(1).optional().describe('Constrain the returned history to one exact recent run'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe('返回最近 N 条；省略 = storage 默认 50'),
      ...readDeviceShape,
    },
    handler: async ({ scheduleId, limit, device, runId }) => {
      return readOnDevices(deps, device, (scheduler) => scheduler.listRuns(scheduleId, limit), {
        op: 'list-runs',
        args: [scheduleId, limit],
        map: data => {
          if (!Array.isArray(data)) return data;
          return (data as ScheduleRun[]).filter(run => !runId || run.id === runId).map(run => {
            const host = run.preRunHookResult?.automationHost;
            return host?.reason === 'HOST_VERIFIED' && host.attemptedDeviceId && run.status === 'success'
              ? { ...run, execution_device_id: host.attemptedDeviceId }
              : run;
          });
        },
      });
    },
  });
}
