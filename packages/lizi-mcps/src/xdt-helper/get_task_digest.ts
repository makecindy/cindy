import { visibleSessionQueueBlock, type SessionQueueBlock } from '@cindy/maker-shared/queue';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';
import type { XdtHelperHistoryDeps } from './_history_types.js';
import { resolveHistoryScope } from './_history_scope.js';
import { errorPayload, okPayload } from './_payload.js';

export type TaskDigestPhase =
  | 'provisioning'
  | 'running'
  | 'waiting-permission'
  | 'waiting-answer'
  | 'errored'
  | 'usage-limit'
  | 'finished'
  | 'idle';

export interface TaskDigestRoute {
  harness: 'claude-code' | 'codex' | 'pi';
  provider_id: string | null;
  model: string;
  effort: string | null;
  fast: boolean | 'ultrafast';
  provider_device_id?: string;
  source_kind?: 'local' | 'device' | 'share';
  provider_device_name?: string | null;
  model_group?: { id: string; name: string };
}

export type TaskDigestCurrentRoute = TaskDigestRoute | (Omit<TaskDigestRoute, 'harness'> & { harness: 'acp' });

export interface TaskDigestRouteEndpoint {
  harness: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string | null;
  provider_id: string | null;
  provider_device_id: string;
}

export interface TaskDigestRouteChange {
  at: string;
  by: 'user' | 'agent' | 'fallback' | 'model-group' | 'provider-group' | 'config-sync' | 'scheduler' | 'unknown';
  reason: string | null;
  from: TaskDigestRouteEndpoint;
  to: TaskDigestRouteEndpoint;
}

export interface TaskDigestWire {
  session_id: string;
  sessionUrl?: string;
  device: string | null;
  pinned?: boolean;
  title: string;
  phase: TaskDigestPhase;
  elapsed_minutes: number | null;
  idle_minutes: number | null;
  tool_in_flight?: boolean;
  current_action_summary?: string | null;
  last_user_ask: string | null;
  last_assistant_line: string | null;
  pending_question: string | null;
  error: string | null;
  current_route: TaskDigestCurrentRoute | null;
  last_route_change?: TaskDigestRouteChange;
  runtime_generation: number | null;
  suggested_route: TaskDigestRoute | null;
  pr_status: string | null;
  queued_count: number | null;
  queue_paused?: boolean;
  queue_block?: SessionQueueBlock;
  follower_bot_id: string | null;
  creator_bot_id: string | null;
  shared_task?: boolean;
}

export const TASK_DIGEST_MAX_BYTES = 2048;
export const TASK_DIGEST_TEXT_MAX = 300;
const TITLE_MAX = 120;
const ACTION_SUMMARY_MAX = 120;
const SHRINKABLE = ['last_assistant_line', 'last_user_ask', 'pending_question', 'error', 'pr_status'] as const;

