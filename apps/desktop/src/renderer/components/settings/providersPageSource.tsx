import { createContext, useContext, type ComponentType, type ReactNode } from 'react';
import type { ProviderView } from '@cindy/model-providers';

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
import { useModelAccessCreditUsageResult } from '@/hooks/useModelAccessCreditUsage';
import { useClaudeAccountUsageResult } from '@/hooks/useClaudeAccountUsage';
import { useXdAssetPrimaryAction } from '@/hooks/useXdAssetPrimaryAction';
import { useRemoteProviderDisable } from '@/lib/remoteProviderDisable';
import {
  deleteCustomProvider,
  fetchCustomProviderModelsForRefresh,
  readCustomProviderKey,
  updateCustomProvider,
} from '@/lib/customProviders';
import { resetModelVisibilities } from '@/state/modelVisibilityPrefs';
import type { useProviderAccountUsage } from '@/hooks/useProviderAccountUsage';
import { localProvidersPageApi, ProvidersPageApiContext, type ProvidersPageApi } from './providersPageApi';
import { useProviderSubscriptionCard } from './useProviderSubscriptionCard';
import { useProviderTasksInUse } from './useProviderTasksInUse';
import { useOpenAiAccountGroup } from './OpenAiAccountGroupSection';
import { useOwnRemoteProviderList } from './OwnRemoteProviders';
import { useOwnRemotePluginEngines } from './OwnRemotePluginEngines';

/**
 * Parts of the page that only make sense on the computer showing it: they read this computer's
 * other devices, local runtimes, files and apps, or settings kept only here.
 */
export const LOCAL_ONLY_PROVIDERS_PAGE_FEATURES = [
  'smartRouting',
  'fileImport',
  'localAppImport',
  'otherDevices',
  'pluginEngines',
  'subscriptionAccounts',
  'accountGroups',
  'runLocation',
  'localRuntimes',
  'cindyCredit',
  'providerIcon',
  'pickerHide',
  'speechModels',
] as const;

/** Parts that work wherever the operations behind them do, so each source says which it offers. */
export const SOURCE_PROVIDERS_PAGE_FEATURES = [
  'order',
  'rename',
  'remove',
  'disable',
  'remoteAccess',
  'refreshModels',
  'cliScan',
  'setup',
  'disconnect',
  'cindyAccess',
  'byok',
  'codexLimits',
  'accountUsage',
  'shareReceived',
  'shareJoin',
  'byokRefresh',
  'modelSettings',
  // Restoring a built-in provider's own name.
  'resetName',
  // The model panel: context limit, compaction, price and image input of one model.
  'modelPanel',
  // Cindy AI's quota of the device the page shows, when the page is not this computer's.
  'deviceCredit',
] as const;

export type ProvidersPageFeature =
  | (typeof LOCAL_ONLY_PROVIDERS_PAGE_FEATURES)[number]
  | (typeof SOURCE_PROVIDERS_PAGE_FEATURES)[number];

/** The page's calls plus the custom provider and visibility writes only the page itself makes. */
export interface ProvidersPageSourceApi extends ProvidersPageApi {
  customProviders: {
    update: typeof updateCustomProvider;
    delete: typeof deleteCustomProvider;
    readKey: typeof readCustomProviderKey;
    fetchModelsForRefresh: typeof fetchCustomProviderModelsForRefresh;
  };
  resetModelVisibilities: typeof resetModelVisibilities;
  /** Reads account usage on the source's device; absent on this computer, which reads its own. */
  accountUsage?: Parameters<typeof useProviderAccountUsage>[4];
  /**
   * One provider with its full settings (endpoints included) for editing its connection; absent
   * on this computer, whose list already carries them.
   */
  readProvider?: (providerId: string) => Promise<ProviderView | undefined>;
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
  useOwnRemoteProviderList: typeof useOwnRemoteProviderList;
  useOwnRemotePluginEngines: typeof useOwnRemotePluginEngines;
  useModelAccessCreditUsageResult: typeof useModelAccessCreditUsageResult;
  useClaudeAccountUsageResult: typeof useClaudeAccountUsageResult;
  useXdAssetPrimaryAction: typeof useXdAssetPrimaryAction;
  /**
   * A sign-in the source runs for this provider and shows itself (a device code, a browser link or
   * a code to paste back); null on this computer, whose headers show their own.
   */
  useProviderLoginPrompt: (providerId: string | undefined) => ReactNode;
}

/** Where the providers page reads and writes: this computer, or another device of the account. */
export interface ProvidersPageSource {
  target: { kind: 'local' } | { kind: 'remote'; deviceId: string; deviceName: string };
  api: ProvidersPageSourceApi;
  hooks: ProvidersPageHooks;
  /** Whether the page shows a part. Fixed for the source, like its hooks. */
  can: (feature: ProvidersPageFeature) => boolean;
  /** Cindy AI's quota of the source's device, shown with `deviceCredit`; absent on this computer. */
  DeviceCredit?: ComponentType;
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
    useOwnRemoteProviderList: atCall(() => useOwnRemoteProviderList),
    useOwnRemotePluginEngines: atCall(() => useOwnRemotePluginEngines),
    useModelAccessCreditUsageResult: atCall(() => useModelAccessCreditUsageResult),
    useClaudeAccountUsageResult: atCall(() => useClaudeAccountUsageResult),
    useXdAssetPrimaryAction: atCall(() => useXdAssetPrimaryAction),
    useProviderLoginPrompt: () => null,
  },
  can: () => true,
};

// Defaults to this computer, so the page rendered without a provider keeps its local behaviour.
const ProvidersPageSourceContext = createContext<ProvidersPageSource>(localProvidersPageSource);

export function useProvidersPageSource(): ProvidersPageSource {
  return useContext(ProvidersPageSourceContext);
}

/** Shows the page for a source. Key it by the source's device so a page never changes source. */
export function ProvidersPageSourceProvider({ source, children }: { source: ProvidersPageSource; children: ReactNode }) {
  return (
    <ProvidersPageSourceContext.Provider value={source}>
      <ProvidersPageApiContext.Provider value={source.api}>{children}</ProvidersPageApiContext.Provider>
    </ProvidersPageSourceContext.Provider>
  );
}
