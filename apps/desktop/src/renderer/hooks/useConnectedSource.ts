import { useMemo } from 'react';

import { chatEligibleSourcesForModel, connectedProvidersForAgent, type AgentKind } from '@cindy/model-providers';

import { useProviders } from './useProviders';

export interface UseConnectedSourceReturn {
  hasConnectedSource: boolean;
  loading: boolean;
}

export function useConnectedSource(agent: AgentKind | null, modelId?: string): UseConnectedSourceReturn {
  const { providers, loading } = useProviders();
  const hasConnectedSource = useMemo(
    () => {
      if (!agent) return false;
      return modelId
        ? chatEligibleSourcesForModel(providers, modelId, agent).length > 0
        : connectedProvidersForAgent(providers, agent).length > 0;
    },
    [providers, agent, modelId],
  );
  return { hasConnectedSource, loading };
}
