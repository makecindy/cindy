import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';

type ChatTaskFocusListener = (sessionId: string, clientId: string, source?: 'history-search') => void;

export interface ChatTaskFocusSnapshot {
  messages: readonly { clientId: string }[];
  pendingQueue?: readonly { clientId: string }[];
  unsentInputs?: readonly { item: { clientId: string } }[];
}

export function hasChatTaskFocusTarget(
  snapshot: ChatTaskFocusSnapshot,
  clientId: string,
): boolean {
  if (snapshot.messages.some((message) => message.clientId === clientId)) return true;
  if (isHiddenPendingQueueClientId(clientId)) return false;
  if (snapshot.pendingQueue?.some((entry) => entry.clientId === clientId)) return true;
  if (snapshot.unsentInputs?.some((entry) => entry.item.clientId === clientId)) return true;
  return false;
}

const listeners = new Set<ChatTaskFocusListener>();

export function requestChatTaskFocus(sessionId: string, clientId: string, source?: 'history-search'): void {
  for (const listener of [...listeners]) {
    try {
      listener(sessionId, clientId, source);
    } catch {
    }
  }
}

export function subscribeChatTaskFocus(cb: ChatTaskFocusListener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
