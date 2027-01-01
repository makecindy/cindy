import type { CreateSessionOptions } from '@cindy/maker-core';
import { isManagedCloudInstance, readStartupPersonalization } from './personalization.js';
import { onAppSessionPreInvalidation } from '../appSessionState.js';

export function createOwnerBoundStartupSignal(signals: (AbortSignal | undefined)[]) {
  const owner = new AbortController();
  const close = onAppSessionPreInvalidation(() => owner.abort(new Error('REMOTE_AGENT_ACCOUNT_CHANGED')));
  return { signal: AbortSignal.any([owner.signal, ...signals.filter((signal): signal is AbortSignal => !!signal)]), close };
}

type HostPersonalizationStart = Pick<CreateSessionOptions,
  'userPrompt' | 'hostStartupPreferences' | 'makerMemoryEnabled' | 'displayReasoning' | 'startupUserPromptRevision'>
  & { userPromptRevision?: string };

export async function captureHostPersonalization(opts: HostPersonalizationStart): Promise<void> {
  const snapshot = await readStartupPersonalization();
  const userPrompt = isManagedCloudInstance() || opts.userPrompt === undefined
    ? snapshot.userPrompt
    : opts.userPrompt;
  opts.userPrompt = userPrompt;
  if (opts.startupUserPromptRevision === undefined) {
    const suppliedRevision = opts.userPromptRevision;
    opts.startupUserPromptRevision = typeof snapshot.revision === 'string' && (
      suppliedRevision === snapshot.revision
      || (suppliedRevision === undefined && userPrompt === snapshot.userPrompt)
    ) ? snapshot.revision : undefined;
  }
  opts.hostStartupPreferences = {
    userPrompt,
    makerMemoryEnabled: opts.makerMemoryEnabled,
    displayReasoning: opts.displayReasoning,
  };
  delete opts.userPromptRevision;
}