function clip(value: string | null | undefined, max: number, keepEnd = false): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  if (!keepEnd) return `${chars.slice(0, max - 1).join('')}…`;
  const head = Math.floor((max - 1) / 2);
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - (max - 1 - head)).join('')}`;
}

const encoder = new TextEncoder();
const payloadBytes = (digest: TaskDigestWire) =>
  encoder.encode(JSON.stringify({ ok: true, ...digest })).length;

export function boundTaskDigest(raw: TaskDigestWire): TaskDigestWire {
  const digest: TaskDigestWire = {
    ...raw,
    current_route: raw.current_route ? { ...raw.current_route } : null,
    title: clip(raw.title, TITLE_MAX) ?? '',
    last_user_ask: clip(raw.last_user_ask, TASK_DIGEST_TEXT_MAX),
    last_assistant_line: clip(raw.last_assistant_line, TASK_DIGEST_TEXT_MAX, true),
    pending_question: clip(raw.pending_question, TASK_DIGEST_TEXT_MAX),
    error: clip(raw.error, TASK_DIGEST_TEXT_MAX),
    pr_status: clip(raw.pr_status, TASK_DIGEST_TEXT_MAX),
  };
  const actionSummary = clip(raw.current_action_summary, ACTION_SUMMARY_MAX);
  if (actionSummary) digest.current_action_summary = actionSummary;
  else delete digest.current_action_summary;
  const queueBlock = !raw.shared_task && visibleSessionQueueBlock(raw.queue_block);
  if (queueBlock) digest.queue_block = queueBlock;
  else delete digest.queue_block;
  delete digest.sessionUrl;
  for (let max = TASK_DIGEST_TEXT_MAX; payloadBytes(digest) > TASK_DIGEST_MAX_BYTES && max >= 20; max = Math.floor(max / 2)) {
    for (const key of SHRINKABLE) digest[key] = clip(digest[key], max, key === 'last_assistant_line');
    if (digest.current_action_summary) {
      const nextAction = clip(digest.current_action_summary, Math.min(ACTION_SUMMARY_MAX, max));
      if (nextAction) digest.current_action_summary = nextAction;
      else delete digest.current_action_summary;
    }
    digest.title = clip(digest.title, Math.min(TITLE_MAX, max)) ?? '';
  }
  for (const key of SHRINKABLE) {
    if (payloadBytes(digest) <= TASK_DIGEST_MAX_BYTES) break;
    digest[key] = null;
  }
  if (payloadBytes(digest) > TASK_DIGEST_MAX_BYTES) delete digest.current_action_summary;
  if (payloadBytes(digest) > TASK_DIGEST_MAX_BYTES) {
    delete digest.last_route_change;
    if (digest.current_route) {
      delete digest.current_route.provider_device_name;
      delete digest.current_route.model_group;
    }
  }
  if (payloadBytes(digest) > TASK_DIGEST_MAX_BYTES) {
    digest.suggested_route = null;
    digest.title = clip(digest.title, 20) ?? '';
  }
  if (payloadBytes(digest) > TASK_DIGEST_MAX_BYTES) delete digest.queue_paused;
  if (payloadBytes(digest) > TASK_DIGEST_MAX_BYTES) delete digest.queue_block;
  if (raw.sessionUrl !== undefined) {
    digest.sessionUrl = raw.sessionUrl;
    if (payloadBytes(digest) > TASK_DIGEST_MAX_BYTES) delete digest.sessionUrl;
  }
  return digest;
}

const DESCRIPTION = [
  'pinned 表示侧栏置顶状态。',
  '已知任务 id、需要给用户任务链接时也用本工具；sessionUrl 可直接写成 [任务标题](sessionUrl)。',
  '读一件任务的短摘要(≤2KB):状态 phase、已持续分钟数、最近用户消息(排除隐藏协调/续跑输入)、最新助手回复首尾片段、待回答的问题、错误、当前动作摘要 current_action_summary（可用时）、当前模型路线(含 provider_device_id 供应电脑、source_kind 与脱敏设备名)、最近一次路由切换归因 last_route_change(何时/谁/为何从旧路线切到新路线)、',
  '建议换到的下一条路线(只在出错或撞用量上限、换模型确实有用且装得下当前上下文时,给你候选链里还没试过的那条;否则 null,此时提醒用户)、PR 状态、排队消息数、谁开的 / 谁在跟。',
  'idle_minutes 距最后一次动静的分钟数;tool_in_flight 为 true 表示有工具调用(如长时间构建、测试)正在执行,宿主不知道时不出现。',
  '给已有任务发消息前拿不准它在做什么或有没有排队时，先读这一份（queued_count > 0 时再调 list_session_queue 看排队内容）再决定 send_to_session 用 queue 还是 steer；被程序叫醒跟进任务时也先读这一份再决定，要看原文再用 get_chat_history。',
  '作用范围:本机任务直接传 id;另一台电脑上的任务传 deviceId::sessionId(只读,对方须在线)。',
  'phase:provisioning 正在后台准备 worktree（首条消息已入队等待） / running 运行中 / waiting-permission 等权限 / waiting-answer 等回答 / errored 出错 / usage-limit 撞用量上限 / finished 本轮已结束 / idle 空闲。',
  'finished 只描述所查任务的本轮，不代表它新建的其它任务或用户目标已完成。下一条消息的派发仍由该任务的实时运行状态和输入队列决定。',
  'queue_block 表示当前队首投递受阻。先用 list_session_queue 和历史核对原消息 ID，仅在目标可用且确认未受理时显式重试。',
  'queue_paused 为 true 且 queued_count 大于 0 时，提醒用户在任务页继续发送。未提供 queue_paused 时，队列是否暂停未知。',
  'suggested_route 只供判断，不是换模型授权。获得目标和变更的明确授权后才用 set_session_runtime(expected_generation 填 runtime_generation；支持本机及跨电脑 deviceId::sessionId，可用 provider_device_id 切换供应电脑)。',
].join('\n');

export interface GetTaskDigestToolDeps {
  history: XdtHelperHistoryDeps;
  getSessionContext?: () => LiziMcpSessionContext | undefined;
}

export function registerGetTaskDigestTool(
  registry: XdtHelperToolRegistry,
  deps: GetTaskDigestToolDeps,
): void {
  const read = deps.history.taskDigest;
  if (!read) return;
  registry.register({
    name: 'get_task_digest',
    category: 'history',
    description: DESCRIPTION,
    inputShape: {
      session_id: z
        .string()
        .min(1)
        .max(512)
        .describe('任务 id;另一台电脑上的任务写 deviceId::sessionId'),
    },
    handler: async ({ session_id }) => {
      const scope = await resolveHistoryScope(deps.history, deps.getSessionContext, [session_id]);
      if (!scope.ok) return errorPayload(scope.errorCode, scope.message);
      if (scope.deniedSessionIds.length > 0) {
        return errorPayload('HISTORY_SCOPE_DENIED', '这件任务不在你可读取的范围内。', {
          denied_session_ids: scope.deniedSessionIds,
        });
      }
      const result = await read({
        sessionId: session_id,
        callerSessionId: deps.getSessionContext?.()?.sessionId,
      });
      if (!result.ok) return errorPayload(result.errorCode, result.message);
      const digest = boundTaskDigest({
        ...result.digest,
        ...(deps.history.sessionUrl ? { sessionUrl: deps.history.sessionUrl(result.digest.session_id) } : {}),
      });
      if (payloadBytes(digest) > TASK_DIGEST_MAX_BYTES) {
        return errorPayload('DIGEST_TOO_LARGE', '任务摘要的必填元数据超过 2KB，无法安全返回。');
      }
      return okPayload({ ...digest });
    },
  });
}
