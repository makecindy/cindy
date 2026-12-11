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
