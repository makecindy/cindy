import { createContext, useContext, useEffect, useMemo, useState, type ComponentType, type ReactNode } from 'react';
import type { ProviderView } from '@cindy/model-providers';

import {
  useProviderShareInvitations,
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
import { useDevicesPluginEngines, usePluginEngines, usePluginEnginesSettled } from '@/hooks/usePluginEngines';
import { getCachedDeviceProviders, subscribeDeviceProviders } from '@/hooks/useDeviceProviders';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { PROVIDER_SHARE_AGENT_DEVICE_PREFIX } from '../../../shared/providerShare';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';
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
  'resetName',
  'modelPanel',
  'deviceCredit',
] as const;

export type ProvidersPageFeature =
  | (typeof LOCAL_ONLY_PROVIDERS_PAGE_FEATURES)[number]
  | (typeof SOURCE_PROVIDERS_PAGE_FEATURES)[number];

export interface ProvidersPageSourceApi extends ProvidersPageApi {
  customProviders: {
    update: typeof updateCustomProvider;
    delete: typeof deleteCustomProvider;
    readKey: typeof readCustomProviderKey;
    fetchModelsForRefresh: typeof fetchCustomProviderModelsForRefresh;
  };
  resetModelVisibilities: typeof resetModelVisibilities;
  accountUsage?: Parameters<typeof useProviderAccountUsage>[4];
  readProvider?: (providerId: string) => Promise<ProviderView | undefined>;
}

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
  useSharedTaskCatalogues: typeof useSharedTaskCatalogues;
  useRemoteControlEnabled: typeof useRemoteControlEnabled;
  useCodexRateLimits: typeof useCodexRateLimits;
  useCodexRateLimitReset: typeof useCodexRateLimitReset;
  useProviderSubscriptionCard: typeof useProviderSubscriptionCard;
  useOpenAiAccountGroup: typeof useOpenAiAccountGroup;
  useProviderSharePendingRequests: typeof useProviderSharePendingRequests;
  useProviderSharePendingReshares: typeof useProviderSharePendingReshares;
  useProviderShareReceived: typeof useProviderShareReceived;
  useProviderShareInvitations?: typeof useProviderShareInvitations;
  useRemoteProviderDisable: typeof useRemoteProviderDisable;
  useProviderOAuthDeviceCode: typeof useProviderOAuthDeviceCode;
  useOwnRemoteProviderList: typeof useOwnRemoteProviderList;
  useOwnRemotePluginEngines: typeof useOwnRemotePluginEngines;
  useModelAccessCreditUsageResult: typeof useModelAccessCreditUsageResult;
  useClaudeAccountUsageResult: typeof useClaudeAccountUsageResult;
  useXdAssetPrimaryAction: typeof useXdAssetPrimaryAction;
  useProviderLoginPrompt: (providerId: string | undefined) => ReactNode;
}

