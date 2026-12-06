/**
 * xdt-helper/send_to_worker.ts —— 把一条消息投递到指定 worker session。
 *
 * 重命名自 send_to_session, 语义从"通用 session 间 handoff"收窄为"Lead → Worker 派活"。
 */

import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { orcaQueuePreview } from '@cindy/maker-shared/orca-queue';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult } from '../lizi_xdtHelperMcpServer.js';
import { errorPayload, okPayload } from './_payload.js';
import { imagesListSchema } from './create_worker.js';
import type { GetWorkerQueueStatusDeps } from './get_worker_queue_status.js';

/** 协同消息投递方式:queue = 普通直发/排队(缺省),steer = 尝试插进对方当前 turn。 */
export type OrcaMessageDelivery = 'queue' | 'steer';

/** 请求 steer 但未插成、消息进入队列时的原因。 */
export type SteerFallbackReason = 'STEER_UNSUPPORTED' | 'INPUT_BOUNDARY_BUSY' | 'STEER_UNCERTAIN';

export interface SendToWorkerDeps {
  getSessionContext?: () => {
    sessionId?: string;
  };
  /**
   * 可选:消息排队时读一次目标队列,把 Lead 此前发出、worker 还没读到的其他消息写进回执。
   * 缺省时回执与旧版逐字相同。
   */
  listWorkerQueuedMessages?: GetWorkerQueueStatusDeps['listWorkerQueuedMessages'];
  sendToWorker: (params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
    /** 仅调用方显式选择时传入;缺省等价 'queue'(普通直发/排队)。 */
    delivery?: OrcaMessageDelivery;
    /** 可选, 随消息发给 worker 的本机图片绝对路径; 仅本机 worker 支持, SSH 远端 worker 会被拒绝。 */
    images?: string[];
  }) => Promise<
    ControlResult<
      {
        agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
        wakeKind: 'resumed' | 'already-active' | 'queued' | 'steered';
        targetTitle: string | null;
        targetLastUserSendAt: string | null;
        queuedMessageId?: string;
        /** 请求了 steer 但消息进了队列时的原因;空闲直发不带。 */
        steerFallbackReason?: SteerFallbackReason;
        /** 目标队列里有用户停点:本条只是入队,不会被自动执行。 */
        queueHeld?: boolean;
        supersededFailureNotices?: SupersededFailureNotice[];
      },
      'NOT_FOUND' | 'ARCHIVED' | 'DELETED' | 'BUSY' | 'AGENT_NOT_READY' | 'INVALID_ARGS' | 'DELIVERY_UNKNOWN'
    >
  >;
  interruptWorker: (params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
  }) => Promise<
    ControlResult<
      {
        agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
        queuedMessageId: string;
        stopOutcome:
          | 'requested'
          | 'waiting-for-safe-point'
          | 'no-active-turn'
          | 'unconfirmed'
          | 'unsupported';
        queuePaused: boolean;
        supersededFailureNotices?: SupersededFailureNotice[];
      },
      'NOT_FOUND' | 'ARCHIVED' | 'DELETED' | 'BUSY' | 'AGENT_NOT_READY' | 'INVALID_ARGS' | 'DELIVERY_UNKNOWN'
    >
  >;
}

/** 这次派发取代的、Lead 还没读到的该 worker 异常终止回报。 */
export interface SupersededFailureNotice {
  queuedMessageId: string;
  text: string;
}

/**
 * 回执里说明被撤下的异常终止回报：该 worker 上一轮出错的通知原本排在 Lead 队列里，Lead 既然已经
 * 重新派活，就不必之后再被它单独唤醒一轮；正文写在这里，信息不丢。
 */
function describeSupersededFailureNotices(
  notices: readonly SupersededFailureNotice[] | undefined,
): Record<string, unknown> {
  if (!notices?.length) return {};
  return {
    superseded_failure_notices: notices.map((notice) => ({
      queued_message_id: notice.queuedMessageId,
      text: notice.text,
    })),
    superseded_failure_note:
      'This worker\'s previous turn ended in error. Its failure notice was still unread in your queue and has been ' +
      'withdrawn because this dispatch supersedes it; the notice text is in superseded_failure_notices.',
  };
}

