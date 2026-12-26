import type { LocalModelRefreshPhaseSource } from '@cindy/maker-core';
import type { BuiltinRefreshableProviderId } from '../../shared/providerModelRefresh.js';
import { unobservedStage, type ReadinessStageObserver } from './readiness-stage-timings.js';

export async function refreshModelsWithCatalog<T>(deps: {
  refreshCatalog(): Promise<unknown>;
  refreshModels(): Promise<T>;
  getScopeKey(): unknown;
}): Promise<T> {
  const scope = deps.getScopeKey();
  const assertCurrent = (): void => {
    if (deps.getScopeKey() !== scope) throw new Error('Account changed during model discovery');
  };
  await deps.refreshCatalog();
  assertCurrent();
  const result = await deps.refreshModels();
  assertCurrent();
  return result;
}

export interface BuiltinProviderModelRefreshDeps {
  refreshXd(): Promise<void>;
  refreshAnthropic(): Promise<boolean>;
  refreshOpenAi(observePhases?: LocalModelRefreshPhaseSource): Promise<boolean>;
  refreshOpenAiMedia(): Promise<boolean>;
  refreshXai(): Promise<boolean>;
  refreshXaiMedia(): Promise<boolean>;
}

const appliedOutcome = {
  outcome: (applied: boolean) => (applied ? 'applied' as const : 'not-applied' as const),
};

export async function refreshBuiltinProviderModels(
  providerId: BuiltinRefreshableProviderId,
  deps: BuiltinProviderModelRefreshDeps,
  observe: ReadinessStageObserver = unobservedStage,
): Promise<void> {
  switch (providerId) {
    case 'xd':
      await deps.refreshXd();
      return;
    case 'anthropic':
      if (!(await deps.refreshAnthropic())) {
        throw new Error('Anthropic model discovery did not produce a current snapshot');
      }
      return;
    case 'openai': {
      let chatApplied = false;
      let chatError: unknown;
      try {
        chatApplied = await observe('openai-chat-models', (phases) => deps.refreshOpenAi(phases), appliedOutcome);
      } catch (error) {
        chatError = error;
      }
      const mediaApplied = await observe('openai-media-models', () => deps.refreshOpenAiMedia(), appliedOutcome);
      if (chatApplied || mediaApplied) return;
      if (chatError) throw chatError;
      throw new Error('OpenAI model discovery did not apply to the current runtime');
    }
    case 'xai':
      if (!(await observe('xai-chat-models', () => deps.refreshXai(), appliedOutcome))) {
        throw new Error('xAI account model discovery did not apply to the current runtime');
      }
      if (!(await observe('xai-media-models', () => deps.refreshXaiMedia(), appliedOutcome))) {
        throw new Error('xAI media model discovery did not produce a current snapshot');
      }
      return;
  }
}
