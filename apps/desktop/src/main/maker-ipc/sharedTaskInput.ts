import { isAnsweredAsyncQuestionClientId, isAsyncQuestionReplyClientId } from '@cindy/maker-shared/interaction';
import type { AgentInputCreateOpts, AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import type { SharedTaskPeerCapture } from '../device-link/sharedTaskDispatch.js';
import { assertSharedTaskReferences, sharedTaskOwnedQueueReferences } from '../device-link/sharedTaskDispatch.js';

export function stampSharedTaskInput(
  item: AgentInputQueuedMessage, capture: SharedTaskPeerCapture | undefined,
  task: AgentInputCreateOpts | undefined,
  options?: { allowAnsweredQuestionReply?: boolean },
): AgentInputQueuedMessage {
  const stamped = { ...item };
  delete stamped.sharedTaskAuthor;
  if (!capture) return stamped;
  delete stamped.sourceDevice;
  delete stamped.sourcePlugin;
  delete stamped.agentOmitsTriggerPrefix;
  delete stamped.botTaskCoordination;
  const allowAnswered = options?.allowAnsweredQuestionReply === true
    && isAnsweredAsyncQuestionClientId(item.clientId)
    && (!item.chatMessage?.clientId || item.chatMessage.clientId === item.clientId);
  if (!task || !capture.isCurrent() || !capture.authorize('input.send')
    || (!allowAnswered && (isAsyncQuestionReplyClientId(item.clientId)
      || isAsyncQuestionReplyClientId(item.chatMessage?.clientId)))) {
    throw new Error('[PERMISSION_DENIED] SharedTask task access denied');
  }
  assertSharedTaskReferences(item, capture.author.sessionId, 0, capture.author.sharedTaskId, sharedTaskOwnedQueueReferences(capture, item.clientId));
  stamped.createOpts = { ...task };
  stamped.workingDir = task.workingDir;
  stamped.permissionMode = task.permissionMode ?? 'ask';
  stamped.model = task.model;
  stamped.effort = task.effort ?? '';
  delete stamped.vendorOptions;
  delete stamped.origin;
  delete stamped.autoResume;
  delete stamped.autoResumeInfo;
  delete stamped.recoveryCheckpoint;
  delete stamped.bypassGhostHooks;
  delete stamped.hostAcceptedAtMs;
  stamped.sharedTaskAuthor = { ...capture.author };
  stamped.userName = capture.author.displayName;
  return stamped;
}

export function assertSharedTaskQueueMutation(
  capture: SharedTaskPeerCapture | undefined, sessionId: string,
  operation: 'input.send' | 'input.edit' | 'input.withdraw' | 'agent.stop',
  item?: AgentInputQueuedMessage,
): void {
  if (!capture) return;
  const author = item?.sharedTaskAuthor;
  if (capture.author.sessionId !== sessionId || !capture.isCurrent() ||
      (operation === 'input.edit' || operation === 'input.withdraw') &&
      (!author || author.sharedTaskId !== capture.author.sharedTaskId || author.memberId !== capture.author.memberId) ||
      !capture.authorize(operation, item ? {
        sessionId, authorAccountId: author?.accountId ?? '', state: 'pending',
      } : undefined)) {
    throw new Error('[PERMISSION_DENIED] SharedTask task access denied');
  }
}
