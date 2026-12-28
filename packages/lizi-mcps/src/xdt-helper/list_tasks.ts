import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';
import type { XdtHelperHistoryDeps } from './_history_types.js';
import {
  historyDeviceShape,
  historyDeviceDescription,
  queryHistoryDevices,
} from './_history_devices.js';
import { resolveHistoryScope } from './_history_scope.js';
import { errorPayload, okPayload } from './_payload.js';

export type HistoryTaskView =
  | 'inbox'
  | 'working'
  | 'needs_attention'
  | 'snoozed'
  | 'archived'
  | 'all';

export type HistoryTaskScope = 'mine' | 'all';

export type HistoryTaskPhaseFilter =
  | 'provisioning'
  | 'running'
  | 'waiting-permission'
  | 'waiting-answer'
  | 'waiting_interaction'
  | 'errored'
  | 'finished'
  | 'idle'
  | 'needs_attention';

export interface HistoryTaskCallerOwner {
  botId: string | null;
  isCindy: boolean;
  targetIsCindy?: boolean;
}

export interface HistoryTaskItem {
  id: string;
  title: string;
  kind: 'companion' | 'task';
  project?: string;
  section: 'inbox' | 'working' | 'snoozed' | 'archived' | null;
  phase: string;
  waitingKind?: 'permission' | 'answer';
  attention: boolean;
  waiting?: boolean;
  errored?: boolean;
  unread?: boolean;
  following?: boolean;
  pinned?: boolean;
  archived?: boolean;
  snoozedUntil?: string;
  ownerBotId?: string;
  companion?: { id: string; role: string; name?: string };
  queuedCount?: number;
  idleMinutes?: number;
  lastActivityAt?: string;
  isCurrent?: boolean;
  action?: string;
  preview?: string;
}

export interface HistoryTaskListCounts {
  inbox: number;
  working: number;
  needsAttention: number;
  snoozed: number;
  archived?: number;
}

export interface HistoryTaskListResult {
  view: HistoryTaskView;
  totalMatching: number;
  counts: HistoryTaskListCounts;
  tasks: HistoryTaskItem[];
  hasMore?: boolean;
  nextCursor?: string | null;
  queryMatched?: false;
  recentInView?: HistoryTaskItem[];
}

export interface ListTasksArgs {
  sessionIds?: string[] | null;
  callerSessionId?: string;
  view: HistoryTaskView;
  query?: string;
  teammateId?: string;
  includeCindyPeers?: boolean;
  originSessionId?: string;
  phase?: HistoryTaskPhaseFilter;
  idleAtLeastMinutes?: number;
  activeWithinMinutes?: number;
  cursor?: string;
  limit: number;
}

export const LIST_TASKS_MAX_BYTES = 16_384;
const MAX_CURSOR_LEN = 128;

const encoder = new TextEncoder();
const payloadBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

function decodeOffsetCursor(raw: string): number | null {
  if (!raw || raw.length > MAX_CURSOR_LEN) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const offset = (parsed as Record<string, unknown>).o;
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 100_000) {
      return null;
    }
    return offset;
  } catch {
    return null;
  }
}

function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

export function boundTaskListItems(
  items: Record<string, unknown>[],
  maxBytes = LIST_TASKS_MAX_BYTES,
): { items: Record<string, unknown>[]; truncated: boolean } {
  let rows = items;
  let truncated = false;
  if (payloadBytes(rows) > maxBytes) {
    rows = rows.map(({ preview: _preview, ...rest }) => rest);
  }
  if (payloadBytes(rows) > maxBytes) {
    rows = rows.map(({ action: _action, ...rest }) => rest);
  }
  if (payloadBytes(rows) > maxBytes) {
    rows = rows.map(({ sessionUrl: _url, ...rest }) => rest);
  }
  while (rows.length > 0 && payloadBytes(rows) > maxBytes) {
    rows = rows.slice(0, -1);
    truncated = true;
  }
  return { items: rows, truncated };
}

