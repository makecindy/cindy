import { createBotCanonicalSession } from '../localDb/ipc/bots.js';
import { readEffectiveBotPrimaryRoute } from '../maker-host/bot-model-chain-settings-store.js';
import { ensureBotCanonicalSessionCore } from './botCanonicalSessionEnsureCore.js';

export type { EnsureBotCanonicalSessionResult } from './botCanonicalSessionEnsureCore.js';

export function ensureBotCanonicalSession(botId: string, opts?: Parameters<typeof ensureBotCanonicalSessionCore>[2]) {
  return ensureBotCanonicalSessionCore({
    create: (...args) => createBotCanonicalSession(...args),
    readPrimaryRoute: config => readEffectiveBotPrimaryRoute(config),
  }, botId, opts);
}
