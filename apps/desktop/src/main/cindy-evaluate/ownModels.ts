import { isModelVisible, type AgentKind } from '@cindy/model-providers';
import { getDesktopSelectableCatalog } from '../maker-host/createDesktopProviderService.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { getModelVisibilityOverride } from '../maker-host/model-visibility-mirror.js';
import { readProviderOrder } from '../maker-host/provider-order-store.js';
import { hasOneshotProviderCredential } from '../utility-model/oneshotProviderUsability.js';
import { buildTextOneshotPinOptions } from '../utility-model/textOneshotPinOptions.js';

export interface OwnDecisionModel {
  id: string;
  provider_id: string;
  name: string;
  modelName?: string;
  group?: string;
  icon?: string;
  source: 'own';
  subscription: boolean;
  agentKind: AgentKind;
}

export function listOwnDecisionModels(): OwnDecisionModel[] {
  const seen = new Set<string>();
  const models: OwnDecisionModel[] = [];
  const options = buildTextOneshotPinOptions(getDesktopSelectableCatalog(), readModelDisableOverrides(), readProviderOrder(), hasOneshotProviderCredential);
  for (const option of options) {
    if (option.providerId === 'xd') continue;
    const key = `${option.providerId}\n${option.modelId}`;
    if (seen.has(key)) continue;
    if (!isModelVisible(getModelVisibilityOverride(option.agentKind, option.providerId, option.modelId), option.defaultEnabled)) continue;
    seen.add(key);
    models.push({ id: option.modelId, provider_id: option.providerId, name: `${option.modelName} · ${option.group}`,
      modelName: option.modelName, group: option.group, ...(option.icon ? { icon: option.icon } : {}),
      source: 'own', subscription: option.subscription, agentKind: option.agentKind });
  }
  return [...models.filter(model => model.subscription), ...models.filter(model => !model.subscription)];
}
