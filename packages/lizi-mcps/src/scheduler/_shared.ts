import {
  normalizeScheduleResidentConfig,
  parseCron,
  RESIDENT_CONFIG_DEFAULTS,
  RESIDENT_CONFIG_KEYS,
  RESIDENT_CONFIG_RANGES,
  SCHEDULER_RUN_ID_VENDOR_OPTION,
  type Scheduler,
  type ScheduleGroupDelivery,
  type ScheduleResidentConfig,
  type ScheduleResidentConfigKey,
} from '@cindy/maker-scheduler';
import { formatScheduleUnsupportedMessage, parseScheduleUnsupportedReason } from '@cindy/maker-shared/schedule-errors';
import { projectResidentExecutorStatus } from '@cindy/maker-shared/resident-executor';
import { z } from 'zod';

import type { SchedulerToolResult } from '../cindy_schedulerToolRegistry.js';
import type { LiziMcpSessionContext, SchedulerMcpDeps } from '../types.js';
import { classifySchedulerError } from './errors.js';

type GroupDeliveryInput = Omit<ScheduleGroupDelivery, 'sender'> & Pick<Partial<ScheduleGroupDelivery>, 'sender'>;

export const RESIDENT_CONFIG_KEYS_TEXT = RESIDENT_CONFIG_KEYS.join(' / ');

export const RESIDENT_CONFIG_DEFAULTS_TEXT = RESIDENT_CONFIG_KEYS.map((key) => `${key}=${RESIDENT_CONFIG_DEFAULTS[key]}`).join(' / ');

function residentNumberSchema(key: ScheduleResidentConfigKey) {
  const range = RESIDENT_CONFIG_RANGES[key];
  return z.number().int().min(range.min).max(range.max).optional();
}

export const residentConfigInputSchema = {
  heartbeatIntervalMs: residentNumberSchema('heartbeatIntervalMs'),
  heartbeatTimeoutMs: residentNumberSchema('heartbeatTimeoutMs'),
  startTimeoutMs: residentNumberSchema('startTimeoutMs'),
  eventHardCapMs: residentNumberSchema('eventHardCapMs'),
  stopGraceMs: residentNumberSchema('stopGraceMs'),
  maxRestartsPerHour: residentNumberSchema('maxRestartsPerHour'),
  breakerCooldownMs: residentNumberSchema('breakerCooldownMs'),
  memoryLimitMb: residentNumberSchema('memoryLimitMb'),
} as const satisfies Record<ScheduleResidentConfigKey, z.ZodTypeAny>;

export function resolveResidentAdmission(input: {
  lifecycle?: 'oneshot' | 'resident' | undefined;
  residentConfig?: ScheduleResidentConfig | null | undefined;
  executionMode?: 'agent' | 'script' | undefined;
  workingDir?: string | undefined;
  preRunHook?: string | undefined;
  script?: string | undefined;
  target?: string | undefined;
}): { lifecycle: 'oneshot' | 'resident'; residentConfig: ScheduleResidentConfig | null | undefined; preRunHook: string | undefined } {
  const lifecycle = input.lifecycle === 'resident' ? 'resident' : 'oneshot';
  if (lifecycle !== 'resident') {
    return { lifecycle, residentConfig: input.residentConfig, preRunHook: input.preRunHook };
  }
  if (input.executionMode !== 'script') {
    throw new Error('invalid request: lifecycle="resident" 需要 executionMode="script"（持续运行只支持脚本，Agent 派发按次执行）');
  }
  if (input.script === undefined || input.script.trim() === '') {
    throw new Error('invalid request: lifecycle="resident" 需要提供 script');
  }
  if (input.workingDir === undefined || input.workingDir.trim() === '') {
    throw new Error('invalid request: lifecycle="resident" 需要显式指定项目工作区 workingDir');
  }
  if (input.preRunHook !== undefined && input.preRunHook.trim() !== '') {
    throw new Error('invalid request: lifecycle="resident" 不允许前置检查 preRunHook（常驻脚本自行决定何时就绪）');
  }
  const normalized = normalizeScheduleResidentConfig(input.residentConfig ?? null) ?? undefined;
  const effective = { ...RESIDENT_CONFIG_DEFAULTS, ...(normalized ?? {}) };
  if (effective.heartbeatTimeoutMs < effective.heartbeatIntervalMs) {
    throw new Error(
      `invalid request: heartbeatTimeoutMs(${effective.heartbeatTimeoutMs}) 必须 ≥ heartbeatIntervalMs(${effective.heartbeatIntervalMs})`,
    );
  }
  if (effective.startTimeoutMs > effective.eventHardCapMs) {
    throw new Error(
      `invalid request: startTimeoutMs(${effective.startTimeoutMs}) 不得超过 eventHardCapMs(${effective.eventHardCapMs})`,
    );
  }
  return { lifecycle, residentConfig: normalized, preRunHook: undefined };
}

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

export function buildResidentView(
  schedule: Pick<import('@cindy/maker-scheduler').Schedule, 'id' | 'lifecycle'> & {
    residentExecutor?: import('@cindy/maker-shared/resident-executor').ResidentExecutorStatusInput | null;
  },
  deps: SchedulerMcpDeps,
  options: { local?: boolean } = {},
): Record<string, unknown> | null {
  if (schedule.lifecycle !== 'resident') return null;
  const local = options.local ?? true;
  const raw = (local ? deps.residentExecutor?.statusFor(schedule.id) : null)
    ?? schedule.residentExecutor
    ?? null;
  if (!raw) {
    return {
      state: 'unknown',
      startedAt: null,
      uptimeMs: null,
      restartCount: null,
      lastError: null,
    };
  }
  const status = projectResidentExecutorStatus(raw);
  return {
    state: status.state,
    startedAt: status.startedAt,
    uptimeMs: typeof status.startedAt === 'number' ? Date.now() - status.startedAt : null,
    restartCount: status.restartCount,
    lastError: status.lastError,
  };
}

export function buildJsonResult(payload: unknown, isError = false): SchedulerToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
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
