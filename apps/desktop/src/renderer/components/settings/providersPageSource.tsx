import { createContext, useContext } from 'react';

import {
  useProviderSharePendingRequests,
  useProviderSharePendingReshares,
  useProviderShareReceived,
} from '@/features/provider-share/providerShareStore';
import { useLocalProviderGroupsState } from '@/features/provider-group/useLocalProviderGroups';
import { useModelGroups } from '@/features/model-groups/modelGroupsClient';
import { useProviders } from '@/hooks/useProviders';
import { useCodexAuth } from '@/hooks/useCodexAuth';
import { useApiKey } from '@/hooks/useApiKey';
import { useModelAccessStatus } from '@/hooks/useModelAccessStatus';
import { useProviderBorrow } from '@/hooks/useProviderBorrow';
import { useRemoteControlEnabled } from '@/hooks/useRemoteControlEnabled';
import { useCodexRateLimits } from '@/hooks/useCodexRateLimits';
import { useCodexRateLimitReset } from '@/hooks/useCodexRateLimitReset';
import { usePluginEngines, usePluginEnginesSettled } from '@/hooks/usePluginEngines';
import { useProviderOAuthDeviceCode } from '@/hooks/useProviderOAuthDeviceCode';
import { useRemoteProviderDisable } from '@/lib/remoteProviderDisable';
import {
  deleteCustomProvider,
  fetchCustomProviderModelsForRefresh,
  readCustomProviderKey,
  updateCustomProvider,
} from '@/lib/customProviders';
import { resetModelVisibilities } from '@/state/modelVisibilityPrefs';
import { localProvidersPageApi, type ProvidersPageApi } from './providersPageApi';
import { useProviderSubscriptionCard } from './useProviderSubscriptionCard';
import { useProviderTasksInUse } from './useProviderTasksInUse';
import { useOpenAiAccountGroup } from './OpenAiAccountGroupSection';

/** The page's calls plus the custom provider and visibility writes only the page itself makes. */
export interface ProvidersPageSourceApi extends ProvidersPageApi {
  customProviders: {
    update: typeof updateCustomProvider;
    delete: typeof deleteCustomProvider;
    readKey: typeof readCustomProviderKey;
    fetchModelsForRefresh: typeof fetchCustomProviderModelsForRefresh;
  };
  resetModelVisibilities: typeof resetModelVisibilities;
}

/**
 * The page's subscriptions. A source is fixed for the lifetime of a mounted page (another
 * device's page is keyed by its device), so calling these is calling the same hooks in the
 * same order on every render.
 */
export interface ProvidersPageHooks {
  useProviders: typeof useProviders;
  useCodexAuth: typeof useCodexAuth;
  useApiKey: typeof useApiKey;
  useModelAccessStatus: typeof useModelAccessStatus;
  useModelGroups: typeof useModelGroups;
  useProviderBorrow: typeof useProviderBorrow;
  useLocalProviderGroupsState: typeof useLocalProviderGroupsState;
  usePluginEngines: typeof usePluginEngines;
  usePluginEnginesSettled: typeof usePluginEnginesSettled;
  useProviderTasksInUse: typeof useProviderTasksInUse;
  useRemoteControlEnabled: typeof useRemoteControlEnabled;
  useCodexRateLimits: typeof useCodexRateLimits;
  useCodexRateLimitReset: typeof useCodexRateLimitReset;
  useProviderSubscriptionCard: typeof useProviderSubscriptionCard;
  useOpenAiAccountGroup: typeof useOpenAiAccountGroup;
  useProviderSharePendingRequests: typeof useProviderSharePendingRequests;
  useProviderSharePendingReshares: typeof useProviderSharePendingReshares;
  useProviderShareReceived: typeof useProviderShareReceived;
  useRemoteProviderDisable: typeof useRemoteProviderDisable;
  useProviderOAuthDeviceCode: typeof useProviderOAuthDeviceCode;
}

/** Where the providers page reads and writes. Only this computer for now. */
export interface ProvidersPageSource {
  target: { kind: 'local' };
  api: ProvidersPageSourceApi;
  hooks: ProvidersPageHooks;
}

// Looks each import up when called, as the page's direct imports did, so loading this module
// reads no binding early (module cycles, partial test mocks).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function atCall<T extends (...args: any[]) => any>(get: () => T): T {
  return ((...args: Parameters<T>) => get()(...args)) as T;
}

// Inherits the call-time getters of the shared local calls.
const localSourceApi: ProvidersPageSourceApi = Object.assign(
  Object.create(localProvidersPageApi) as ProvidersPageApi,
  {
    customProviders: {
      update: atCall(() => updateCustomProvider),
      delete: atCall(() => deleteCustomProvider),
      readKey: atCall(() => readCustomProviderKey),
      fetchModelsForRefresh: atCall(() => fetchCustomProviderModelsForRefresh),
    },
    resetModelVisibilities: atCall(() => resetModelVisibilities),
  },
);

/** This computer, through the same calls and hooks the page used before. */
export const localProvidersPageSource: ProvidersPageSource = {
  target: { kind: 'local' },
  api: localSourceApi,
  hooks: {
    useProviders: atCall(() => useProviders),
    useCodexAuth: atCall(() => useCodexAuth),
    useApiKey: atCall(() => useApiKey),
    useModelAccessStatus: atCall(() => useModelAccessStatus),
    useModelGroups: atCall(() => useModelGroups),
    useProviderBorrow: atCall(() => useProviderBorrow),
    useLocalProviderGroupsState: atCall(() => useLocalProviderGroupsState),
    usePluginEngines: atCall(() => usePluginEngines),
    usePluginEnginesSettled: atCall(() => usePluginEnginesSettled),
    useProviderTasksInUse: atCall(() => useProviderTasksInUse),
    useRemoteControlEnabled: atCall(() => useRemoteControlEnabled),
    useCodexRateLimits: atCall(() => useCodexRateLimits),
    useCodexRateLimitReset: atCall(() => useCodexRateLimitReset),
    useProviderSubscriptionCard: atCall(() => useProviderSubscriptionCard),
    useOpenAiAccountGroup: atCall(() => useOpenAiAccountGroup),
    useProviderSharePendingRequests: atCall(() => useProviderSharePendingRequests),
    useProviderSharePendingReshares: atCall(() => useProviderSharePendingReshares),
    useProviderShareReceived: atCall(() => useProviderShareReceived),
    useRemoteProviderDisable: atCall(() => useRemoteProviderDisable),
    useProviderOAuthDeviceCode: atCall(() => useProviderOAuthDeviceCode),
  },
};

// Defaults to this computer, so the page rendered without a provider keeps its local behaviour.
const ProvidersPageSourceContext = createContext<ProvidersPageSource>(localProvidersPageSource);

export function useProvidersPageSource(): ProvidersPageSource {
  return useContext(ProvidersPageSourceContext);
}
