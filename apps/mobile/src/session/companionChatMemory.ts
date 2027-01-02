import type { SilentTurnTopics } from '@cindy/maker-shared/silent-turn-fold';

interface CompanionChatMemory {
  botId?: string;
  topics?: SilentTurnTopics;
}

const REMEMBERED_CHATS = 4;
const NOTHING: CompanionChatMemory = {};
const chats = new Map<string, CompanionChatMemory>();

export function companionChatScope(accountGeneration: number, deviceId: string, sessionId: string): string {
  return JSON.stringify([accountGeneration, deviceId, sessionId]);
}

export function recallCompanionChat(scope: string): CompanionChatMemory {
  return chats.get(scope) ?? NOTHING;
}

export function rememberCompanionChat(scope: string, known: CompanionChatMemory): void {
  const next = { ...chats.get(scope), ...known };
  chats.delete(scope);
  chats.set(scope, next);
  for (const oldest of chats.keys()) {
    if (chats.size <= REMEMBERED_CHATS) break;
    chats.delete(oldest);
  }
}

export function clearCompanionChatMemory(): void {
  chats.clear();
}