const DELIVERY_UNKNOWN_HINT = '跨设备投递返回 DELIVERY_UNKNOWN 时，消息可能已经送达。系统会按原消息核对，请勿重派。';

const DESCRIPTION =
  '向指定 worker 投递消息(派活/追问)。' +
  '消息正文要自包含:worker 不一定能读到你工作目录里的文件(独立 worktree 里没有你未提交的文件,另一台电脑上的 worker 读不到这台电脑的任何文件),任务要点写进正文,文件只作补充并给绝对路径。' +
  '出错(status=error)的 worker 原样保留,向它派发即原地继续;它排在你队列里的异常终止回报会随之撤下并写进回执(superseded_failure_notices)。' +
  'worker 正忙时消息自动排队(wake_kind=queued)并回传 queued_message_id;' +
  '通常回传 other_queued_messages:你此前发给它、它还没读到的其他消息(编号与开头一行)。缺失表示宿主读不到该队列,不代表没有待处理的旧消息,必要时先用 get_worker_queue_status 确认。非空时先判断该合并、改写还是撤回,不要再发一条让它忽略前面消息的说明;' +
  '在它被消费前可用 get_worker_queue_status / update_queued_message / cancel_queued_message 查看、修改或撤回。' +
  '纠错或 worker 正在等的信息可用 delivery=steer 插进其当前 turn(返回 steered=true);新任务保持默认。' +
  '要给 worker 发图片时用 images 传地址(仅本机 worker), 并在 message 里说明每张图是什么;' +
  '用户在对话里贴的图, 把上下文 <cindy-host-image-references> 里的 uri 原样传入即可。' +
  '没插成时照常直发或排队,排队时附 steer_fallback_reason。' +
  '需要替换 worker 当前任务时改用 interrupt_worker。' +
  '回执带 queue_held=true 表示目标队列被用户挂了停点(held):本条只是入队,不会自动执行,' +
  '要先让用户在任务里恢复停点或改用 interrupt_worker。' +
  '失败码: LEAD_NOT_SUPPORTED / NOT_FOUND / ARCHIVED / DELETED / BUSY / AGENT_NOT_READY / DELIVERY_UNKNOWN。' +
  DELIVERY_UNKNOWN_HINT;

/**
 * 排队回执的队列部分:这条消息的位置,以及 Lead 自己此前发出、worker 还没读到的其他消息。
 * 读队列失败不影响已经成立的投递,只是回执里没有这部分信息。
 */
async function describeQueuedMessage(
  deps: SendToWorkerDeps,
  callerLeadSessionId: string,
  workerRef: string,
  queuedMessageId: string,
): Promise<Record<string, unknown>> {
  if (!deps.listWorkerQueuedMessages) return {};
  try {
    const status = await deps.listWorkerQueuedMessages({ callerLeadSessionId, workerRef });
    if (!status.ok) return {};
    const own = status.messages.find((entry) => entry.queuedMessageId === queuedMessageId);
    // 另一台电脑上运行的 Worker,队列在那台电脑上,本机读到的是空快照:读不到刚排进去的这条
    // 就不对队列下任何结论,回执保持原样。
    if (!own) return {};
    return {
      queue_position: own.position,
      queued_count: status.messages.length,
      other_queued_messages: status.messages
        .filter((entry) => entry.source === 'lead' && entry.queuedMessageId !== queuedMessageId)
        .map((entry) => ({
          queued_message_id: entry.queuedMessageId,
          position: entry.position,
          starts: orcaQueuePreview(entry.content),
          consuming: entry.consuming,
        })),
    };
  } catch {
    return {};
  }
}

