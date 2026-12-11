import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';
import type { XdtHelperHistoryDeps } from './_history_types.js';
import {
  historyDeviceShape,
  HISTORY_DEVICE_DESCRIPTION,
  queryHistoryDevices,
} from './_history_devices.js';
import { resolveHistoryScope } from './_history_scope.js';
import { errorPayload, okPayload } from './_payload.js';

export type HistoryTaskView = 'inbox' | 'working' | 'needs_attention' | 'snoozed' | 'all';

export interface HistoryTaskItem {
  id: string;
  title: string;
  kind: 'companion' | 'task';
  project?: string;
  section: 'inbox' | 'working' | 'snoozed' | 'archived' | null;
  phase: string;
  attention: boolean;
  waiting?: boolean;
  errored?: boolean;
  unread?: boolean;
  following?: boolean;
  pinned?: boolean;
  snoozedUntil?: string;
  companion?: { id: string; role: string; name?: string };
  queuedCount?: number;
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
}

export interface HistoryTaskListResult {
  view: HistoryTaskView;
  totalMatching: number;
  counts: HistoryTaskListCounts;
  tasks: HistoryTaskItem[];
  queryMatched?: false;
  recentInView?: HistoryTaskItem[];
}

export interface ListTasksArgs {
  sessionIds?: string[] | null;
  callerSessionId?: string;
  view: HistoryTaskView;
  query?: string;
  teammateId?: string;
  limit: number;
}

const DESCRIPTION = [
  HISTORY_DEVICE_DESCRIPTION,
  '查看收件箱「待处理 / 进行中 / 需关注 / 稍后处理」及各任务的实时运行状态（与侧边栏收件箱和语音通话 list_tasks 同源同口径）。',
  '返回 counts（{ inbox, working, needsAttention, snoozed }）和按优先级排好序的任务列表，每条附带 sessionUrl（可直接写成 [任务标题](sessionUrl)）、section、phase、attention、waiting/errored/unread/following/pinned/snoozedUntil、action 与 preview。',
  '',
  '【何时调用】用户问"我有哪些待处理问题 / 收件箱里还有什么 / 哪些任务卡住了或报错了 / 正在跑哪些任务 / 某某伙伴有哪些待处理"时优先用本工具，不必先调 list_sessions 再逐条 get_task_digest。',
  '【视图 view】',
  '  - inbox：侧边栏「待处理」清单（等回答/等权限、出错、完成未读、未点完成的任务与需关注的伙伴主对话）',
  '  - needs_attention：需要用户关注的任务（等交互、出错或未读）',
  '  - working：运行中或由启用中的自动化静默跟进中的任务',
  '  - snoozed：已「稍后处理」的任务',
  '  - all（默认）：全部可见活跃任务，按等处理/出错 > 运行中 > 待处理 > 其余排序',
  '【伙伴过滤 teammate_id】不传时按用户收件箱口径展示（隐藏伙伴自身空闲例行/渠道任务）；传入伙伴 ID（来自 list_teammates 或 get_teammate_state 的 profile.id）时，只看该伙伴关联任务，并展示该伙伴自身的待处理/进行中项。',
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
    description: DESCRIPTION,
    inputShape: {
      ...historyDeviceShape,
      view: z
        .enum(['inbox', 'working', 'needs_attention', 'snoozed', 'all'])
        .default('all')
        .describe('收件箱视图：inbox（待处理）、needs_attention（需关注）、working（进行中）、snoozed（稍后处理）、all（全部活跃，默认）。'),
      teammate_id: z
        .string()
        .min(1)
        .max(256)
        .optional()
        .describe('可选：按已保存的伙伴归属筛选（使用 list_teammates 或 get_teammate_state 的 profile.id），查看该伙伴自身的待处理与进行中任务。'),
      query: z
        .string()
        .max(200)
        .optional()
        .describe('可选：按任务标题、项目名、预览或当前动作做关键词筛选（支持中文拆词匹配）。'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(30)
        .describe('单次返回条数，1-100，默认 30。'),
    },
    handler: async (args) => {
      if (args.device !== 'local') {
        return queryHistoryDevices(registry, deps, 'list_tasks', args);
      }
      const scope = await resolveHistoryScope(deps.history, deps.getSessionContext, null);
      if (!scope.ok) return errorPayload(scope.errorCode, scope.message);
      const callerSessionId = deps.getSessionContext?.()?.sessionId;
      const result = await listTasks({
        sessionIds: scope.sessionIds,
        callerSessionId,
        view: args.view,
        ...(args.query !== undefined ? { query: args.query } : {}),
        ...(args.teammate_id ? { teammateId: args.teammate_id } : {}),
        limit: args.limit,
      });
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
      return okPayload({
        view: result.result.view,
        totalMatching: result.result.totalMatching,
        counts: result.result.counts,
        tasks: result.result.tasks.map(withUrl),
        ...(result.result.queryMatched === false ? { queryMatched: false } : {}),
        ...(result.result.recentInView
          ? { recentInView: result.result.recentInView.map(withUrl) }
          : {}),
      });
    },
  });
}
