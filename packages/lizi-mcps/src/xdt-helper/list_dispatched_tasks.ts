import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';
import type { TaskDigestPhase } from './get_task_digest.js';
import type { XdtHelperHistoryDeps } from './_history_types.js';
import { decodeCursor, encodeCursor } from './_history_cursor.js';
import { resolveHistoryScope } from './_history_scope.js';
import { errorPayload, okPayload } from './_payload.js';

export interface DispatchedTaskHostRow {
  session_id: string;
  title: string;
  archived: boolean;
  phase: TaskDigestPhase;
  idle_minutes: number | null;
  pr: string | null;
  last_line: { role: 'user' | 'assistant'; text: string } | null;
  shared?: boolean;
  activity_at_ms?: number;
}

export interface DispatchedTaskWire {
  session_id: string;
  sessionUrl?: string;
  title: string;
  archived?: true;
  phase: TaskDigestPhase;
  idle_minutes: number | null;
  pr?: string;
  last_line?: string;
}

export const DISPATCHED_TASKS_MAX_ROWS = 30;
export const DISPATCHED_TASKS_MAX_BYTES = 12_288;
export const DISPATCHED_TASK_LINE_MAX = 100;
const TITLE_MAX = 80;

function clip(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

export function toDispatchedTaskWire(row: DispatchedTaskHostRow, sessionUrl?: string): DispatchedTaskWire {
  const line = row.shared ? null : clip(row.last_line?.text, DISPATCHED_TASK_LINE_MAX);
  const pr = clip(row.pr, 160);
  return {
    session_id: row.session_id,
    ...(sessionUrl ? { sessionUrl } : {}),
    title: clip(row.title, TITLE_MAX) ?? '',
    ...(row.archived ? { archived: true as const } : {}),
    phase: row.phase,
    idle_minutes: row.idle_minutes,
    ...(pr ? { pr } : {}),
    ...(line ? { last_line: `${row.last_line?.role === 'assistant' ? '任务' : '来信'}：${line}` } : {}),
  };
}

const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

export function boundDispatchedTasks(tasks: DispatchedTaskWire[]): { tasks: DispatchedTaskWire[]; truncated: boolean } {
  let rows = tasks.slice(0, DISPATCHED_TASKS_MAX_ROWS);
  let truncated = rows.length < tasks.length;
  if (bytes(rows) > DISPATCHED_TASKS_MAX_BYTES) rows = rows.map(({ sessionUrl: _url, ...rest }) => rest);
  if (bytes(rows) > DISPATCHED_TASKS_MAX_BYTES) {
    rows = rows.map((row) => row.last_line
      ? { ...row, last_line: clip(row.last_line, Math.floor(DISPATCHED_TASK_LINE_MAX / 2)) ?? undefined }
      : row);
  }
  if (bytes(rows) > DISPATCHED_TASKS_MAX_BYTES) rows = rows.map(({ last_line: _line, ...rest }) => rest);
  while (rows.length > 0 && bytes(rows) > DISPATCHED_TASKS_MAX_BYTES) {
    rows = rows.slice(0, -1);
    truncated = true;
  }
  return { tasks: rows, truncated };
}

const DESCRIPTION = [
  '列出当前任务用 send_to_session 新建（派出）的本机任务，每个一行：阶段 phase、距最后一次动静的分钟数 idle_minutes、PR、最近一行 last_line（「任务：」是它自己说的，「来信：」是发给它的输入）。',
  '想知道派出去的任务怎么样了时先调这一个，不要逐个 get_task_digest；要看某一件的细节再用 get_task_digest 或 get_chat_history。',
  'phase 与 get_task_digest 相同：running 运行中 / waiting-permission 等权限 / waiting-answer 等回答 / errored 出错 / finished 本轮已结束 / idle 空闲 / provisioning 准备中。finished 只表示本轮结束，不代表目标已完成。',
  '默认只列未归档的；include_archived=true 时包含已归档的；active_within_minutes 只列这段时间内有活动的。',
  '只列本机任务：在其他电脑上新建的派出任务不在结果里。「协同」的 Worker 不在这里，用 cindy_orca 的 list_workers。',
].join('\n');

export interface ListDispatchedTasksToolDeps {
  breaker?: import('./sendToSessionCreateBreaker.js').SendToSessionCreateBreaker;
  history: XdtHelperHistoryDeps;
  getSessionContext?: () => LiziMcpSessionContext | undefined;
}

export function registerListDispatchedTasksTool(
  registry: XdtHelperToolRegistry,
  deps: ListDispatchedTasksToolDeps,
): void {
  const list = deps.history.listDispatchedTasks;
  if (!list) return;
  registry.register({
    name: 'list_dispatched_tasks',
    category: 'history',
    description: DESCRIPTION,
    inputShape: {
      include_quota: z.boolean().optional().describe('附上本任务及本机同账号的自动新建余量。nextAt 为预计恢复时间（毫秒时间戳），在途时仅供估计，limit 为 null 表示该项关闭。'),
      include_archived: z.boolean().optional().describe('包含已归档的派出任务，默认 false'),
      active_within_minutes: z
        .number()
        .int()
        .min(1)
        .max(60 * 24 * 30)
        .optional()
        .describe('只列这么多分钟内有活动的'),
      cursor: z
        .string()
        .min(1)
        .max(256)
        .optional()
        .describe('上一页返回的 next_cursor，用于继续查看更早的派出任务'),
    },
    handler: async ({ include_quota, include_archived, active_within_minutes, cursor }) => {
      const callerContext = deps.getSessionContext?.();
      const callerSessionId = callerContext?.sessionId;
      if (!callerSessionId && callerContext?.hostCaller?.kind === 'plugin') {
        return errorPayload('UNSUPPORTED_CAPABILITY', 'Dispatched tasks belong to the calling task; plugins have none.');
      }
      if (!callerSessionId) return errorPayload('NO_SESSION_CONTEXT', '只能在任务里调用，用来查看本任务派出的任务。');
      const decodedCursor = cursor !== undefined ? decodeCursor(cursor) : null;
      if (cursor !== undefined && !decodedCursor) {
        return errorPayload('INVALID_ARGS', 'cursor 格式无效，请使用上一页返回的 next_cursor。');
      }
      const scope = await resolveHistoryScope(deps.history, deps.getSessionContext, null);
      if (!scope.ok) return errorPayload(scope.errorCode, scope.message);
      const quota = include_quota && deps.breaker ? { creation_quota: deps.breaker.snapshot(callerSessionId) } : {};
      if (scope.sessionIds !== null && scope.sessionIds.length === 0) {
        return okPayload({
          ...quota,
          total: 0,
          tasks: [],
          scope_note: '只列本机任务；在其他电脑上新建的派出任务没有列出。',
        });
      }
      const result = await list({
        callerSessionId,
        sessionIds: scope.sessionIds,
        includeArchived: include_archived === true,
        activeWithinMinutes: active_within_minutes ?? null,
        cursor: decodedCursor,
      });
      if (!result.ok) return errorPayload(result.errorCode, result.message);
      const allowed = scope.sessionIds === null ? null : new Set(scope.sessionIds);
      const visible = result.rows.filter((row) => allowed === null || allowed.has(row.session_id));
      const wire = visible.map((row) =>
        toDispatchedTaskWire(row, deps.history.sessionUrl?.(row.session_id)));
      const bounded = boundDispatchedTasks(wire);
      const filteredOut = result.rows.length - visible.length;
      const total = Math.max(0, result.total - filteredOut);
      const remaining = Math.max(0, (result.remaining ?? result.total) - filteredOut);
      const hidden = Math.max(0, remaining - bounded.tasks.length);
      const hasMore = bounded.truncated || hidden > 0;
      const lastVisible = bounded.tasks.length > 0 ? visible[bounded.tasks.length - 1] : undefined;
      const nextCursor =
        hasMore &&
        lastVisible &&
        typeof lastVisible.activity_at_ms === 'number' &&
        Number.isFinite(lastVisible.activity_at_ms)
          ? encodeCursor({ createdAt: lastVisible.activity_at_ms, id: lastVisible.session_id })
          : undefined;
      return okPayload({
        ...quota,
        total,
        tasks: bounded.tasks,
        ...(hasMore
          ? {
              truncated: true,
              ...(nextCursor ? { next_cursor: nextCursor } : {}),
              hint: nextCursor
                ? `还有 ${hidden} 个没有列出，可传 cursor 继续翻页，或用 active_within_minutes 缩小范围。`
                : `还有 ${hidden} 个没有列出，可用 active_within_minutes 缩小范围。`,
            }
          : {}),
        scope_note: '只列本机任务；在其他电脑上新建的派出任务没有列出。',
      });
    },
  });
}
