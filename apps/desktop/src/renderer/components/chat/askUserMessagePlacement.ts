import type { ChatMessage } from '@/lib/makerChatStore';
import {
  answeredAsyncQuestionRequestId,
  placeAnsweredAsyncQuestionsAtReplies,
  type AsyncQuestionPlacementRole,
} from '@cindy/maker-shared/interaction';

function classifyAsyncQuestionPlacement(message: ChatMessage): AsyncQuestionPlacementRole {
  if (message.role === 'ask_user' && message.askUserStatus === 'answered' && message.askUserRequestId) {
    return { kind: 'answered-ask', requestId: message.askUserRequestId };
  }
  if (message.role === 'user') {
    const requestId = answeredAsyncQuestionRequestId(message.clientId);
    return requestId ? { kind: 'answer-reply', requestId } : null;
  }
  return null;
}

export function placeAnsweredAskUserMessages(messages: readonly ChatMessage[]): readonly ChatMessage[] {
  return placeAnsweredAsyncQuestionsAtReplies(messages, classifyAsyncQuestionPlacement,
    (askRow, replyRow) => (replyRow?.createdAt ? { ...askRow, createdAt: replyRow.createdAt } : askRow));
}
