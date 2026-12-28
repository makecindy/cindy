import { z } from 'zod';

import { deviceScope, runOnDevice, writeDeviceShape } from './_devices.js';
import { resolveScheduleStopExemptOptions } from './_shared.js';
import type { LiziMcpSessionContext, SchedulerMcpDeps } from '../types.js';
import type { SchedulerToolRegistry } from '../cindy_schedulerToolRegistry.js';

export function registerScheduleDeleteTool(
  registry: SchedulerToolRegistry,
  deps: SchedulerMcpDeps,
  getSessionContext?: () => LiziMcpSessionContext,
): void {
  registry.register({
    name: 'schedule_delete',
    category: 'scheduler',
    description:
      '永久删除一条定时任务（同时级联删 schedule_runs 表里它的所有历史 run），不可撤销。' + deviceScope(deps, '默认删本机的；其它电脑上的任务传 device') + '。先核对目标与授权；本次自动跟进达到既定停止和清理条件时，可清理自身调度，无需重复确认。其他未获授权的删除须先确认，不得扩展到其他调度。在自动化任务 run 内删除自己所属的 schedule 时，本轮 run 会被豁免、自然跑完，不会被删除动作中断。若回执含 previousFailure，在原任务的收尾说明里带上该轮授权失败及后来是否已成功运行；删除本身只表示跟进结束。',
    inputShape: {
      id: z.string().min(1).describe('要删除的 schedule id'),
      ...writeDeviceShape(deps),
    },
    handler: async ({ id, device }) =>
      runOnDevice(deps, device, async (scheduler) => {
        const exemptOpts = resolveScheduleStopExemptOptions(scheduler, deps, getSessionContext?.());
        const previousFailure = await scheduler.delete(id, exemptOpts);
        return { deleted: id, ...(previousFailure ? { previousFailure } : {}) };
      }, { op: 'delete', args: [id], map: () => ({ deleted: id }) }),
  });
}
