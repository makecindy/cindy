import type { BotCompactRuntimeRefreshOutcome } from './botCompactRuntimeRefresh.js';

export type BotRuntimeEpochRefreshReason = 'profile' | 'resource' | 'model';

type BotRuntimeEpochRefreshRequest = (
  sessionId: string,
  reason: BotRuntimeEpochRefreshReason,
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
): Promise<boolean> {
  if (!requestRefresh) return false;
  try {
    return await requestRefresh(sessionId, reason) === 'refreshed';
  } catch {
    return false;
  }
}