export function registerSendToWorkerTool(
  registry: XdtHelperToolRegistry,
  deps: SendToWorkerDeps,
): void {
  registry.register({
    name: 'send_to_worker',
    category: 'control',
    description: DESCRIPTION,
    inputShape: {
      target_session_id: z
        .string()
        .min(1)
        .describe('目标 worker session 的 business id (lead session 是 UUID, worker session 是 cuid, 都按字符串处理)'),
      message: z
        .string()
        .min(1)
        .describe('要投递给 worker 的消息正文'),
      delivery: z
        .enum(['queue', 'steer'])
        .optional()
        .describe('投递方式:queue(默认)= 直发或排队;steer = 尝试插进 worker 当前 turn'),
      images: imagesListSchema
        .optional()
        .describe('可选, 随消息发给 worker 的图片(png/jpeg/gif/webp, 最多 8 张); 必须是扁平字符串数组, 每张图一个字符串, 如 ["cindy-media://...png"]; 仅本机 worker 支持, SSH 远端 worker 会被拒绝。地址两类: (a) 用户在对话里贴的图 — 把上下文 <cindy-host-image-references> 里的 uri 原样传入; (b) Lead 自己落盘的本机绝对路径'),
    },
    handler: async ({ target_session_id, message, delivery, images }) => {
      const ctx = deps.getSessionContext?.();
      if (!ctx?.sessionId) {
        return errorPayload('LEAD_NOT_SUPPORTED', '当前 session 类型不支持作为 Lead, 已拒绝 worker 控制操作。');
      }
      const result = await deps.sendToWorker({
        callerLeadSessionId: ctx.sessionId,
        targetSessionId: target_session_id,
        message,
        ...(delivery ? { delivery } : {}),
        ...(images ? { images } : {}),
      });

      if (!result.ok) {
        if (result.errorCode === 'HOST_NOT_READY') {
          return errorPayload('HOST_NOT_READY', `${BRAND_NAME} 主进程会话服务尚未就绪。`);
        }
        return errorPayload(result.errorCode, result.message);
      }

      return okPayload({
        target_session_id,
        agent_kind: result.agentKind,
        // 插话是投递给已在线的 session:wake_kind 沿用 already-active(Lead 提示词据此判定已派发),
        // 另用 steered 标记它进了当前 turn。
        wake_kind: result.wakeKind === 'steered' ? 'already-active' : result.wakeKind,
        ...(result.wakeKind === 'steered' ? { steered: true } : {}),
        target_title: result.targetTitle,
        target_last_user_send_at: result.targetLastUserSendAt,
        ...(result.queuedMessageId ? { queued_message_id: result.queuedMessageId } : {}),
        ...(result.steerFallbackReason ? { steer_fallback_reason: result.steerFallbackReason } : {}),
        ...(result.queueHeld ? { queue_held: true } : {}),
        ...(result.wakeKind === 'queued' && result.queuedMessageId
          ? await describeQueuedMessage(deps, ctx.sessionId, target_session_id, result.queuedMessageId)
          : {}),
        ...describeSupersededFailureNotices(result.supersededFailureNotices),
      });
    },
  });

  registry.register({
    name: 'interrupt_worker',
    category: 'control',
    description:
      '原子地把新指令预留为 worker 下一条输入,再请求优雅停止当前 turn。' +
      'This ends the unfinished turn. Do not use it for additional context, progress requests, or independent follow-up work; use send_to_worker instead. ' +
      '只在新指令必须替换当前任务时使用;普通追加任务请用 send_to_worker。' +
      '即使 stop_outcome=unsupported/unconfirmed,消息仍保留在优先队首,不会硬 abort。' + DELIVERY_UNKNOWN_HINT,
    inputShape: {
      target_session_id: z
        .string()
        .min(1)
        .describe('目标 worker session 的 business id'),
      message: z.string().min(1).describe('必须成为下一条输入的新指令正文'),
    },
    handler: async ({ target_session_id, message }) => {
      const ctx = deps.getSessionContext?.();
      if (!ctx?.sessionId) {
        return errorPayload('LEAD_NOT_SUPPORTED', '当前 session 类型不支持作为 Lead, 已拒绝 worker 控制操作。');
      }
      const result = await deps.interruptWorker({
        callerLeadSessionId: ctx.sessionId,
        targetSessionId: target_session_id,
        message,
      });
      if (!result.ok) return errorPayload(result.errorCode, result.message);
      return okPayload({
        target_session_id,
        agent_kind: result.agentKind,
        queued_message_id: result.queuedMessageId,
        stop_outcome: result.stopOutcome,
        queue_paused: result.queuePaused,
        ...describeSupersededFailureNotices(result.supersededFailureNotices),
      });
    },
  });
}
