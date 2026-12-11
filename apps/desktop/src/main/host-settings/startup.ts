import type { CreateSessionOptions } from '@cindy/maker-core';
import { assertSettingsOwner, currentSettingsOwner, isManagedCloudInstance, windowUserPrompt } from './personalization.js';
import { onAppSessionPreInvalidation } from '../appSessionState.js';

export function createOwnerBoundStartupSignal(signals: (AbortSignal | undefined)[]) {
  const owner = new AbortController();
  const close = onAppSessionPreInvalidation(() => owner.abort(new Error('REMOTE_AGENT_ACCOUNT_CHANGED')));
  return { signal: AbortSignal.any([owner.signal, ...signals.filter((signal): signal is AbortSignal => !!signal)]), close };
}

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

export async function inheritDesktopOrdinaryUserPrompt(opts: Pick<CreateSessionOptions,
  'agentKind' | 'userPrompt' | 'agentDeviceId' | 'remoteHostId' | 'deviceHosted' | 'reviewMode' | 'botRuntimeProfile'>,
  assertCurrent?: () => void): Promise<void> {
  if (isManagedCloudInstance() || opts.userPrompt !== undefined || opts.agentDeviceId || opts.remoteHostId
    || opts.deviceHosted || opts.reviewMode || opts.botRuntimeProfile
    || !['claude-code', 'codex', 'pi'].includes(opts.agentKind)) return;
  assertCurrent?.();
  const owner = currentSettingsOwner();
  if (!owner) return;
  let prompt: string | undefined;
  try { prompt = await windowUserPrompt(1); } catch { }
  assertSettingsOwner(owner);
  assertCurrent?.();
  if (prompt !== undefined) opts.userPrompt = prompt;
}
