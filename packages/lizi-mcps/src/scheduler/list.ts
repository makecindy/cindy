import { z } from 'zod';

import { SCHEDULE_STATUS } from './_enums.js';
import { readDeviceShape, readOnDevices } from './_devices.js';
import { buildResidentView } from './_shared.js';
import type { SchedulerMcpDeps } from '../types.js';
import type { SchedulerToolRegistry } from '../cindy_schedulerToolRegistry.js';

export function filterSchedulesByText(rows: unknown, query: string | undefined): unknown {
  const needle = query?.trim().toLowerCase();
  if (!needle || !Array.isArray(rows)) return rows;
  return rows.filter((row) => {
    if (!row || typeof row !== 'object') return false;
    const schedule = row as Record<string, unknown>;
    return [
      schedule.id,
      schedule.name,
      schedule.prompt,
      schedule.targetSessionId,
      (schedule.prTrigger as { url?: string } | undefined)?.url,
      schedule.workingDir,
      (schedule.preRunHook as { command?: unknown } | undefined)?.command,
      (schedule.scriptConfig as { command?: unknown } | undefined)?.command,
    ].some((value) => typeof value === 'string' && value.toLowerCase().includes(needle));
  });
}

function splitTargetSessionId(value: string): { deviceId: string | null; sessionId: string } {
  const separator = value.indexOf('::');
  return separator < 0
    ? { deviceId: null, sessionId: value.trim() }
    : { deviceId: value.slice(0, separator).trim(), sessionId: value.slice(separator + 2).trim() };
}

function filterSchedulesByTargetSession(
  rows: unknown,
  targetSessionId: string | undefined,
  deviceIds: readonly string[],
): unknown {
  if (!targetSessionId?.trim() || !Array.isArray(rows)) return rows;
  const requested = splitTargetSessionId(targetSessionId);
  if (!requested.sessionId || (requested.deviceId !== null && !deviceIds.includes(requested.deviceId))) {
    return [];
  }
  return rows.filter((row) => {
    if (!row || typeof row !== 'object') return false;
    const raw = (row as Record<string, unknown>).targetSessionId;
    if (typeof raw !== 'string') return false;
    const binding = splitTargetSessionId(raw);
    return binding.sessionId === requested.sessionId
      && (requested.deviceId === null || binding.deviceId === null || deviceIds.includes(binding.deviceId));
  });
}

const COMPACT_SCHEDULE_KEYS = [
  'id',
  'name',
  'status',
  'kind',
  'jobType',
  'executionMode',
  'lifecycle',
  'residentConfig',
  'residentExecutor',
  'recurring',
  'cronExpr',
  'intervalMs',
  'timezone',
  'manual',
  'targetSessionId',
  'workingDir',
  'agentKind',
  'modelAgentKind',
  'model',
  'providerId',
  'modelAgentDeviceId',
  'agentDeviceId',
  'modelGroupId',
  'modelSelectionWarning',
  'prTrigger',
  'nextFireAt',
  'lastFiredAt',
  'lastRunStatus',
  'silentWhenIdle',
  'groupDelivery',
  'notify',
  'expireAt',
] as const;

export function compactSchedules(rows: unknown): unknown {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) => {
    if (!row || typeof row !== 'object') return row;
    const schedule = row as Record<string, unknown>;
    const summary: Record<string, unknown> = {};
    for (const key of COMPACT_SCHEDULE_KEYS) {
      if (schedule[key] !== undefined) summary[key] = schedule[key];
    }
    if (typeof schedule.prompt === 'string') summary.promptChars = schedule.prompt.length;
    if (schedule.preRunHook && typeof schedule.preRunHook === 'object') {
      summary.hasPreRunHook = true;
    }
    if (schedule.scriptConfig && typeof schedule.scriptConfig === 'object') {
      summary.hasScriptConfig = true;
    }
    return summary;
  });
}

export function registerScheduleListTool(
  registry: SchedulerToolRegistry,
  deps: SchedulerMcpDeps,
): void {
  registry.register({
    name: 'schedule_list',
    category: 'scheduler',
    description:
      '列出定时任务。默认只列本机的（与本机 GUI 列表同源同形）；定时任务保存在各自的电脑上，要确认「有没有 / 是否在跑」须传 device="all" 把其它电脑一并查到，结果按电脑分组，没查到的电脑会写明原因（partial=true 时不能断言不存在）。可按 status（active / paused / expired）、targetSessionId（精确匹配绑定任务 id）和 query（按名称、提示词、绑定任务 id、工作目录、检查脚本命令做文本匹配，如 PR 链接）筛选。默认返回 Schedule[] 完整字段；数量较多时推荐传 compact=true 只返回关键摘要（省略长 prompt / 脚本正文），需要详情再对单条调 schedule_get。运行方式看 lifecycle（oneshot 跑完即止 / resident 持续运行）；持续运行的任务另带 resident 运行态（state、startedAt、uptimeMs、restartCount、lastError），跑完即止的不带。',
    inputShape: {
      status: z
        .enum(SCHEDULE_STATUS)
        .optional()
        .describe('过滤指定状态；不传 = 不按状态过滤'),
      targetSessionId: z
        .string()
        .min(1)
        .max(512)
        .optional()
        .describe('精确筛选绑定到指定任务 id 的定时任务（支持传裸 sessionId 或 deviceId::sessionId）。'),
      query: z
        .string()
        .min(1)
        .max(512)
        .optional()
        .describe('文本筛选（不区分大小写的子串匹配），如 PR 链接、任务 id 或名称片段。'),
      compact: z
        .boolean()
        .optional()
        .describe('true = 返回轻量摘要（省略 prompt / preRunHook / scriptConfig 正文，防止列表过大触发输出溢出）；省略或 false = 返回完整 Schedule[]。'),
      ...readDeviceShape,
    },
    handler: async ({ status, targetSessionId, query, compact, device }) =>
      readOnDevices(
        deps,
        device,
        (scheduler) => scheduler.list(status ? { status } : undefined),
        {
          op: 'list',
          args: [status ? { status } : undefined],
          map: (rows, deviceIds) => {
            const local = deviceIds.includes('local');
            const byTarget = filterSchedulesByTargetSession(rows, targetSessionId, deviceIds);
            const filtered = filterSchedulesByText(byTarget, query);
            const shaped = compact ? compactSchedules(filtered) : filtered;
            if (!Array.isArray(shaped)) return shaped;
            return shaped.map((row) => {
              if (!row || typeof row !== 'object') return row;
              const resident = buildResidentView(
                row as unknown as Parameters<typeof buildResidentView>[0],
                deps,
                { local },
              );
              return resident ? { ...(row as object), resident } : row;
            });
          },
        },
        deps.remote ? { note: '仅本机；其它电脑用 device="all"。' } : {},
      ),
  });
}
