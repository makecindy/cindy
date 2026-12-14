import { resolveNewMakerDefaultTuple } from './newMakerDefaultTuple.js';
import type { BotModelRoute } from './botModelChain.js';

export function defaultBotModelChain(
  args: Parameters<typeof resolveNewMakerDefaultTuple>[0],
): BotModelRoute[] {
  const primary = resolveNewMakerDefaultTuple(args);
  return primary ? [{
    harness: primary.vendor === 'cc' ? 'claude' : primary.vendor,
    providerId: primary.providerId,
    model: primary.model,
    effort: primary.effort ?? '',
    fastMode: false,
  }] : [];
}