function boundTaskListPage(page: Record<string, unknown>, offset: number): Record<string, unknown> {
  if (!Array.isArray(page.tasks) || payloadBytes(page) <= LIST_TASKS_MAX_BYTES) return page;
  const { tasks, recentInView, ...metadata } = page;
  const recent: Record<string, unknown>[] | null = Array.isArray(recentInView) ? recentInView : null;
  const reserved = {
    ...metadata,
    tasks: [],
    ...(recent ? { recentInView: [] } : {}),
    truncated: true,
    hasMore: true,
    nextCursor: encodeOffsetCursor(offset + tasks.length),
  };
  let budget = LIST_TASKS_MAX_BYTES - payloadBytes(reserved) + 2;
  const boundedTasks = boundTaskListItems(tasks, budget);
  budget -= payloadBytes(boundedTasks.items) - 2;
  const boundedRecent = recent ? boundTaskListItems(recent, budget) : null;
  return {
    ...metadata,
    tasks: boundedTasks.items,
    ...(boundedRecent ? { recentInView: boundedRecent.items } : {}),
    ...(boundedTasks.truncated ? {
      hasMore: true,
      nextCursor: boundedTasks.items.length ? encodeOffsetCursor(offset + boundedTasks.items.length) : undefined,
    } : {}),
    ...(boundedTasks.truncated || boundedRecent?.truncated ? { truncated: true } : {}),
  };
}

const describe = (history: XdtHelperHistoryDeps): string => [
  historyDeviceDescription(history),
  '查看收件箱「待处理 / 进行中 / 需关注 / 稍后处理 / 已归档」及各任务的实时运行状态（与侧边栏收件箱、伙伴任务栏和语音通话 list_tasks 同源同口径）。',
  '返回 counts（{ inbox, working, needsAttention, snoozed, archived }）和按优先级排好序的任务列表，每条附带 sessionUrl（可直接写成 [任务标题](sessionUrl)）、section、phase、waitingKind（permission/answer）、attention、waiting/errored/unread/following/pinned/archived/snoozedUntil、ownerBotId、idleMinutes、action 与 preview。',
  '',
  '【何时调用】用户问"我有哪些待处理问题 / 收件箱里还有什么 / 哪些任务卡住了或报错了 / 正在跑哪些任务 / 我自己名下有哪些任务 / 全局有哪些任务在跑"时优先用本工具，不必先调 list_sessions 再逐条 get_task_digest。',
  '【归属范围 scope / teammate_id】',
  '  - scope="mine"：当前伙伴名下全部任务（包括主对话派出的任务、飞书/Telegram/Slack 等渠道、群聊、定时自动化、委托/责任列表与跨电脑派出的任务；普通非伙伴任务调用 mine 时列本任务派出的任务）。',
  '  - scope="all"（默认，未传 scope 与 teammate_id 时）：账号/工作区全部可见任务（每条附带 ownerBotId 标明归属，受限伙伴仍自动限定在自身权限范围内）。',
  '  - teammate_id：查看指定伙伴（profile.id，来自 list_teammates 或 get_teammate_state）名下全部任务（含渠道/群聊/例行/派出与委托任务）。',
  '【视图 view】',
  '  - inbox：侧边栏「待处理」清单（等回答/等权限、出错、完成未读、未点完成的任务与需关注的伙伴主对话）',
  '  - needs_attention：需要用户关注的任务（等交互、出错或未读）',
  '  - working：运行中或由启用中的自动化静默跟进中的任务',
  '  - snoozed：已「稍后处理」的任务（按唤醒时间升序）',
  '  - archived：已处理/已归档的任务（按归档时间倒序）',
  '  - all（默认）：全部可见活跃任务，按等处理/出错 > 未读 > 运行中 > 其余排序',
  '【精细过滤与分页】支持按 phase（running / provisioning / waiting-permission / waiting-answer / errored / finished / idle / needs_attention）、idle_at_least_minutes（排查长时间空闲/卡住任务）、active_within_minutes、query（关键词）过滤，并支持 cursor 翻页与 16 KiB 单页上下文预算保护。',
  '需要单条任务的完整对话或详细错误/模型路由时，再结合 get_task_digest 或 get_chat_history。',
].join('\n');

export interface ListTasksToolDeps {
  history: XdtHelperHistoryDeps;
  getSessionContext?: () => LiziMcpSessionContext | undefined;
}

