import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult } from '../types.js';
import type { QueuedMessageControlErrorCode } from './update_queued_message.js';
import { errorPayload, okPayload } from './_payload.js';

export interface HoldQueuedMessageDeps {
  getSessionContext?: () => {
    sessionId?: string;
  };
  holdWorkerQueuedMessage: (params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }) => Promise<
    ControlResult<
      {
        workerId: string | null;
        queuedMessageId: string;
      },
      QueuedMessageControlErrorCode
    >
  >;
  releaseOwnQueueHold: (params: {
    callerLeadSessionId: string;
    queuedMessageId?: string;
  }) => Promise<ControlResult<{ released: true }, QueuedMessageControlErrorCode>>;
}

const HOLD_FAILURE_CODES =
  '失败码: LEAD_NOT_SUPPORTED / WORKER_NOT_FOUND / QUEUED_MESSAGE_NOT_FOUND / NOT_LEAD_MESSAGE / ' +
  'NOT_ORCA_MESSAGE / MESSAGE_CONSUMING(已开始投递,挂不上)。';

export function registerHoldQueuedMessageTool(
  registry: XdtHelperToolRegistry,
  deps: HoldQueuedMessageDeps,
): void {
  registry.register({
    name: 'hold_queued_message',
    category: 'control',
    description:
      '暂停一条排队中的协同消息:只有这条先不自动发送,队列里其他消息照常按顺序发送,等用户决定。' +
      '只能暂停自己发的条目;省略 worker_id 时暂停你自己队列里的协同消息。' +
      '可以同时暂停多条,互不影响;用户按停止不会解除暂停。' +
      HOLD_FAILURE_CODES,
    inputShape: {
      worker_id: z
        .string()
        .min(1)
        .optional()
        .describe('目标 worker 的 worker_id 或 session_id 任一;省略时操作你自己的输入队列'),
      queued_message_id: z
        .string()
        .min(1)
        .describe('要暂停的排队消息 id(来自排队回传或 get_worker_queue_status)'),
    },
    handler: async ({ worker_id, queued_message_id }) => {
      const ctx = deps.getSessionContext?.();
      if (!ctx?.sessionId) {
        return errorPayload('LEAD_NOT_SUPPORTED', '当前 session 类型不支持作为 Lead, 已拒绝 worker 队列操作。');
      }
      const result = await deps.holdWorkerQueuedMessage({
        callerLeadSessionId: ctx.sessionId,
        ...(worker_id ? { workerRef: worker_id } : {}),
        queuedMessageId: queued_message_id,
      });
      if (!result.ok) {
        return errorPayload(result.errorCode, result.message);
      }
      return okPayload({
        worker_id: result.workerId,
        queued_message_id: result.queuedMessageId,
      });
    },
  });

  registry.register({
    name: 'release_queue_hold',
    category: 'control',
    description:
      '恢复你自己队列里被暂停的消息,让它回到原位置继续自动发送。传 queued_message_id 只恢复这一条;省略时恢复全部暂停的消息。' +
      '只能恢复自己的队列——worker 队列里的暂停由用户自己恢复,你恢复不了。没有暂停的消息时也返回成功。',
    inputShape: {
      queued_message_id: z
        .string()
        .min(1)
        .optional()
        .describe('要恢复的排队消息 id;省略时恢复你队列里全部暂停的消息'),
    },
    handler: async ({ queued_message_id }) => {
      const ctx = deps.getSessionContext?.();
      if (!ctx?.sessionId) {
        return errorPayload('LEAD_NOT_SUPPORTED', '当前 session 类型不支持作为 Lead, 已拒绝队列操作。');
      }
      const result = await deps.releaseOwnQueueHold({
        callerLeadSessionId: ctx.sessionId,
        ...(queued_message_id ? { queuedMessageId: queued_message_id } : {}),
      });
      if (!result.ok) {
        return errorPayload(result.errorCode, result.message);
      }
      return okPayload({ released: true });
    },
  });
}
