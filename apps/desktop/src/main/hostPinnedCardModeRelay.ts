import { createLogger } from './logger.js';

const log = createLogger('hostPinnedCardMode');

export const SET_PINNED_CARD_SUMMARIES_CHANNEL = 'local-db:sessions:set-pinned-card-summaries';

export interface PinnedCardModeRelay {
  remember(enabled: unknown): void;
  replay(): Promise<void>;
}

export function createPinnedCardModeRelay(deps: {
  send(enabled: boolean): Promise<unknown>;
}): PinnedCardModeRelay {
  let last: boolean | null = null;
  return {
    remember(enabled) {
      if (typeof enabled === 'boolean') last = enabled;
    },
    async replay() {
      if (last === null) return;
      try {
        await deps.send(last);
      } catch (error) {
        log.warn('replay pinned card mode to Host failed (swallowed)', { error: String(error) });
      }
    },
  };
}
