import { isScopedPeer, type SharedTaskQueueItem } from '@cindy/device-link';
import { isAnsweredAsyncQuestionClientId, isAsyncQuestionReplyClientId } from '@cindy/maker-shared/interaction';
import type { DeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import type { SharedTaskPeerCapture } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';

type SharedTaskInput = { sharedTask?: SharedTaskPeerCapture; allowAnsweredQuestionReply?: boolean };

export function assertSharedTaskInputCurrent(sessionId: string, item: SharedTaskInput | null | undefined): void {
  const capture = item?.sharedTask;
  if (!capture) return;
  if (capture.author?.sessionId !== sessionId || !capture.isCurrent() || !capture.authorize('input.send')) {
    throwIpcError('PERMISSION_DENIED', 'Shared task access is unavailable');
  }
}

export function bindSharedTaskInput<T extends object>(
  sessionId: string,
  item: T,
  caller: (Pick<DeviceLinkInvokeContext, 'controllerDeviceId' | 'sharedTask'> & { channel?: string }) | null,
): T & SharedTaskInput {
  if (caller?.sharedTask) {
    const candidate = item as { clientId?: unknown; chatMessage?: { clientId?: unknown } };
    const allowAnswered = caller.channel === 'maker:resolve-interaction'
      && isAnsweredAsyncQuestionClientId(candidate.clientId)
      && (!candidate.chatMessage?.clientId || candidate.chatMessage.clientId === candidate.clientId);
    if (!allowAnswered && (isAsyncQuestionReplyClientId(candidate.clientId)
      || isAsyncQuestionReplyClientId(candidate.chatMessage?.clientId))) {
      throwIpcError('PERMISSION_DENIED', 'Shared task access is unavailable');
    }
    const bound = { ...item, sharedTask: caller.sharedTask, allowAnsweredQuestionReply: allowAnswered };
    assertSharedTaskInputCurrent(sessionId, bound);
    return bound;
  }
  if (isScopedPeer(caller?.controllerDeviceId)) {
    throwIpcError('PERMISSION_DENIED', 'Shared task access is unavailable');
  }
  return item;
}

export function readSharedTaskQueueItem(
  pendingQueue: readonly AgentInputQueuedMessage[] | undefined,
  sessionId: string,
  clientId: string,
): (SharedTaskQueueItem & { attachments?: unknown }) | undefined {
  const item = pendingQueue?.find(pending => pending.clientId === clientId);
  return item && {
    sessionId,
    authorAccountId: item.sharedTaskAuthor?.accountId ?? '',
    state: 'pending',
    attachments: item.files,
  };
}
