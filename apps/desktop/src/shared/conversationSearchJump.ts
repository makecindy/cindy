export interface ConversationSearchJump {
  kind: 'conversation-search';
  sessionId: string;
  messageId: string;
  messageIdKind?: 'id' | 'clientId';
  messageClientId: string;
  createdAt?: string;
}

export function parseConversationSearchJump(raw: unknown): ConversationSearchJump | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as {
    kind?: unknown;
    sessionId?: unknown;
    messageId?: unknown;
    messageIdKind?: unknown;
    messageClientId?: unknown;
    createdAt?: unknown;
  };
  if (candidate.kind !== 'conversation-search') return null;
  if (typeof candidate.sessionId !== 'string' || !candidate.sessionId) return null;
  if (typeof candidate.messageId !== 'string' || !candidate.messageId) return null;
  if (typeof candidate.messageClientId !== 'string' || !candidate.messageClientId) return null;
  return {
    kind: 'conversation-search',
    sessionId: candidate.sessionId,
    messageId: candidate.messageId,
    messageIdKind: candidate.messageIdKind === 'clientId' ? 'clientId' : 'id',
    messageClientId: candidate.messageClientId,
    ...(typeof candidate.createdAt === 'string' && candidate.createdAt ? { createdAt: candidate.createdAt } : {}),
  };
}
