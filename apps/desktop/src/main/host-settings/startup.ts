import type { CreateSessionOptions } from '@cindy/maker-core';
import { isManagedCloudInstance, windowUserPrompt } from './personalization.js';

export async function captureHostPersonalization(opts: Pick<CreateSessionOptions,
  'userPrompt' | 'hostStartupPreferences' | 'makerMemoryEnabled' | 'displayReasoning'>): Promise<void> {
  const userPrompt = isManagedCloudInstance() ? await windowUserPrompt() : opts.userPrompt;
  opts.userPrompt = userPrompt;
  opts.hostStartupPreferences = {
    userPrompt,
    makerMemoryEnabled: opts.makerMemoryEnabled,
    displayReasoning: opts.displayReasoning,
  };
}
