import { z } from 'zod';

import { SCHEDULE_STATUS } from './_enums.js';
import { deviceScope, readDeviceShape, readOnDevices } from './_devices.js';
import type { LiziMcpSessionContext, SchedulerMcpDeps } from '../types.js';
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
  'recurring',
  'cronExpr',
  'intervalMs',
  'timezone',
  'manual',
  'nextFireAt',
  'lastFiredAt',
  'lastRunStatus',
  'expireAt',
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
  'silentWhenIdle',
  'groupDelivery',
  'notify',
] as const;

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_FIELD_CHARS = 256;
const SUMMARY_VALUE_BUDGET = 1024;

function compactSchedules(rows: unknown[], bounded: boolean): unknown[] {
  return rows.map((row) => {
    if (!row || typeof row !== 'object') return row;
    const schedule = row as Record<string, unknown>;
    const summary: Record<string, unknown> = {};
    const truncatedFields: string[] = [];
    let remaining = SUMMARY_VALUE_BUDGET;
    for (const key of COMPACT_SCHEDULE_KEYS) {
      const value = schedule[key];
      if (value === undefined) continue;
      const size = bounded ? JSON.stringify(value, null, 2).length : 0;
      if (key === 'id' || size <= Math.min(remaining, MAX_FIELD_CHARS)) {
        summary[key] = value;
        remaining -= size;
      } else {
        truncatedFields.push(key);
        if (key === 'name' && typeof value === 'string') {
          summary.name = Array.from(value.slice(0, 120)).slice(0, 60).join('') + '…';
        }
      }
    }
    if (typeof schedule.prompt === 'string') summary.promptChars = schedule.prompt.length;
    if (schedule.preRunHook && typeof schedule.preRunHook === 'object') {
      summary.hasPreRunHook = true;
    }
    if (schedule.scriptConfig && typeof schedule.scriptConfig === 'object') {
      summary.hasScriptConfig = true;
    }
    if (truncatedFields.length) summary.truncatedFields = truncatedFields;
    return summary;
  });
}

function schedulePage(rows: unknown[], offset: number, limit: number, compact: boolean) {
  const sorted = [...rows] as Array<{ id: string; createdAt?: number }>;
  sorted.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || a.id.localeCompare(b.id));
  const selected = sorted.slice(offset, offset + limit);
  const next = offset + selected.length;
  const hasMore = next < sorted.length;
  return {
    data: compact ? compactSchedules(selected, true) : selected,
    page: {
      total: sorted.length,
      offset,
      limit,
      hasMore,
      nextOffset: hasMore ? next : null,
      compact,
      ...(compact ? { detail: '摘要省略 prompt、脚本等正文，truncatedFields 标出因长度限制缩短或省略的字段。完整内容用 schedule_get 按 id 读取。' } : {}),
    },
  };
}

export function registerScheduleListTool(
  registry: SchedulerToolRegistry,
  deps: SchedulerMcpDeps,
  getSessionContext?: () => LiziMcpSessionContext,
): void {
  registry.register({
    name: 'schedule_list',
    category: 'scheduler',
    description:
      '列出定时任务，默认每台电脑返回 10 条摘要，完整正文用 schedule_get 按 id 读取。' +
      deviceScope(deps, '默认仅本机。查所有电脑传 device="all"，每组独立分页，partial=true 时有电脑未查到，不能断言不存在。') +
      '先按 status、targetSessionId 和 query 筛选，再按创建时间倒序、id 升序分页。page.total 为匹配总数，' +
      'page.hasMore=true 时保持筛选条件，将 page.nextOffset 传给 offset 继续查该电脑。',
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
        .describe('按 id、名称、提示词、绑定任务 id、PR 链接、工作目录或脚本命令做不区分大小写的子串匹配。'),
      compact: z.boolean().optional().describe('默认 true，摘要省略提示词和脚本正文。false 返回本页完整字段，可能很大。'),
      limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe('每台电脑每页条数，默认 10，最多 50。'),
      offset: z.number().int().min(0).optional().describe('每台电脑跳过的匹配条数，默认 0。'),
      ...readDeviceShape(deps),
    },
    handler: async ({ status, targetSessionId, query, compact, device, limit, offset }) => {
      const legacyPlugin = getSessionContext?.().hostCaller?.kind === 'plugin'
        && limit === undefined && offset === undefined;
      const filter = status ? { status } : undefined;
      return readOnDevices(
        deps,
        device,
        (scheduler) => scheduler.list(filter),
        {
          op: 'list',
          args: [filter],
          map: (rows, deviceIds) => {
            const byTarget = filterSchedulesByTargetSession(rows, targetSessionId, deviceIds);
            const filtered = filterSchedulesByText(byTarget, query);
            return legacyPlugin && compact && Array.isArray(filtered) ? compactSchedules(filtered, false) : filtered;
          },
          paginate: legacyPlugin ? undefined : rows => schedulePage(rows, offset ?? 0, limit ?? DEFAULT_LIMIT, compact ?? true),
        },
        deps.remote ? { note: '仅本机；其它电脑用 device="all"。' } : {},
      );
    },
  });
}
