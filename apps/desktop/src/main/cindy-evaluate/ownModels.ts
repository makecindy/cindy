import { getDesktopSelectableCatalog } from '../maker-host/createDesktopProviderService.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { getModelVisibilityOverride } from '../maker-host/model-visibility-mirror.js';
import { readProviderOrder } from '../maker-host/provider-order-store.js';
import { hasOneshotProviderCredential } from '../utility-model/oneshotProviderUsability.js';
import { createOwnDecisionModels, type OwnDecisionModel, type OwnDecisionModelFilters } from './ownModelsCore.js';

export type { OwnDecisionModel } from './ownModelsCore.js';

const desktopOwnModels = createOwnDecisionModels({
  catalog: () => getDesktopSelectableCatalog(),
  disableOverrides: () => readModelDisableOverrides(),
  providerOrder: () => readProviderOrder(),
  hasCredential: (provider, agentKind) => hasOneshotProviderCredential(provider, agentKind),
  visibilityOverride: (agentKind, providerId, modelId) => getModelVisibilityOverride(agentKind, providerId, modelId),
});

export function listOwnDecisionModels(filters: OwnDecisionModelFilters = {}): OwnDecisionModel[] {
  return desktopOwnModels.list(filters);
}

export function resolveOwnDecisionModel(modelId: string, providerId?: string): OwnDecisionModel | undefined {
  return desktopOwnModels.resolve(modelId, providerId);
}

export function readOwnDecisionRouteHeaders(model: OwnDecisionModel): Record<string, string> | undefined {
  return desktopOwnModels.routeHeaders(model);
}
