import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';

export interface WorkerQueuedMessageEntry {
  queuedMessageId: string;
  position: number;
  source: 'lead' | 'user' | 'scheduler' | 'worker';
  content: string;
  consuming: boolean;
  acknowledgementToken?: string;
  held: boolean;
}

export interface GetWorkerQueueStatusDeps {
  getSessionContext?: () => {
    sessionId?: string;
  };
  listWorkerQueuedMessages: (params: {
    callerLeadSessionId: string;
    workerRef?: string;
  }) => Promise<
    ControlResult<
      {
        workerId: string | null;
        workerSessionId: string;
        status: string;
        isWorking: boolean;
        willQueue: boolean;
        queuePaused: boolean;
        queueHeld?: boolean;
        messages: WorkerQueuedMessageEntry[];
      },
      'WORKER_NOT_FOUND' | 'UNSUPPORTED_CAPABILITY'
    >
  >;
}

const DESCRIPTION =
  '读取指定 worker 当前工作态、下一条消息是否会排队,以及完整待处理队列。' +
  '只读，不消费消息。处理完自己队列中带 acknowledgement_token 的 Worker 回报后，可用 acknowledge_queued_message 确认，不再投递。' +
  '省略 worker_id 时读取你自己的队列(source=worker 为发给你的协同消息)。' +
  'source=lead 的条目是你自己发的(send_to_worker / initial_task 排队产生),' +
  '可用 update_queued_message / cancel_queued_message 修改或撤回,或用 merge_queued_messages 原子合并连续的 Lead 消息;' +
  'source=lead / worker 的条目可用 steer_queued_message / move_queued_message 转插话或调整顺序。' +
  'source=user / scheduler 的条目正文可见(供理解排队顺序与内容),但不可修改/撤回。' +
  'consuming=true 表示该条正在投递中,已不可修改/撤回。' +
  'held=true 是用户设置的队列停点:该条及其之后的条目都不会自动执行,也不能转插话,' +
  '需要用户先恢复;此时 queue_held=true。' +
  '失败码: LEAD_NOT_SUPPORTED / WORKER_NOT_FOUND / UNSUPPORTED_CAPABILITY（Lead 无法查看远端 Worker 队列）。';

export function registerGetWorkerQueueStatusTool(
  registry: XdtHelperToolRegistry,
  deps: GetWorkerQueueStatusDeps,
): void {
  registry.register({
    name: 'get_worker_queue_status',
    category: 'control',
    description: DESCRIPTION,
    inputShape: {
      worker_id: z
        .string()
        .min(1)
        .optional()
        .describe('目标 worker 的 worker_id 或 session_id 任一;省略时读取你自己的输入队列'),
    },
    handler: async ({ worker_id }) => {
      const ctx = deps.getSessionContext?.();
      if (!ctx?.sessionId) {
        return errorPayload('LEAD_NOT_SUPPORTED', '当前 session 类型不支持作为 Lead, 已拒绝 worker 队列操作。');
      }
      const result = await deps.listWorkerQueuedMessages({
        callerLeadSessionId: ctx.sessionId,
        ...(worker_id ? { workerRef: worker_id } : {}),
      });
      if (!result.ok) {
        return errorPayload(result.errorCode, result.message);
      }
      return okPayload({
        worker_id: result.workerId,
        worker_session_id: result.workerSessionId,
        status: result.status,
        is_working: result.isWorking,
        will_queue: result.willQueue,
        queued_count: result.messages.length,
        queue_paused: result.queuePaused,
        queue_held: result.queueHeld === true,
        queue: result.messages.map((entry) => ({
          queued_message_id: entry.queuedMessageId,
          position: entry.position,
          source: entry.source,
          content: entry.content,
          consuming: entry.consuming,
          ...(entry.acknowledgementToken ? { acknowledgement_token: entry.acknowledgementToken } : {}),
          held: entry.held,
        })),
      });
    },
  });
}
