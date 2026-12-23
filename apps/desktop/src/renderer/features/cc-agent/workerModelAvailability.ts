import {
  connectedProvidersForAgent,
  getModel,
  isModelSelectableForNewRoute,
  visibleModelUnion,
  type AgentKind,
  type CatalogModel,
  type ProviderView,
} from '@cindy/model-providers';

import type { AgentCapabilities, ModelDescriptor } from '@/hooks/useAgentCapabilities';
import { filterChatBridgedCodexProviders } from '@/lib/providerModels';
import { isSubscriptionDirectModel } from '../../../shared/subscriptionModels';

export interface SelectedWorkerModelSource {
  providerId: string;
  modelId: string;
}

export interface SelectWorkerModelsOptions {
  agent: AgentKind;
  capabilities: AgentCapabilities | null;
  deviceId?: string;
  providers: ProviderView[];
  providersLoading: boolean;
  providersError: string | null;
  providersUnsupported?: boolean;
  isVisible?: (providerId: string, model: CatalogModel) => boolean;
  keepSelected?: SelectedWorkerModelSource | null;
  excludeSubscriptionDirect?: boolean;
  excludeChatBridgedCodex?: boolean;
}

function isRoutableSelectedModel(
  providers: readonly ProviderView[],
  agent: AgentKind,
  selected: SelectedWorkerModelSource | null | undefined,
): boolean {
  if (!selected?.providerId || !selected.modelId) return false;
  const provider = providers.find((candidate) => candidate.id === selected.providerId);
  if (!provider) return false;
  const catalogModel = getModel(provider, selected.modelId, agent);
  return (
    catalogModel !== undefined &&
    isModelSelectableForNewRoute(catalogModel, { userProvider: provider.source === 'user' })
  );
}

export function selectWorkerModels({
  agent,
  capabilities,
  deviceId,
  providers,
  providersLoading,
  providersError,
  providersUnsupported,
  isVisible,
  keepSelected,
  excludeSubscriptionDirect,
  excludeChatBridgedCodex,
}: SelectWorkerModelsOptions): ModelDescriptor[] {
  const models = capabilities?.availableModels ?? [];

  if (!deviceId) {
    const routedProviders = filterChatBridgedCodexProviders(
      providers,
      agent,
      excludeChatBridgedCodex === true,
    );
    const selectableIds = new Set(
      visibleModelUnion(routedProviders, agent, isVisible ?? (() => true)).map(
        (model) => model.id,
      ),
    );
    if (
      keepSelected &&
      isRoutableSelectedModel(connectedProvidersForAgent(routedProviders, agent), agent, keepSelected)
    ) {
      selectableIds.add(keepSelected.modelId);
    }
    const selectable = models.filter((model) => selectableIds.has(model.id));
    return excludeSubscriptionDirect
      ? selectable.filter((model) => !isSubscriptionDirectModel(model.id))
      : selectable;
  }

  if (providersError) return providersUnsupported ? models : [];
  if (providersLoading) return [];

  const executableIds = new Set(
    visibleModelUnion(providers, agent, () => true).map((model) => model.id),
  );
  return models.filter((model) => executableIds.has(model.id));
}
