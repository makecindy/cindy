import type { BotCompactRuntimeRefreshOutcome } from './botCompactRuntimeRefresh.js';

export type BotRuntimeEpochRefreshReason = 'profile' | 'resource' | 'model';

type BotRuntimeEpochRefreshRequest = (
  sessionId: string,
  reason: BotRuntimeEpochRefreshReason,
  when?: 'next-send',
) => Promise<BotCompactRuntimeRefreshOutcome>;

let requestRefresh: BotRuntimeEpochRefreshRequest | null = null;

/** Composition-root bridge: storage can request a safe runtime rebuild
 * without importing or owning the Maker Session runtime. */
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
    // The resource write succeeded even if rebuilding its runtime failed.
    return false;
  }
}
