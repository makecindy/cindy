import { schedulePrTriggers, type Schedule, type Scheduler } from '@cindy/maker-scheduler';
import { isGithubPrTriggerUrl } from '@cindy/maker-scheduler/pr-trigger';
import type { SchedulerMcpDeps } from '../types.js';
import { qualifyRemoteSessionIds } from './_devices.js';

export function prTriggerPreRunHookWarning(schedule: Pick<Schedule, 'prTrigger' | 'preRunHook' | 'manual'>): { message: string } | undefined {
  const trigger = schedule.prTrigger;
  if (!trigger || !isGithubPrTriggerUrl(trigger.url) || trigger.change === 'any' || !schedule.preRunHook?.command.trim()) return undefined;
  const review = trigger.change === 'review' ? 'review 不包含 PR 对话区普通评论。' : '';
  const message = schedule.manual
    ? '当前仅按事件触发，只有匹配所选 PR 变化类别时才执行前置检查脚本。' + review + '如需由脚本筛选所有 PR 动态，请改为 any；如需每轮检查，还需开启定时检查。'
    : '当前 PR 触发条件不是 any，定时轮次仅核对 PR 状态，不运行前置检查脚本；只有匹配所选变化类别时才执行脚本。' + review + '如需每轮执行脚本，请改为 any，由脚本自行筛选。';
  return { message };
}

function attachPrTriggerPreRunHookWarning<T extends Schedule>(schedule: T) {
  const warning = prTriggerPreRunHookWarning(schedule);
  return warning ? { ...schedule, prTriggerPreRunHookWarning: warning } : schedule;
}

export interface MultiPrSessionWarning {
  targetSessionId: string;
  siblingSchedules: Array<{ id: string; name: string; prUrls: string[] }>;
  message: string;
}

function isScheduleLike(value: unknown): value is Schedule {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { status?: unknown }).status === 'string',
  );
}

export async function attachMultiPrSessionWarningWithList(
  listActive: () => Promise<Schedule[]>,
  schedule: Schedule,
): Promise<Schedule & { multiPrSessionWarning?: MultiPrSessionWarning }> {
  if (schedule.status !== 'active' || !schedule.targetSessionId) return schedule;
  const ownUrls = new Set(schedulePrTriggers(schedule).map((rule) => rule.url.toLowerCase()));
  if (ownUrls.size === 0) return schedule;
  let active: Schedule[];
  try {
    active = await listActive();
  } catch {
    return schedule;
  }
  if (!Array.isArray(active)) return schedule;
  const siblings: Array<{ id: string; name: string; prUrls: string[] }> = [];
  for (const other of active) {
    if (other.id === schedule.id || other.targetSessionId !== schedule.targetSessionId) continue;
    const otherUrls = schedulePrTriggers(other).map((rule) => rule.url.toLowerCase());
    if (otherUrls.length === 0) continue;
    const hasDifferentPr = otherUrls.some((url) => !ownUrls.has(url));
    if (!hasDifferentPr) continue;
    siblings.push({ id: other.id, name: other.name, prUrls: otherUrls });
  }
  if (siblings.length === 0) return schedule;
  return {
    ...schedule,
    multiPrSessionWarning: {
      targetSessionId: schedule.targetSessionId,
      siblingSchedules: siblings,
      message:
        '目标会话已绑定其他活跃 PR 自动跟进调度；同一会话串行排队处理多条 PR 会互相阻塞并拖慢收口。除非为跨仓成对联动 PR，建议为不同 PR 各自创建独立任务跟进。',
    },
  };
}

export async function attachPrWarnings(
  scheduler: Pick<Scheduler, 'list'>,
  schedule: Schedule,
) {
  return attachPrTriggerPreRunHookWarning(await attachMultiPrSessionWarningWithList(
    () => scheduler.list({ status: 'active' }),
    schedule,
  ));
}

export async function attachRemotePrWarnings(
  deps: Pick<SchedulerMcpDeps, 'remote'>,
  deviceId: string,
  data: unknown,
): Promise<unknown> {
  if (!deps.remote || !isScheduleLike(data)) return data;
  return attachPrTriggerPreRunHookWarning(await attachMultiPrSessionWarningWithList(async () => {
    const res = await deps.remote!.invoke(deviceId, 'list', [{ status: 'active' }]);
    if (!res.ok) return [];
    const qualified = qualifyRemoteSessionIds(res.data, deviceId);
    return Array.isArray(qualified) ? (qualified as Schedule[]) : [];
  }, data));
}
