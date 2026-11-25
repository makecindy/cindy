import type { Session } from './ccAgent.types';
import { UPSTREAM_STREAM_INTERRUPTED_REASON } from '@/utils/streamInterruptError';
import type { ChatMessage } from './makerChatStore';

export function findErrorTailMessage(
  messages: readonly ChatMessage[],
  disposedErrorPersistId: string | null = null,
): ChatMessage | null {
  const tail = findLastErrorBoundary(messages);
  return tail &&
    !tail.errorDismissed &&
    tail.clientId !== disposedErrorPersistId
    ? tail
    : null;
}

export function findDismissedErrorTailMessage(
  messages: readonly ChatMessage[],
  disposedErrorPersistId: string | null = null,
): ChatMessage | null {
  const tail = findLastErrorBoundary(messages);
  return tail && (tail.errorDismissed || tail.clientId === disposedErrorPersistId) ? tail : null;
}

function findLastErrorBoundary(messages: readonly ChatMessage[]): ChatMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === 'assistant' && (
      message.systemCardType === 'agent-switch' ||
      message.systemCardType === 'context-rebuild' ||
      message.systemCardType === 'session-import' ||
      message.systemCardType === 'task-move' ||
      message.systemCardType === 'compact'
    )) continue;
    return message.role === 'error' && !message.diagnosticOnly ? message : null;
  }
  return null;
}

export function isLocalPiExecution(
  session: Pick<Session, 'agentKind' | 'remoteHostId' | 'agentDeviceId'> | undefined,
  deviceLinkDeviceId: string | null | undefined,
): boolean {
  return session?.agentKind === 'pi'
    && deviceLinkDeviceId === null && !session.remoteHostId && !session.agentDeviceId;
}

export function hasSavedPiInterruptedReply(
  messages: readonly ChatMessage[],
  error: ChatMessage | undefined,
): boolean {
  if (!error?.id || error.role !== 'error' || !error.replyToClientId) return false;
  const interrupted = error.errorReason === UPSTREAM_STREAM_INTERRUPTED_REASON
    || (!error.errorReason && error.content.trim() === 'Stream ended without finish_reason');
  if (!interrupted) return false;

  return messages.some(message =>
    message.role === 'assistant'
    && message.replyToClientId === error.replyToClientId
    && Boolean(message.id)
    && (message.rowid === undefined || error.rowid === undefined || message.rowid < error.rowid)
    && message.turnCompleted === false
    && !message.systemCardType
    && message.content.trim().length > 0,
  );
}