export function registerListTasksTool(
  registry: XdtHelperToolRegistry,
  deps: ListTasksToolDeps,
): void {
  const listTasks = deps.history.listTasks;
  if (!listTasks) return;
  registry.register({
    name: 'list_tasks',
    category: 'history',
    description: describe(deps.history),
    inputShape: {
      ...historyDeviceShape(deps.history),
      scope: z
        .enum(['mine', 'all'])
        .optional()
        .describe('归属范围：mine=当前伙伴名下全部任务（或本任务派出的任务）；all=账号/工作区全部可见任务（不传 scope 与 teammate_id 时默认 all）。'),
      view: z
        .enum(['inbox', 'working', 'needs_attention', 'snoozed', 'archived', 'all'])
        .default('all')
        .describe('收件箱视图：inbox（待处理）、needs_attention（需关注）、working（进行中）、snoozed（稍后处理）、archived（已归档）、all（全部活跃，默认）。'),
      teammate_id: z
        .string()
        .min(1)
        .max(256)
        .optional()
        .describe('可选：按伙伴 ID（profile.id）筛选该伙伴名下全部任务（含渠道/例行/群聊/派出/委托及跨电脑任务），与 scope="all" 互斥。'),
      include_cindy_peers: z
        .boolean()
        .optional()
        .describe('可选：配合 teammate_id 使用，跨电脑查询 Cindy 时同时匹配对方电脑上的 Cindy 档案。'),
      origin_session_id: z
        .string()
        .min(1)
        .max(512)
        .optional()
        .describe('可选：按发起任务 sessionId 过滤派出的任务（非伙伴跨电脑查询 mine 时自动透传）。'),
      phase: z
        .enum([
          'provisioning',
          'running',
          'waiting-permission',
          'waiting-answer',
          'waiting_interaction',
          'errored',
          'finished',
          'idle',
          'needs_attention',
        ])
        .optional()
        .describe('可选：按运行阶段过滤（支持区分 waiting-permission 与 waiting-answer，以及 errored / running / needs_attention）。'),
      idle_at_least_minutes: z
        .number()
        .int()
        .min(1)
        .max(60 * 24 * 365)
        .optional()
        .describe('可选：只列距最后一次活动至少这么多分钟的任务，用于排查卡住或长时间空闲的任务。'),
      active_within_minutes: z
        .number()
        .int()
        .min(1)
        .max(60 * 24 * 30)
        .optional()
        .describe('可选：只列这么多分钟内有活动的任务。'),
      query: z
        .string()
        .max(200)
        .optional()
        .describe('可选：按任务标题、项目名、预览或当前动作做关键词筛选（支持中文拆词匹配）。'),
      cursor: z
        .string()
        .min(1)
        .max(MAX_CURSOR_LEN)
        .optional()
        .describe('可选：上一页返回的 nextCursor，用于继续翻页。'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(30)
        .describe('单次返回条数，1-100，默认 30（受单页 16 KiB 预算约束）。'),
    },
    handler: async (args) => {
      if (args.scope === 'all' && args.teammate_id) {
        return errorPayload('INVALID_ARGS', 'scope="all" 不能与 teammate_id 同时指定。');
      }
      if (args.include_cindy_peers && !args.teammate_id) {
        return errorPayload('INVALID_ARGS', 'include_cindy_peers 必须与 teammate_id 一起使用。');
      }
      const parsedCursorOffset = args.cursor !== undefined ? decodeOffsetCursor(args.cursor) : null;
      if (args.cursor !== undefined && parsedCursorOffset === null) {
        return errorPayload('INVALID_ARGS', 'cursor 格式无效，请使用上一页返回的 nextCursor。');
      }

      const callerContext = deps.getSessionContext?.();
      const callerSessionId = callerContext?.sessionId;
      if (!callerSessionId && callerContext?.hostCaller?.kind === 'plugin' && args.scope === 'mine') {
        return errorPayload(
          'UNSUPPORTED_CAPABILITY',
          'scope="mine" 需要任务或伙伴上下文；插件请传 scope="all" 或指定 teammate_id。',
        );
      }
      if (!callerSessionId && args.scope === 'mine' && !args.teammate_id && !args.origin_session_id) {
        return errorPayload('NO_SESSION_CONTEXT', 'scope="mine" 只能在任务里调用，或显式传 scope="all" / teammate_id。');
      }

      const resolveOwner = deps.history.resolveCallerTaskOwner;
      let owner: HistoryTaskCallerOwner | null = null;
      if (resolveOwner && (args.scope === 'mine' || args.teammate_id) && (callerSessionId || args.teammate_id)) {
        const ownerRes = await resolveOwner({
          callerSessionId,
          teammateId: args.teammate_id,
        });
        if (!ownerRes.ok) return errorPayload(ownerRes.errorCode, ownerRes.message);
        owner = {
          botId: ownerRes.botId,
          isCindy: ownerRes.isCindy,
          ...(ownerRes.targetIsCindy !== undefined ? { targetIsCindy: ownerRes.targetIsCindy } : {}),
        };
      }

      if (args.device !== 'local') {
        const forwarded: Record<string, unknown> & { device: string } = { ...args };
        let implicitOrigin: string | undefined;
        if (args.scope === 'mine' && !args.teammate_id) {
          if (owner?.botId) {
            forwarded.teammate_id = owner.botId;
            if (owner.isCindy) forwarded.include_cindy_peers = true;
            delete forwarded.scope;
          } else if (callerSessionId && !args.origin_session_id) {
            forwarded.origin_session_id = callerSessionId;
            implicitOrigin = callerSessionId;
            delete forwarded.scope;
          }
        } else if (args.teammate_id && owner?.targetIsCindy && forwarded.include_cindy_peers === undefined) {
          forwarded.include_cindy_peers = true;
        }
        return queryHistoryDevices(registry, deps, 'list_tasks', forwarded, {
          prepareRemoteArgs: ({ scope: _scope, ...remoteArgs }) => {
            if (!implicitOrigin) return remoteArgs;
            const deviceId = deps.history.remote?.getLocalDeviceId?.();
            if (!deviceId) throw new Error('Local device identity is unavailable');
            return { ...remoteArgs, origin_session_id: `${deviceId}::${implicitOrigin}` };
          },
          projectGroup: group => boundTaskListPage(group, parsedCursorOffset ?? 0),
        });
      }

      const scope = await resolveHistoryScope(deps.history, deps.getSessionContext, null);
      if (!scope.ok) return errorPayload(scope.errorCode, scope.message);

      if (scope.sessionIds !== null && args.teammate_id && owner && args.teammate_id !== owner.botId) {
        return errorPayload('HISTORY_SCOPE_DENIED', '当前伙伴只能查看自己的任务列表。');
      }

      const resolvedTeammateId = args.teammate_id ?? (args.scope === 'mine' ? owner?.botId ?? undefined : undefined);
      const resolvedIncludeCindy = args.include_cindy_peers === true
        || (Boolean(resolvedTeammateId) && !args.teammate_id && owner?.isCindy === true)
        || (Boolean(args.teammate_id) && owner?.targetIsCindy === true);
      const resolvedOriginSessionId =
        args.origin_session_id ??
        (args.scope === 'mine' && !resolvedTeammateId ? callerSessionId : undefined);

      const listArgs: ListTasksArgs = {
        sessionIds: scope.sessionIds,
        callerSessionId,
        view: args.view,
        ...(args.query !== undefined ? { query: args.query } : {}),
        ...(resolvedTeammateId ? { teammateId: resolvedTeammateId } : {}),
        ...(resolvedIncludeCindy ? { includeCindyPeers: true } : {}),
        ...(resolvedOriginSessionId ? { originSessionId: resolvedOriginSessionId } : {}),
        ...(args.phase !== undefined ? { phase: args.phase } : {}),
        ...(args.idle_at_least_minutes !== undefined ? { idleAtLeastMinutes: args.idle_at_least_minutes } : {}),
        ...(args.active_within_minutes !== undefined ? { activeWithinMinutes: args.active_within_minutes } : {}),
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        limit: args.limit,
      };

      const result = await listTasks(listArgs);
      if (!result.ok) {
        if (result.errorCode === 'HOST_NOT_READY') {
          return errorPayload(
            'HOST_NOT_READY',
            `${BRAND_NAME} 本地数据库尚未就绪（典型：应用仍在启动或用户未登录），请稍等几秒后重试。`,
          );
        }
        return errorPayload(result.errorCode, result.message);
      }
      const withUrl = (item: HistoryTaskItem): Record<string, unknown> => ({
        ...item,
        ...(deps.history.sessionUrl ? { sessionUrl: deps.history.sessionUrl(item.id) } : {}),
      });
      const { hasMore, nextCursor } = result.result;
      return okPayload(boundTaskListPage({
        ok: true,
        view: result.result.view,
        ...(args.scope ? { scope: args.scope } : {}),
        ...(resolvedTeammateId && args.scope === 'mine' ? { teammate_id: resolvedTeammateId } : {}),
        totalMatching: result.result.totalMatching,
        counts: result.result.counts,
        tasks: result.result.tasks.map(withUrl),
        ...(hasMore ? { hasMore: true, ...(nextCursor ? { nextCursor } : {}) } : {}),
        ...(result.result.queryMatched === false ? { queryMatched: false } : {}),
        ...(result.result.recentInView
          ? { recentInView: result.result.recentInView.map(withUrl) }
          : {}),
        ...(scope.sessionIds !== null && args.scope === 'all' ? { ownershipScoped: true } : {}),
      }, parsedCursorOffset ?? 0));
    },
  });
}
