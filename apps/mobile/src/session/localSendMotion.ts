import { pendingSendItemKey } from '@/session/pendingSendItems';

const MAX_REMEMBERED = 50;
export const LOCAL_SEND_STATUS_DELAY_MS = 600;
export const LOCAL_SEND_FRESH_MS = 15_000;

const startedAt = new Map<string, number>();

export function noteLocalSend(clientId: string, now = Date.now()): void {
  const key = pendingSendItemKey(clientId);
  startedAt.delete(key);
  startedAt.set(key, now);
  if (startedAt.size > MAX_REMEMBERED) startedAt.delete(startedAt.keys().next().value!);
}

export function localSendStartedAt(key: string): number | null {
  return startedAt.get(key) ?? null;
}
