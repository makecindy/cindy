import { pendingSendItemKey } from '@/session/pendingSendItems';

const MAX_REMEMBERED = 50;
const MAX_REMEMBERED_IDENTITIES = 100;
export const LOCAL_SEND_STATUS_DELAY_MS = 600;
export const LOCAL_SEND_FRESH_MS = 15_000;

const startedAt = new Map<string, number>();
const messageIdentities = new Map<string, string>();

export function noteLocalSend(clientId: string, now = Date.now()): void {
  const key = pendingSendItemKey(clientId);
  startedAt.delete(key);
  startedAt.set(key, now);
  if (startedAt.size > MAX_REMEMBERED) startedAt.delete(startedAt.keys().next().value!);
}

export function localSendStartedAt(key: string): number | null {
  return startedAt.get(key) ?? null;
}

export function rememberLocalMessageIdentity(serverMessageId: string, clientId: string): void {
  if (!serverMessageId || !clientId) return;
  messageIdentities.delete(serverMessageId);
  messageIdentities.set(serverMessageId, `local:${clientId}`);
  if (messageIdentities.size > MAX_REMEMBERED_IDENTITIES) {
    messageIdentities.delete(messageIdentities.keys().next().value!);
  }
}

export function localMessageIdentity(serverMessageId: string): string | null {
  return messageIdentities.get(serverMessageId) ?? null;
}

export function resetLocalSendMotionForTests(): void {
  startedAt.clear();
  messageIdentities.clear();
}
