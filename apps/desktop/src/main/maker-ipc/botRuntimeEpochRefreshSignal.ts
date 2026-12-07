import type { BotCompactRuntimeRefreshOutcome } from './botCompactRuntimeRefresh.js';

export type BotRuntimeEpochRefreshReason = 'profile' | 'resource' | 'model';

type BotRuntimeEpochRefreshRequest = (
  sessionId: string,
  reason: BotRuntimeEpochRefreshReason,
  when?: 'next-send',
) => Promise<BotCompactRuntimeRefreshOutcome>;

let requestRefresh: BotRuntimeEpochRefreshRequest | null = null;

export function configureBotRuntimeEpochRefreshRequest(
  handler: BotRuntimeEpochRefreshRequest | null,
): void {
  requestRefresh = handler;
}

export async function requestBotRuntimeEpochRefresh(
  sessionId: string,
  reason: BotRuntimeEpochRefreshReason,
  when?: 'next-send',
): Promise<boolean> {
  if (!requestRefresh) return false;
  try {
    return await (when === undefined
      ? requestRefresh(sessionId, reason)
      : requestRefresh(sessionId, reason, when)) === 'refreshed';
  } catch {
    return false;
  }
}
