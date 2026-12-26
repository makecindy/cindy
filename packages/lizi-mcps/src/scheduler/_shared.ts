import {
  parseCron,
  SCHEDULER_RUN_ID_VENDOR_OPTION,
  type Scheduler,
  type ScheduleGroupDelivery,
} from '@cindy/maker-scheduler';
import { formatScheduleUnsupportedMessage, parseScheduleUnsupportedReason } from '@cindy/maker-shared/schedule-errors';

import type { SchedulerToolResult } from '../cindy_schedulerToolRegistry.js';
import type { LiziMcpSessionContext, SchedulerMcpDeps } from '../types.js';
import { classifySchedulerError } from './errors.js';

type GroupDeliveryInput = Omit<ScheduleGroupDelivery, 'sender'> & Pick<Partial<ScheduleGroupDelivery>, 'sender'>;

export async function resolveGroupDeliveryInput(
  input: GroupDeliveryInput,
  deps: SchedulerMcpDeps,
  context: LiziMcpSessionContext | undefined,
): Promise<ScheduleGroupDelivery> {
  const sessionId = context?.sessionId;
  const callerBotId = sessionId && (!input.sender || (input.sender === 'bot' && !input.botId))
    ? await deps.resolveCallerCompanionBotId?.(sessionId)
    : undefined;
  const { sender = callerBotId ? 'bot' : 'assistant', botId: explicitBotId, ...rest } = input;
  const botId = sender === 'bot' ? explicitBotId ?? callerBotId : undefined;
  if (sender === 'bot' && !botId) {
    throw new Error('invalid request: groupDelivery.sender="bot" 需要指定 botId（或在伙伴会话中省略由宿主自动填充）');
  }
  return { ...rest, sender, ...(botId ? { botId } : {}) };
}

export function resolveSchedulerRunIdCandidates(
  scheduler: Pick<Scheduler, 'resolveInflightRunForSession'>,
  sessionContext: LiziMcpSessionContext | undefined,
  explicitRunId?: string,
): { sessionId?: string; runIds: string[] } {
  const sessionId = sessionContext?.sessionId;
  const hostOwnedRunId = sessionContext?.vendorOptions?.[SCHEDULER_RUN_ID_VENDOR_OPTION];
  const mappedRunId = sessionId
    ? scheduler.resolveInflightRunForSession(sessionId)
    : undefined;
  const runIds: string[] = [];

  if (typeof hostOwnedRunId === 'string' && hostOwnedRunId.length > 0) {
    runIds.push(hostOwnedRunId);
  }
  if (typeof mappedRunId === 'string' && mappedRunId.length > 0 && !runIds.includes(mappedRunId)) {
    runIds.push(mappedRunId);
  }
  if (!sessionId && runIds.length === 0 && explicitRunId) {
    runIds.push(explicitRunId);
  }

  return { sessionId, runIds };
}

export function resolveStrictSchedulerRunId(
  sessionContext: LiziMcpSessionContext | undefined,
  expectedRunId: string,
): string | undefined {
  const sessionId = sessionContext?.sessionId;
  const hostOwnedRunId = sessionContext?.vendorOptions?.[SCHEDULER_RUN_ID_VENDOR_OPTION];
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
  if (typeof hostOwnedRunId !== 'string' || hostOwnedRunId.length === 0) return undefined;
  return hostOwnedRunId === expectedRunId ? expectedRunId : undefined;
}

export function resolveScheduleStopExemptOptions(
  scheduler: Pick<Scheduler, 'resolveInflightRunForSession'>,
  deps: Pick<SchedulerMcpDeps, 'getPluginPendingCallSessionIds'>,
  sessionContext: LiziMcpSessionContext | undefined,
): { exemptRunId?: string; exemptRunIds?: readonly string[] } | undefined {
  const sessionId = sessionContext?.sessionId;
  if (sessionId) {
    const exemptRunId = scheduler.resolveInflightRunForSession(sessionId);
    return exemptRunId ? { exemptRunId } : undefined;
  }
  const pluginId = sessionContext?.hostCaller?.kind === 'plugin'
    ? sessionContext.hostCaller.pluginId
    : undefined;
  if (!pluginId || !deps.getPluginPendingCallSessionIds) return undefined;
  const runIds = new Set<string>();
  for (const pendingSessionId of deps.getPluginPendingCallSessionIds(pluginId)) {
    if (!pendingSessionId) continue;
    const runId = scheduler.resolveInflightRunForSession(pendingSessionId);
    if (runId) runIds.add(runId);
  }
  if (runIds.size === 0) return undefined;
  if (runIds.size === 1) return { exemptRunId: [...runIds][0] };
  return { exemptRunIds: [...runIds] };
}

export function assertCronAndTimezoneValid(cronExpr?: string, timezone?: string): void {
  if (cronExpr !== undefined) {
    try {
      parseCron(cronExpr);
    } catch (err) {
      throw new Error(`invalid cronExpr: ${(err as Error).message}`);
    }
  }
  if (timezone !== undefined) {
    try {
      new Intl.DateTimeFormat(undefined, { timeZone: timezone });
    } catch {
      throw new Error(`invalid timezone: ${timezone}`);
    }
  }
}

export function buildJsonResult(payload: unknown, isError = false): SchedulerToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export const WECHAT_DELIVERY_NOTICE =
  '此计划绑定当前会话，触发后只在应用内回复，未配置自动回发微信。请在向用户确认时说明这一点：执行成功不能证明微信送达。';

export function withWechatDeliveryNotice<T extends object>(
  result: T,
  deps: Pick<SchedulerMcpDeps, 'isWechatCaller'>,
  context: LiziMcpSessionContext | undefined,
  targetSessionId: string | undefined,
): T & { wechatDeliveryNotice?: string } {
  const callerSessionId = context?.sessionId;
  const boundToCurrentSession = Boolean(callerSessionId && targetSessionId === callerSessionId);
  if (!boundToCurrentSession || !context) return result;
  const fromWechat = context.vendorOptions?.source === 'wechat'
    || deps.isWechatCaller?.(context) === true;
  return fromWechat ? { ...result, wechatDeliveryNotice: WECHAT_DELIVERY_NOTICE } : result;
}

export async function withScheduler(
  deps: SchedulerMcpDeps,
  fn: (scheduler: Scheduler) => Promise<unknown>,
): Promise<SchedulerToolResult> {
  try {
    const data = await fn(deps.getScheduler());
    return buildJsonResult({ ok: true, data });
  } catch (err) {
    const { code, message } = classifySchedulerError(err);
    const reason = code === 'INVALID_PARAMS' ? parseScheduleUnsupportedReason(message) : undefined;
    const detail = reason && deps.describeUnsupportedReason
      ? formatScheduleUnsupportedMessage(reason, deps.describeUnsupportedReason(reason)) : message;
    return buildJsonResult({ ok: false, code, message: detail }, true);
  }
}
