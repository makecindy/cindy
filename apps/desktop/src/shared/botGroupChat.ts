export * from '@cindy/maker-shared/botGroupChat';

import type { BotGroupFailure } from '@cindy/maker-shared/botGroupChat';

export type BotGroupSendResult = { ok: true; messageId: string }
  | (BotGroupFailure & { retryAt?: number; postRateLimited?: true });
