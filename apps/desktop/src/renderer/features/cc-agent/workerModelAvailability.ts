import {
  visibleModelUnion,
  type AgentKind,
  type CatalogModel,
  type ProviderView,
} from '@cindy/model-providers';

import type { AgentCapabilities, ModelDescriptor } from '@/hooks/useAgentCapabilities';
import { filterChatBridgedCodexProviders } from '@/lib/providerModels';
import { isSubscriptionDirectModel } from '../../../shared/subscriptionModels';

export interface SelectWorkerModelsOptions {
  agent: AgentKind;
  capabilities: AgentCapabilities | null;
  deviceId?: string;
  providers: ProviderView[];
  providersLoading: boolean;
  providersError: string | null;
  providersUnsupported?: boolean;
  isVisible?: (providerId: string, model: CatalogModel) => boolean;
  excludeSubscriptionDirect?: boolean;
  excludeChatBridgedCodex?: boolean;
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
