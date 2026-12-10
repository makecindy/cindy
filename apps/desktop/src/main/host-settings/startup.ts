import type { CreateSessionOptions } from '@cindy/maker-core';
import { windowUserPrompt } from './personalization.js';
import { onAppSessionPreInvalidation } from '../appSessionState.js';

export function createOwnerBoundStartupSignal(signals: (AbortSignal | undefined)[]) {
  const owner = new AbortController();
  const close = onAppSessionPreInvalidation(() => owner.abort(new Error('REMOTE_AGENT_ACCOUNT_CHANGED')));
  return { signal: AbortSignal.any([owner.signal, ...signals.filter((signal): signal is AbortSignal => !!signal)]), close };
}

export async function captureHostPersonalization(opts: Pick<CreateSessionOptions,
  'userPrompt' | 'hostStartupPreferences' | 'makerMemoryEnabled' | 'displayReasoning'>): Promise<void> {
  const userPrompt = await windowUserPrompt();
  opts.userPrompt = userPrompt;
  opts.hostStartupPreferences = {
    userPrompt,
    makerMemoryEnabled: opts.makerMemoryEnabled,
    displayReasoning: opts.displayReasoning,
  };
}
