/**
 * xdt-helper/get_task_digest.ts —— history 类:一件任务的短摘要(≤2KB)。
 *
 * 给被程序叫醒的伙伴用:先读这一份再决定继续、代答、换模型还是提醒用户,不必拉整段聊天记录。
 * 本机任务直接给 id;另一台电脑上的任务写 deviceId::sessionId(只读,对方须在线)。
 * 宿主负责取数;本文件只负责输出合同:每段文字 ≤300 字,整份 JSON ≤2KB(UTF-8 字节),
 * 正文超出时先收紧长文字、最后置空;可选链接仅在剩余预算内保留,不挤占正文。
 * 不截断成非法 JSON;必填元数据仍装不下时返回短错误。
 */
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
  /** 供应来源所在位置："local"（任务所在本机）| "<deviceId>" | "share:<id>"。 */
  provider_device_id?: string;
  /** 供应来源类别：local=任务本机，device=同账号另一台电脑，share=分享供应商。 */
  source_kind?: 'local' | 'device' | 'share';
  /** 供应电脑名称（脱敏：分享来源为 null，共享任务省略）。 */
  provider_device_name?: string | null;
  /** 若由自定义路由 / 模型组持续托管，给出路由 id 与名称（共享任务省略）。 */
  model_group?: { id: string; name: string };
}

/** Observed routes may include plugin engines outside the runtime selection contract. */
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
  /** 另一台电脑的名字;本机为 null。 */
  device: string | null;
  pinned?: boolean;
  title: string;
  phase: TaskDigestPhase;
  /** 处于当前状态(或本轮运行)多少分钟;未知为 null。 */
  elapsed_minutes: number | null;
  /** 距离任务最后一次有动静(输出、工具结果)多少分钟;未知为 null。 */
  idle_minutes: number | null;
  /** 当前有工具调用正在执行(长时间构建 / 测试);宿主不知道时不出现这个字段。 */
  tool_in_flight?: boolean;
  last_user_ask: string | null;
  last_assistant_line: string | null;
  pending_question: string | null;
  error: string | null;
  current_route: TaskDigestCurrentRoute | null;
  /** 最近一次已提交的路由切换归因（时间/发起方/原因码/from→to）；未切换过或共享任务省略。 */
  last_route_change?: TaskDigestRouteChange;
  /** set_session_runtime 的 expected_generation；读不到时为 null。 */
  runtime_generation: number | null;
  /** 调用方伙伴候选链里的下一条可用路线;没有则 null。 */
  suggested_route: TaskDigestRoute | null;
  pr_status: string | null;
  queued_count: number | null;
  /** 任务输入队列的暂停状态，未知时省略。 */
  queue_paused?: boolean;
  follower_bot_id: string | null;
  creator_bot_id: string | null;
  /**
   * 共享给访客的任务:里面有账号外的人发的话。为 true 时不给 last_user_ask / last_assistant_line,
   * 伙伴不得据它自主行动,只告诉用户。
   */
  shared_task?: boolean;
}

export const TASK_DIGEST_MAX_BYTES = 2048;
export const TASK_DIGEST_TEXT_MAX = 300;
const TITLE_MAX = 120;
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

/** 尽力收缩文字与可选字段;handler 负责拒绝仍超过 2KB 的必填元数据。 */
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
  // 先分配摘要内容的预算,避免可选链接导致正文或建议路线被清空。
  delete digest.sessionUrl;
  for (let max = TASK_DIGEST_TEXT_MAX; payloadBytes(digest) > TASK_DIGEST_MAX_BYTES && max >= 20; max = Math.floor(max / 2)) {
    for (const key of SHRINKABLE) digest[key] = clip(digest[key], max, key === 'last_assistant_line');
    digest.title = clip(digest.title, Math.min(TITLE_MAX, max)) ?? '';
  }
  // 极端情况(超长 id / 模型名):继续去掉可选文字与可选路由归因/设备名,不破坏任务身份。
  for (const key of SHRINKABLE) {
    if (payloadBytes(digest) <= TASK_DIGEST_MAX_BYTES) break;
    digest[key] = null;
  }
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
  if (raw.sessionUrl !== undefined) {
    digest.sessionUrl = raw.sessionUrl;
    if (payloadBytes(digest) > TASK_DIGEST_MAX_BYTES) delete digest.sessionUrl;
  }
  return digest;
}

const DESCRIPTION = [
  'pinned 表示侧栏置顶状态。',
  '已知任务 id、需要给用户任务链接时也用本工具；sessionUrl 可直接写成 [任务标题](sessionUrl)。',
  '读一件任务的短摘要(≤2KB):状态 phase、已持续分钟数、最近用户消息(排除隐藏协调/续跑输入)、最新助手回复首尾片段、待回答的问题、错误、当前模型路线(含 provider_device_id 供应电脑、source_kind 与脱敏设备名)、最近一次路由切换归因 last_route_change(何时/谁/为何从旧路线切到新路线)、',
  '建议换到的下一条路线(只在出错或撞用量上限、换模型确实有用且装得下当前上下文时,给你候选链里还没试过的那条;否则 null,此时提醒用户)、PR 状态、排队消息数、谁开的 / 谁在跟。',
  'idle_minutes 距最后一次动静的分钟数;tool_in_flight 为 true 表示有工具调用(如长时间构建、测试)正在执行,宿主不知道时不出现。',
  '被程序叫醒跟进任务时先读这一份再决定;要看原文再用 get_chat_history。',
  '作用范围:本机任务直接传 id;另一台电脑上的任务传 deviceId::sessionId(只读,对方须在线)。',
  'phase:provisioning 正在后台准备 worktree（首条消息已入队等待） / running 运行中 / waiting-permission 等权限 / waiting-answer 等回答 / errored 出错 / usage-limit 撞用量上限 / finished 本轮已结束 / idle 空闲。',
  'finished 只描述所查任务的本轮，不代表它新建的其它任务或用户目标已完成。下一条消息的派发仍由该任务的实时运行状态和输入队列决定。',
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
