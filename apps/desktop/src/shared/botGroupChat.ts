export * from '@cindy/maker-shared/botGroupChat';

import type { BotGroupFailure } from '@cindy/maker-shared/botGroupChat';

export type BotGroupSendResult = { ok: true; messageId: string }
  | (BotGroupFailure & { retryAt?: number; postRateLimited?: true });

export const BOT_PLAN_WORKDIR_UNAVAILABLE_MARKER = '[BOT_GROUP_WORKDIR_UNAVAILABLE]';

export function isBotPlanWorkDirUnavailableText(value: unknown): boolean {
  return typeof value === 'string' && value.includes(BOT_PLAN_WORKDIR_UNAVAILABLE_MARKER);
}
