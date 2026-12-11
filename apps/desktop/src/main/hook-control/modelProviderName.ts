import { effectiveSourceIdForModel, type AgentKind, type ProviderView } from '@cindy/model-providers';

import { displayProviderName } from '../utility-model/textOneshotPinOptions.js';

export function hookModelProviderName(
  providers: ProviderView[],
  agentKind: AgentKind,
  modelId: string,
): string | undefined {
  const sourceId = effectiveSourceIdForModel(providers, null, modelId, agentKind);
  const source = sourceId === null ? undefined : providers.find((provider) => provider.id === sourceId);
  const name = source === undefined ? '' : displayProviderName(source).trim();
  return name === '' ? undefined : name;
}