export interface ProvidersPageSource {
  target: { kind: 'local' } | { kind: 'remote'; deviceId: string; deviceName: string };
  api: ProvidersPageSourceApi;
  hooks: ProvidersPageHooks;
  can: (feature: ProvidersPageFeature) => boolean;
  DeviceCredit?: ComponentType;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function atCall<T extends (...args: any[]) => any>(get: () => T): T {
  return ((...args: Parameters<T>) => get()(...args)) as T;
}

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

function useSharedTaskCatalogues(receivedShares: ReturnType<typeof useProviderShareReceived>['received']) {
  const tasksWindowShown = useWindowShown();
  const watchedTaskShares = useMemo(() => tasksWindowShown ? receivedShares : [], [tasksWindowShown, receivedShares]);
  const taskProviderShareDeviceIds = useMemo(() => watchedTaskShares.filter(share => !pluginEngineKeyFromProviderId(share.providerId))
    .map(share => PROVIDER_SHARE_AGENT_DEVICE_PREFIX + share.shareId), [watchedTaskShares]);
  const taskEngineShareDeviceIds = useMemo(() => watchedTaskShares.filter(share => pluginEngineKeyFromProviderId(share.providerId))
    .map(share => PROVIDER_SHARE_AGENT_DEVICE_PREFIX + share.shareId), [watchedTaskShares]);
  const { catalogues: taskEngineShareCatalogues } = useDevicesPluginEngines(taskEngineShareDeviceIds, 'observe');
  const [taskShareCatalogRevision, setTaskShareCatalogRevision] = useState(0);
  const taskShareProviderCatalogues = useMemo(() => new Map(taskProviderShareDeviceIds.map(deviceId =>
    [deviceId, getCachedDeviceProviders(deviceId, { allowRetainedDisplay: true })],
  )), [taskProviderShareDeviceIds, taskShareCatalogRevision]);
  useEffect(() => {
    if (!taskProviderShareDeviceIds.length) return;
    const stops = taskProviderShareDeviceIds.map(deviceId => subscribeDeviceProviders(deviceId,
      () => setTaskShareCatalogRevision(revision => revision + 1), { observeOnly: true }));
    setTaskShareCatalogRevision(revision => revision + 1);
    return () => { for (const stop of stops) stop(); };
  }, [taskProviderShareDeviceIds]);
  return { taskShareProviderCatalogues, taskEngineShareCatalogues };
}

export const isHostWeb = (): boolean => typeof window !== 'undefined' && (window as unknown as { __CINDY_HOST_WEB__?: boolean }).__CINDY_HOST_WEB__ === true;
const HOST_WEB_UNSUPPORTED_FEATURES: ReadonlySet<ProvidersPageFeature> = new Set([
  'order', 'subscriptionAccounts', 'accountGroups', 'rename', 'resetName', 'providerIcon', 'remove', 'disable', 'pickerHide', 'remoteAccess',
  'refreshModels', 'setup', 'disconnect', 'byok', 'byokRefresh', 'fileImport', 'localAppImport', 'shareJoin', 'speechModels', 'localRuntimes',
]);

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
    useSharedTaskCatalogues,
    useRemoteControlEnabled: atCall(() => useRemoteControlEnabled),
    useCodexRateLimits: atCall(() => useCodexRateLimits),
    useCodexRateLimitReset: atCall(() => useCodexRateLimitReset),
    useProviderSubscriptionCard: atCall(() => useProviderSubscriptionCard),
    useOpenAiAccountGroup: atCall(() => useOpenAiAccountGroup),
    useProviderSharePendingRequests: atCall(() => useProviderSharePendingRequests),
    useProviderSharePendingReshares: atCall(() => useProviderSharePendingReshares),
    useProviderShareReceived: atCall(() => useProviderShareReceived),
    useProviderShareInvitations: atCall(() => useProviderShareInvitations),
    useRemoteProviderDisable: atCall(() => useRemoteProviderDisable),
    useProviderOAuthDeviceCode: atCall(() => useProviderOAuthDeviceCode),
    useOwnRemoteProviderList: atCall(() => useOwnRemoteProviderList),
    useOwnRemotePluginEngines: atCall(() => useOwnRemotePluginEngines),
    useModelAccessCreditUsageResult: atCall(() => useModelAccessCreditUsageResult),
    useClaudeAccountUsageResult: atCall(() => useClaudeAccountUsageResult),
    useXdAssetPrimaryAction: atCall(() => useXdAssetPrimaryAction),
    useProviderLoginPrompt: () => null,
  },
  can: (feature) => !(isHostWeb() && HOST_WEB_UNSUPPORTED_FEATURES.has(feature)),
};

const ProvidersPageSourceContext = createContext<ProvidersPageSource>(localProvidersPageSource);

export function useProvidersPageSource(): ProvidersPageSource {
  return useContext(ProvidersPageSourceContext);
}

export function ProvidersPageSourceProvider({ source, children }: { source: ProvidersPageSource; children: ReactNode }) {
  return (
    <ProvidersPageSourceContext.Provider value={source}>
      <ProvidersPageApiContext.Provider value={source.api}>{children}</ProvidersPageApiContext.Provider>
    </ProvidersPageSourceContext.Provider>
  );
}
