import { useRoutingPrivacy } from './routingPrivacy';
import { isEffectiveSubscriptionAccount, sourceDisplayQuotaStatus, sourceQuotaStatus, sourceUsesPoolCredits, sourceQuotaForDisplay, wholeSourceStatus } from '@/features/model-groups/sourceAvailability';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { RotateCcw, Sparkles, X } from 'lucide-react';
import { useInRouterContext } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { ProviderMark } from '@/components/new-chat/ModelSelector';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import {
  SettingsBlock,
  SettingsCard,
  SettingsPageHeader,
  SettingsPageScope,
  SettingsRow,
  SettingsRowIcon,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { providerShareAgentDeviceId } from '@/features/provider-share/providerShareFormat';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';
import type { StandaloneProvider } from '@/features/model-groups/relationGraph';
import { remoteAccountPoolKey, useRemoteProviderAccountPools, type RemoteAccountPoolTarget } from '@/features/model-groups/providerAccountPools';
import { isSameAccountRemoteOpenAiSubscription } from '../../../shared/providerQuotaSource';
import { remoteProviderGroupOf } from '@/lib/remoteProviderGroups';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { isOpenAiSubscriptionProvider } from '@cindy/model-providers';
import { useSelectableDevices } from '@/hooks/useControllableDevices';
import { useDevicesPluginEngines } from '@/hooks/usePluginEngines';
import type { useProviders } from '@/hooks/useProviders';
import {
  useModelGroupsTarget,
  useRouteDevices,
  useRouteDevicesPluginEngines,
  useRouteDevicesProviders,
  useRoutePluginEngines,
  useRouteProviderGroups,
  useRouteProviderGroupsState,
  useRouteProviders,
  useRouteReceivedShares,
} from '@/features/model-groups/modelGroupsTarget';
import { isPluginEngineSelectable } from '@/lib/pluginEngineSelection';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  isPluginEngineOfferedRemotely,
  pluginEngineKeyFromProviderId,
  type PluginEngineView,
} from '../../../shared/pluginEngines';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { cn } from '@/lib/utils';

import {
  isMergedRouteSource,
  DEFAULT_MODEL_GROUP_TIER,
  MODEL_GROUP_EFFORTS,
  MODEL_GROUP_LIMITS,
  MODEL_GROUP_STRATEGIES,
  modelGroupAutoSwitchOn,
  modelGroupSourceKey,
  modelGroupUsesAlignment,
  modelGroupWeight,
  sourceRouteModelShown,
  type ModelGroupEffort,
  type ModelGroupException,
  type ModelGroupsConfig,
  type ModelGroupSource,
  type ModelGroupRoute,
  type ModelGroupSourceRowEdit,
  type ModelGroupSourceRoute,
} from '../../../shared/modelGroups';
import { ModelGroupRouteExceptions } from './ModelGroupRouteExceptions';
import { ProviderLink, useProviderOpen } from './ProviderLink';
import { orderByKeys, SortableSettingsRows } from './SortableSettingsRows';
import { ModelGroupRoutePreview } from './ModelGroupRoutePreview';
import {
  providerGroupDeviceCount,
  withLocalProviderGroupAccounts,
  type LocalProviderKeyChecks,
  type ProviderGroupConfig,
} from '../../../shared/providerGroup';
import type { RouteStrategy } from '../../../shared/routeStrategy';
import { routeStrategySelectGroups } from '@/features/model-groups/routeStrategyOptions';
import { isUnusedDefaultAccount, type SubscriptionAccountView, type SubscriptionPoolView } from '../../../shared/subscriptionAccounts';
import {
  formatPluginEngineAccountLabel,
  formatProviderAccountLabel,
  isGeneratedSubscriptionProviderName,
  pluginEngineContainerName,
  remoteProviderSourceDisplay,
  sameSubscriptionBrand,
  subscriptionAccountDisplayName,
  subscriptionProviderContainerName,
} from '../../../shared/subscriptionProviderName';
import { EditableRouteTitle, ReservePercentRow, RouteTypeSection, RouteTypeSelect, RowIconButton, sourceRowClassName, sourceRowHint, SourceCreditsControl, SourcePoolCreditsNote, TierSelect, WeightInput } from './ModelGroupRowControls';

import { sourceRouteMembersShow, sourceRouteRowMember } from '@/features/model-groups/sourceRouteProviders';
import { isDeviceModelVisible } from '@/lib/providerModels';
import { isModelEnabled, useModelVisibilityVersion } from '@/state/modelVisibilityPrefs';
import { useProvidersPageApi } from './providersPageApi';
import { ModelGroupAlignment } from './ModelGroupAlignment';
import { useProviderTaskHeader } from './ProviderTasksInUse';
import { OTHER_ROUTE_TASK_SOURCE, providerTaskSummary, type ProviderTaskRouteIndex, type ProviderTaskUsage } from './providerTaskRows';
import { useRouteProviderTasks } from './useProviderTasksInUse';

type Provider = ReturnType<typeof useProviders>['providers'][number];

const OtherModelSettings = lazy(() => import('./OtherModelSettings').then(module => ({ default: module.OtherModelSettings })));

function StrategySelect({ label, value, disabled, onChange, strategies }: {
  label: string; value: RouteStrategy; disabled?: boolean; onChange(next: RouteStrategy): void;
  strategies: readonly RouteStrategy[];
}) {
  const { t } = useTranslation();
  const groups = useMemo(() => routeStrategySelectGroups(strategies, t), [t, strategies]);
  return (
    <Select data-settings-search-action="Sets how a route, an account pool or a computer group picks its next member" label={label} value={value} groups={groups} width="sm" disabled={disabled}
      onValueChange={(next) => { if (next !== value) onChange(next as RouteStrategy); }} />
  );
}

function ProviderLead({ provider, pluginEngine }: { provider?: Provider; pluginEngine?: PluginEngineView }) {
  if (pluginEngine) {
    return (
      <SettingsRowIcon>
        <PluginEngineIcon size={16} iconDataUrl={pluginEngine.iconDataUrl} />
      </SettingsRowIcon>
    );
  }
  if (!provider) return <SettingsRowIcon><Sparkles size={16} aria-hidden /></SettingsRowIcon>;
  return (
    <SettingsRowIcon>
      <ProviderMark providerId={provider.id} name={provider.name} routing={provider.routing} logoKind={provider.logoKind}
        customIcon={provider.customIcon} colorClass="text-[var(--text-primary)]" withMargin={false} />
    </SettingsRowIcon>
  );
}

function OrderLead({ handle, index }: { handle: ReactNode; index: number }) {
  return (
    <span className="flex items-center gap-1">
      {handle}
      <span className="w-5 text-center text-12 tabular-nums leading-[1.33] text-[var(--text-tertiary)]">{index + 1}</span>
    </span>
  );
}

function mayHaveAccounts(provider: Pick<Provider, 'subscriptionAccountPool' | 'subscriptionAccountKeys'>): boolean {
  return !!provider.subscriptionAccountPool || (provider.subscriptionAccountKeys?.length ?? 0) >= 2;
}

function useAccountPool(providerId: string | null): SubscriptionPoolView | null {
  const pageApi = useProvidersPageApi();
  const [view, setView] = useState<SubscriptionPoolView | null>(null);
  const reading = useRef<{ providerId: string; again: boolean } | null>(null);
  const read = useCallback(async () => {
    if (!providerId) return;
    if (reading.current?.providerId === providerId) {
      reading.current.again = true;
      return;
    }
    reading.current = { providerId, again: false };
    try {
      do {
        reading.current.again = false;
        let next: SubscriptionPoolView | null;
        try {
          next = await pageApi.subscriptionAccounts.command({ action: 'read', providerId });
        } catch {
          next = null;
        }
        if (reading.current?.providerId !== providerId) return;
        setView(next);
      } while (reading.current.again);
    } finally {
      if (reading.current?.providerId === providerId) reading.current = null;
    }
  }, [providerId]);
  useEffect(() => {
    if (!providerId) {
      setView(null);
      return undefined;
    }
    void read();
    const off = pageApi.subscriptionAccounts.onChanged((event) => { if (event.providerId === providerId) void read(); });
    return () => {
      off();
      reading.current = null;
    };
  }, [providerId, read]);
  return providerId ? view : null;
}

function useAllocationSummary(providerId: string, group: ProviderGroupConfig | undefined, pooled: boolean): string | null {
  const { t } = useTranslation();
  const pool = useAccountPool(!group && pooled ? providerId : null);
  if (group) {
    const mixed = (group.localAccountIds?.length ?? 0) > 0;
    const members = mixed ? withLocalProviderGroupAccounts(group, providerId).members : group.members;
    const localCount = members.filter((member) => member.kind === 'local').length;
    const remoteCount = providerGroupDeviceCount(group.members.filter((member) => member.kind !== 'local'));
    const size = mixed
      ? [t('modelGroups.auto.accounts', { count: localCount }), ...(remoteCount ? [t('modelGroups.auto.computers', { count: remoteCount + 1 })] : [])].join(' · ')
      : t('modelGroups.auto.computers', { count: providerGroupDeviceCount(group.members) });
    return `${size} · ${t(`modelGroups.strategy.${group.strategy}.title`)}`;
  }
  if (!pool || pool.accounts.length < 2) return null;
  return `${t('modelGroups.auto.accounts', { count: pool.accounts.length })} · ${t(`modelGroups.strategy.${pool.strategy}.title`)}`;
}

function AllocationSummary({ providerId, group, pooled, children }: {
  providerId: string; group: ProviderGroupConfig | undefined; pooled: boolean; children(summary: string | null): ReactNode;
}) {
  return <>{children(useAllocationSummary(providerId, group, pooled))}</>;
}

function ProviderAllocationRow({ providerId, name, lead, group, pooled }: {
  providerId: string; name: string; lead: ReactNode; group: ProviderGroupConfig | undefined; pooled: boolean;
}) {
  const privacy = useRoutingPrivacy();
  const summary = useAllocationSummary(providerId, group, pooled);
  const open = useProviderOpen({ providerId });
  if (!summary) return null;
  return (
    <SettingsRow
      media
      data-auto-route={`${group ? 'computers' : 'accounts'}:${providerId}`}
      data-route-provider={providerId}
      data-settings-search-action="Opens one provider's page in Model providers, where its accounts and how they are picked are set"
      lead={privacy ? undefined : lead}
      title={privacy?.source({ providerId }) ?? name}
      hint={summary}
      {...(open ? { chevron: true, onClick: open } : {})}
    />
  );
}

export interface SourceOption {
  key: string;
  providerId: string;
  agentDeviceId?: string;
  accountId?: string;
  label: string;
  displayTitle?: string;
  displayContainer?: string;
  displayDetail?: string;
  provider?: Provider;
  pluginEngine?: PluginEngineView;
  usable: boolean;
  fallbackOnly?: boolean;
  pool?: SubscriptionPoolView;
  remotePool?: SubscriptionPoolView;
  remoteGroup?: ProviderGroupConfig;
  remoteGroupAccounts?: readonly SubscriptionAccountView[];
  confirmedAccountCount?: number;
  keyChecks?: LocalProviderKeyChecks['checks'];
  retained?: boolean;
  visibility?: Record<string, boolean>;
}

const optionKey = (source: Pick<ModelGroupSource, 'providerId' | 'agentDeviceId' | 'accountId'>) => modelGroupSourceKey(source);
const usableProvider = (provider: Provider) => provider.connected && !provider.suspended && !provider.removed && !provider.subscriptionPoolAlias;
const confirmedSubscriptionProvider = (provider: Provider) => usableProvider(provider)
  && !provider.openAiAccount?.reconnectRequired && (!provider.access || provider.access.kind === 'subscription');
const usableLocalPluginEngine = (engine: PluginEngineView) =>
  !engine.suspended && isPluginEngineSelectable(engine) && (engine.models.length > 0 || engine.defaultModelAllowed !== false);
const usableRemotePluginEngine = (engine: PluginEngineView) =>
  isPluginEngineOfferedRemotely(engine) && (engine.models.length > 0 || engine.defaultModelAllowed !== false);

function remoteGroupAccountCount(
  members: readonly { target: RemoteAccountPoolTarget; pool: SubscriptionPoolView | undefined }[],
): number | undefined {
  const keys = new Set<string>();
  const targets = new Set<string>();
  for (const { target, pool } of members) {
    const key = remoteAccountPoolKey(target);
    if (targets.has(key)) continue;
    targets.add(key);
    if (!pool || pool.providerId !== target.providerId || !Array.isArray(pool.accounts)) return undefined;
    for (const account of pool.accounts) {
      if (!isEffectiveSubscriptionAccount(account)) continue;
      const accountKey = account.accountKey?.trim();
      keys.add(accountKey
        ? JSON.stringify([accountKey])
        : JSON.stringify([target.deviceId, target.providerId, account.id]));
    }
  }
  return keys.size;
}

export function useSourceOptions(
  rememberedDeviceIds: readonly (string | null | undefined)[] = [],
  configuredSources: readonly Pick<ModelGroupSource, 'providerId' | 'agentDeviceId'>[] = [],
) {
  const pageApi = useProvidersPageApi();
  const { t } = useTranslation();
  const target = useModelGroupsTarget();
  const { providers, loading, loadFailed, error } = useRouteProviders();
  const { keyChecks } = useRouteProviderGroupsState();
  const { devices } = useRouteDevices();
  const deviceIds = useMemo(() => (devices ?? []).map((device) => device.deviceId), [devices]);
  const catalogs = useRouteDevicesProviders(deviceIds, { retainDisplaySnapshot: true });
  const selfDeviceId = useCurrentAuthDeviceId();
  const { remotePoolTargets, remoteGroups, localGroupPoolIds } = useMemo(() => {
    const remotePoolTargets: RemoteAccountPoolTarget[] = [];
    const remoteGroups = new Map<string, { group: ProviderGroupConfig; members: RemoteAccountPoolTarget[]; complete: boolean }>();
    const localGroupPoolIds = new Set<string>();
    const listedDevices = new Set(deviceIds);
    const getProvider = (deviceId: string, providerId: string) => {
      const catalog = listedDevices.has(deviceId) ? catalogs.get(deviceId) : undefined;
      return catalog?.retained ? undefined : catalog?.providers.find(provider => provider.id === providerId);
    };
    for (const { agentDeviceId, providerId } of configuredSources) {
      if (!agentDeviceId || agentDeviceId === selfDeviceId) continue;
      const provider = getProvider(agentDeviceId, providerId);
      if (!provider || provider.removed || provider.remoteInvocationEnabled === false) continue;
      const group = remoteProviderGroupOf(provider);
      if (!group) {
        if (isSameAccountRemoteOpenAiSubscription(agentDeviceId, provider)) remotePoolTargets.push({ deviceId: agentDeviceId, providerId });
        continue;
      }
      if (target || isProviderShareAgentDeviceId(agentDeviceId) || isSharedTaskPeer(agentDeviceId)) continue;
      const key = remoteAccountPoolKey({ deviceId: agentDeviceId, providerId });
      if (remoteGroups.has(key)) continue;
      const members: RemoteAccountPoolTarget[] = [];
      let complete = true;
      for (const member of group.members) {
        if (member.paused || member.kind === 'share') continue;
        const deviceId = member.kind === 'local' ? agentDeviceId : member.agentDeviceId;
        if (!deviceId) continue;
        const entry = { deviceId, providerId: member.providerId };
        if (deviceId === selfDeviceId) {
          const local = providers.find(provider => provider.id === member.providerId);
          if (!local || !usableProvider(local) || !isOpenAiSubscriptionProvider(local)) continue;
          localGroupPoolIds.add(member.providerId);
          complete &&= confirmedSubscriptionProvider(local) && !loading && !loadFailed && !error;
        } else {
          const remote = getProvider(deviceId, member.providerId);
          if (!remote || !usableProvider(remote) || remote.remoteInvocationEnabled === false || !isSameAccountRemoteOpenAiSubscription(deviceId, remote)) continue;
          remotePoolTargets.push(entry);
          const catalog = catalogs.get(deviceId);
          complete &&= confirmedSubscriptionProvider(remote) && remote.remoteInvocationEnabled === true
            && !catalog?.loading && !catalog?.error;
        }
        members.push(entry);
      }
      remoteGroups.set(key, { group, members, complete: complete && members.length === group.members.filter(member => !member.paused).length });
    }
    return { remotePoolTargets, remoteGroups, localGroupPoolIds };
  }, [configuredSources, deviceIds, catalogs, providers, selfDeviceId, target, loading, loadFailed, error]);
  const remotePools = useRemoteProviderAccountPools(remotePoolTargets);
  const localPluginEngines = useRoutePluginEngines(true);
  const { devices: selectableDevices } = useSelectableDevices();
  const { pluginEngineDevices: sharedPluginEngineDevices = [] } = useProviderShareAgentDevices(rememberedDeviceIds);
  const { received: receivedShares } = useRouteReceivedShares();
  const pluginDeviceList = useMemo(() => (target
    ? (devices ?? []).map((device) => ({ deviceId: device.deviceId, name: device.name || device.deviceId }))
    : [
        ...selectableDevices
          .filter((device) => device.online && !isProviderShareAgentDeviceId(device.deviceId) && !isSharedTaskPeer(device.deviceId))
          .map((device) => ({ deviceId: device.deviceId, name: device.name || device.deviceId })),
        ...sharedPluginEngineDevices,
      ]), [target, devices, selectableDevices, sharedPluginEngineDevices]);
  const pluginDeviceIds = useMemo(() => pluginDeviceList.map((device) => device.deviceId), [pluginDeviceList]);
  const { catalogues: remotePluginCatalogues, read: readRemotePluginCatalogues } = useRouteDevicesPluginEngines(pluginDeviceIds, true);
  useEffect(() => {
    if (pluginDeviceIds.length > 0) readRemotePluginCatalogues();
  }, [pluginDeviceIds, readRemotePluginCatalogues]);

  const poolProviderKey = useMemo(() => [...new Set([
    ...localGroupPoolIds,
    ...providers
      .filter((provider) => !provider.removed && !provider.subscriptionPoolAlias && ((provider.subscriptionAccountKeys?.length ?? 0) >= 2 || Boolean(provider.subscriptionPool) || Boolean(provider.subscriptionAccountPool)))
      .map((provider) => provider.id),
    ...localPluginEngines
      .filter((engine) => !engine.suspended && Boolean(engine.accounts?.methods.length))
      .map((engine) => engine.providerId),
  ])]
    .sort()
    .join('\n'), [providers, localPluginEngines, localGroupPoolIds]);
  const [poolViews, setPoolViews] = useState<Record<string, SubscriptionPoolView>>({});
  useEffect(() => {
    const api = pageApi.subscriptionAccounts;
    const ids = poolProviderKey ? poolProviderKey.split('\n') : [];
    if (!api || ids.length === 0) {
      setPoolViews({});
      return;
    }
    let cancelled = false;
    const readOne = async (providerId: string) => {
      try {
        const view = await api.command({ action: 'read', providerId });
        if (!cancelled && view) {
          setPoolViews((previous) => ({ ...previous, [providerId]: view }));
        }
      } catch {
      }
    };
    for (const id of ids) void readOne(id);
    const off = api.onChanged?.((event) => {
      if (ids.includes(event.providerId)) void readOne(event.providerId);
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }, [poolProviderKey]);

  const options = useMemo(() => [
    ...providers.filter((provider) => !provider.removed).flatMap((provider): SourceOption[] => {
      const pool = !provider.subscriptionPoolAlias && (provider.subscriptionPool || provider.subscriptionAccountPool || (provider.subscriptionAccountKeys?.length ?? 0) >= 2)
        ? poolViews[provider.id] : undefined;
      const poolIdentities = (pool?.accounts ?? []).map((account) => account.identity?.trim()).filter((value): value is string => Boolean(value));
      const containerName = subscriptionProviderContainerName(provider, poolIdentities);
      const accountFields = (account: SubscriptionPoolView['accounts'][number], fallbackIndex: number) => {
        const fallback = t('providerGroup.member.accountFallback', { index: fallbackIndex });
        const customLabel = account.label?.trim();
        const identity = account.identity?.trim();
        const accountName = subscriptionAccountDisplayName(account, fallback);
        const label = formatProviderAccountLabel(provider, accountName, poolIdentities);
        return {
          label,
          displayTitle: accountName,
          displayContainer: containerName !== accountName ? containerName : undefined,
          displayDetail: customLabel && identity && identity !== customLabel ? identity : undefined,
        };
      };
      const activeAccounts = pool?.accounts.filter((account) => !account.paused) ?? [];
      const pausedAccountOptions = (pool?.accounts ?? [])
        .filter((account) => account.paused)
        .map((account, index): SourceOption => ({
          key: optionKey({ providerId: provider.id, accountId: account.id }),
          providerId: provider.id,
          accountId: account.id,
          ...accountFields(account, activeAccounts.length + index + 1),
          provider,
          usable: false,
          fallbackOnly: true,
        }));
      if ((pool?.accounts.length ?? 0) >= 2 && activeAccounts.length > 0) {
        const accountOptions = activeAccounts.map((account, index): SourceOption => ({
          key: optionKey({ providerId: provider.id, accountId: account.id }),
          providerId: provider.id,
          accountId: account.id,
          ...accountFields(account, index + 1),
          provider,
          usable: usableProvider(provider) && account.status !== 'signed-out' && account.status !== 'unavailable',
        }));
        return [
          ...accountOptions,
          ...pausedAccountOptions,
          {
            key: optionKey({ providerId: provider.id }),
            providerId: provider.id,
            label: containerName,
            provider,
            usable: usableProvider(provider),
            pool,
            fallbackOnly: true,
          },
        ];
      }
      const poolLikelyMulti = (pool?.accounts.length ?? 0) >= 2
        || (provider.subscriptionAccountKeys?.length ?? 0) >= 2
        || (mayHaveAccounts(provider) && !pool);
      const singleAccount = pool?.accounts.length === 1 ? pool.accounts[0] : undefined;
      const singleCustomLabel = !poolLikelyMulti ? singleAccount?.label?.trim() : undefined;
      const singleIdentity = !poolLikelyMulti
        ? (singleAccount?.identity?.trim()
          || provider.openAiAccount?.identity?.trim()
          || provider.subscriptionAccount?.identity?.trim())
        : undefined;
      const singleAccountName = singleCustomLabel || singleIdentity;
      const singleContainer = subscriptionProviderContainerName(provider, [singleIdentity]);
      const usesGeneratedName = provider.customName !== true
        && (provider.source === 'builtin' || isGeneratedSubscriptionProviderName(provider.name, [singleIdentity]));
      const singleDisplay = singleAccountName
        ? usesGeneratedName
          ? {
              label: formatProviderAccountLabel(provider, singleAccountName, [singleIdentity]),
              displayTitle: singleAccountName,
              displayContainer: singleContainer !== singleAccountName ? singleContainer : undefined,
              displayDetail: singleCustomLabel && singleIdentity && singleIdentity !== singleCustomLabel ? singleIdentity : undefined,
            }
          : {
              label: provider.name,
              displayTitle: provider.name,
              displayDetail: singleAccountName !== provider.name ? singleAccountName : undefined,
            }
        : { label: poolLikelyMulti ? containerName : provider.name };
      return [
        {
          key: optionKey({ providerId: provider.id }),
          providerId: provider.id,
          ...singleDisplay,
          keyChecks: !provider.subscriptionPool && !mayHaveAccounts(provider) && usableProvider(provider) ? keyChecks?.find(item => item.providerId === provider.id)?.checks : undefined,
          pool,
          provider,
          usable: usableProvider(provider),
        },
        ...pausedAccountOptions,
      ];
    }),
    ...localPluginEngines.flatMap((engine): SourceOption[] => {
      const pool = !engine.suspended && engine.accounts?.methods.length ? poolViews[engine.providerId] : undefined;
      const poolIdentities = (pool?.accounts ?? []).map((account) => account.identity?.trim()).filter((value): value is string => Boolean(value));
      const containerName = pluginEngineContainerName(engine, poolIdentities);
      const engineAccountFields = (account: SubscriptionPoolView['accounts'][number], fallbackIndex: number) => {
        const fallback = t('providerGroup.member.accountFallback', { index: fallbackIndex });
        const customLabel = account.label?.trim();
        const identity = account.identity?.trim();
        const accountName = subscriptionAccountDisplayName(account, fallback);
        return {
          label: formatPluginEngineAccountLabel(engine, accountName, poolIdentities),
          displayTitle: accountName,
          displayContainer: containerName !== accountName ? containerName : undefined,
          displayDetail: customLabel && identity && identity !== customLabel ? identity : undefined,
        };
      };
      const activeAccounts = pool?.accounts.filter((account) => !account.paused) ?? [];
      const pausedAccountOptions = (pool?.accounts ?? [])
        .filter((account) => account.paused)
        .map((account, index): SourceOption => ({
          key: optionKey({ providerId: engine.providerId, accountId: account.id }),
          providerId: engine.providerId,
          accountId: account.id,
          ...engineAccountFields(account, activeAccounts.length + index + 1),
          pluginEngine: engine,
          usable: false,
          fallbackOnly: true,
        }));
      if ((pool?.accounts.length ?? 0) >= 2 && activeAccounts.length > 0) {
        const accountOptions = activeAccounts.map((account, index): SourceOption => ({
          key: optionKey({ providerId: engine.providerId, accountId: account.id }),
          providerId: engine.providerId,
          accountId: account.id,
          ...engineAccountFields(account, index + 1),
          pluginEngine: engine,
          usable: usableLocalPluginEngine(engine) && account.status !== 'signed-out' && account.status !== 'unavailable',
        }));
        return [
          ...accountOptions,
          ...pausedAccountOptions,
          {
            key: optionKey({ providerId: engine.providerId }),
            providerId: engine.providerId,
            label: containerName,
            pluginEngine: engine,
            usable: usableLocalPluginEngine(engine),
            pool,
            fallbackOnly: true,
          },
        ];
      }
      const singleAccount = pool?.accounts.length === 1 ? pool.accounts[0] : undefined;
      const singleCustomLabel = singleAccount?.label?.trim();
      const singleIdentity = singleAccount?.identity?.trim();
      const singleAccountName = singleCustomLabel || singleIdentity;
      const hasCustomEngineName = Boolean(engine.declaredName && engine.declaredName.trim() !== engine.name.trim());
      const singleDisplay = singleAccountName
        ? !hasCustomEngineName
          ? {
              label: formatPluginEngineAccountLabel(engine, singleAccountName, [singleIdentity]),
              displayTitle: singleAccountName,
              displayContainer: containerName !== singleAccountName ? containerName : undefined,
              displayDetail: singleCustomLabel && singleIdentity && singleIdentity !== singleCustomLabel ? singleIdentity : undefined,
            }
          : {
              label: engine.name,
              displayTitle: engine.name,
              displayDetail: singleAccountName !== engine.name ? singleAccountName : undefined,
            }
        : { label: engine.name };
      return [
        {
          key: optionKey({ providerId: engine.providerId }),
          providerId: engine.providerId,
          ...singleDisplay,
          pool,
          pluginEngine: engine,
          usable: usableLocalPluginEngine(engine),
        },
        ...pausedAccountOptions,
      ];
    }),
    ...(devices ?? []).flatMap((device) => (catalogs.get(device.deviceId)?.providers ?? [])
      .filter((provider) => !provider.removed && provider.remoteInvocationEnabled !== false)
      .map((provider): SourceOption => {
        if (isProviderShareAgentDeviceId(device.deviceId)) {
          return {
            usable: usableProvider(provider),
            key: optionKey({ providerId: provider.id, agentDeviceId: device.deviceId }),
            providerId: provider.id, agentDeviceId: device.deviceId,
            retained: catalogs.get(device.deviceId)?.retained,
            visibility: catalogs.get(device.deviceId)?.modelVisibilityOverrides,
            label: device.name,
            provider,
          };
        }
        const poolKey = remoteAccountPoolKey({ deviceId: device.deviceId, providerId: provider.id });
        const remoteGroup = remoteGroups.get(poolKey);
        const memberPools = remoteGroup?.members.map(target => ({
          target,
          pool: target.deviceId === selfDeviceId ? poolViews[target.providerId] : remotePools.get(remoteAccountPoolKey(target)),
        }));
        const confirmedAccountCount = remoteGroup?.complete && memberPools
          ? remoteGroupAccountCount(memberPools) : undefined;
        return {
          usable: usableProvider(provider),
          key: optionKey({ providerId: provider.id, agentDeviceId: device.deviceId }),
          providerId: provider.id, agentDeviceId: device.deviceId,
          retained: catalogs.get(device.deviceId)?.retained,
          visibility: catalogs.get(device.deviceId)?.modelVisibilityOverrides,
          ...remoteProviderSourceDisplay(provider, device.name),
          provider,
          ...(remoteGroup ? {
            remoteGroup: remoteGroup.group,
            remoteGroupAccounts: memberPools?.flatMap(({ pool }) => pool?.accounts ?? []),
            confirmedAccountCount,
          } : { remotePool: remotePools.get(poolKey) }),
        };
      })),
    ...pluginDeviceList.flatMap((device) => {
      const listed = (remotePluginCatalogues.get(device.deviceId) ?? [])
        .filter((engine) => !!pluginEngineKeyFromProviderId(engine.providerId))
        .map((engine): SourceOption => ({
          usable: usableRemotePluginEngine(engine),
          key: optionKey({ providerId: engine.providerId, agentDeviceId: device.deviceId }),
          providerId: engine.providerId,
          agentDeviceId: device.deviceId,
          label: device.name ? `${engine.name} · ${device.name}` : engine.name,
          pluginEngine: engine,
        }));
      if (listed.length > 0 || !isProviderShareAgentDeviceId(device.deviceId)) return listed;
      const share = receivedShares.find((item) => providerShareAgentDeviceId(item.shareId) === device.deviceId);
      if (!share || !pluginEngineKeyFromProviderId(share.providerId)) return [];
      const baseName = share.providerLabel || share.providerId;
      return [{
        usable: false,
        key: optionKey({ providerId: share.providerId, agentDeviceId: device.deviceId }),
        providerId: share.providerId,
        agentDeviceId: device.deviceId,
        label: device.name ? `${baseName} · ${device.name}` : baseName,
      }];
    }),
  ], [providers, poolViews, remoteGroups, remotePools, selfDeviceId, keyChecks, localPluginEngines, devices, catalogs, pluginDeviceList, remotePluginCatalogues, receivedShares, t]);
  return { options, localProvidersLoaded: loading === false && !loadFailed && !error };
}

export interface StandaloneSharedPluginEngine extends StandaloneProvider {
  agentDeviceId: string;
  location: string;
  pluginEngine?: PluginEngineView;
}

export function useStandaloneSharedPluginEngines(config: ModelGroupsConfig, active = true): StandaloneSharedPluginEngine[] {
  const target = useModelGroupsTarget();
  const { pluginEngineDevices: sharedPluginEngineDevices = [] } = useProviderShareAgentDevices();
  const { received: receivedShares } = useRouteReceivedShares();
  const shareDeviceIds = useMemo(
    () => (target || !active ? [] : sharedPluginEngineDevices.map((device) => device.deviceId)),
    [target, active, sharedPluginEngineDevices],
  );
  const { catalogues, read } = useDevicesPluginEngines(shareDeviceIds, true);
  useEffect(() => {
    if (shareDeviceIds.length > 0) read();
  }, [shareDeviceIds, read]);

  return useMemo(() => {
    if (target || sharedPluginEngineDevices.length === 0) return [];
    const mergedKeys = new Set(
      (config.sourceRoutes ?? [])
        .filter((route) => !route.hidden)
        .flatMap((route) => route.sources
          .filter((source) => isMergedRouteSource(source) && !!source.agentDeviceId)
          .map((source) => optionKey(source))),
    );
    const out: StandaloneSharedPluginEngine[] = [];
    for (const device of sharedPluginEngineDevices) {
      const offered = (catalogues.get(device.deviceId) ?? [])
        .filter((engine) => !!pluginEngineKeyFromProviderId(engine.providerId) && usableRemotePluginEngine(engine));
      if (offered.length > 0) {
        for (const engine of offered) {
          if (mergedKeys.has(optionKey({ providerId: engine.providerId, agentDeviceId: device.deviceId }))) continue;
          out.push({
            providerId: engine.providerId,
            agentDeviceId: device.deviceId,
            name: engine.name,
            location: device.name,
            ...(engine.iconDataUrl ? { iconDataUrl: engine.iconDataUrl } : {}),
            pluginEngine: engine,
          });
        }
        continue;
      }
      const share = receivedShares.find((item) => providerShareAgentDeviceId(item.shareId) === device.deviceId);
      if (!share || !pluginEngineKeyFromProviderId(share.providerId)) continue;
      if (mergedKeys.has(optionKey({ providerId: share.providerId, agentDeviceId: device.deviceId }))) continue;
      out.push({
        providerId: share.providerId,
        agentDeviceId: device.deviceId,
        name: share.providerLabel || share.providerId,
        location: device.name,
      });
    }
    return out;
  }, [target, sharedPluginEngineDevices, catalogues, receivedShares, config.sourceRoutes]);
}

function SharedPluginEngineRow({ item }: { item: StandaloneSharedPluginEngine }) {
  const privacy = useRoutingPrivacy();
  const open = useProviderOpen({ providerId: item.providerId, agentDeviceId: item.agentDeviceId });
  return (
    <SettingsRow
      media
      data-auto-route={`shared-engine:${item.agentDeviceId}`}
      data-route-provider={item.providerId}
      data-settings-search-action="Opens a received shared plugin engine in Model providers"
      lead={
        <SettingsRowIcon>
          <PluginEngineIcon size={16} iconDataUrl={item.iconDataUrl} />
        </SettingsRowIcon>
      }
      title={privacy?.source(item) ?? item.name}
      hint={privacy ? undefined : item.location}
      {...(open ? { chevron: true, onClick: open } : {})}
    />
  );
}

export function ProviderAllocationRows({ config }: { config: ModelGroupsConfig }) {
  const { providers } = useRouteProviders();
  const engines = useRoutePluginEngines();
  const groups = useRouteProviderGroups();
  const standaloneSharedEngines = useStandaloneSharedPluginEngines(config);
  const members = new Set((config.sourceRoutes ?? [])
    .filter((route) => !route.hidden)
    .flatMap((route) => route.sources.filter((source) => isMergedRouteSource(source) && !source.agentDeviceId).map((source) => source.providerId)));
  return (
    <>
      {providers.filter(usableProvider).flatMap((provider) => {
        if (members.has(provider.id)) return [];
        const group = groups[provider.id];
        if (!group && !mayHaveAccounts(provider)) return [];
        return [<ProviderAllocationRow key={provider.id} providerId={provider.id} name={provider.name} lead={<ProviderLead provider={provider} />}
          group={group} pooled={mayHaveAccounts(provider)} />];
      })}
      {engines.filter((engine) => engine.accounts && !engine.suspended && !members.has(engine.providerId)).map((engine) => (
        <ProviderAllocationRow key={engine.providerId} providerId={engine.providerId} name={engine.name} group={undefined} pooled
          lead={<ProviderLead pluginEngine={engine} />} />
      ))}
      {standaloneSharedEngines.map((item) => (
        <SharedPluginEngineRow key={`${item.agentDeviceId}\u0000${item.providerId}`} item={item} />
      ))}
    </>
  );
}

function useMembersShow(options: readonly SourceOption[]): (child: ModelGroupRoute) => boolean {
  const version = useModelVisibilityVersion();
  return useCallback((child: ModelGroupRoute) => {
    void version;
    const optionAt = (providerId: string, agentDeviceId: string | null) =>
      options.find((item) => item.providerId === providerId && (item.agentDeviceId ?? null) === agentDeviceId && item.provider);
    const row = sourceRouteRowMember(child, (candidate) => {
      const provider = optionAt(candidate.providerId, candidate.agentDeviceId ?? null)?.provider;
      return provider ? { provider } : undefined;
    });
    return sourceRouteMembersShow(
      child,
      (candidate, agent) => optionAt(candidate.providerId, candidate.agentDeviceId ?? null)?.provider?.models?.[agent]?.find((item) => item.id === candidate.model),
      (member) => (member.agentDeviceId
        ? isDeviceModelVisible(optionAt(member.providerId, member.agentDeviceId)?.visibility, member.agent, member.providerId, member.model)
        : isModelEnabled(member.agent, member.providerId, member.model)),
      row?.agent,
    ) ?? true;
  }, [options, version]);
}

export function SourceRouteRow({ route, config, options, onOpen }: {
  route: ModelGroupSourceRoute; config: ModelGroupsConfig; options: readonly SourceOption[]; onOpen(): void;
}) {
  const { t } = useTranslation();
  const privacy = useRoutingPrivacy();
  const activeSources = route.sources.filter((source) => !source.off);
  const first = [...route.sources.filter(isMergedRouteSource), ...activeSources, ...route.sources]
    .map((source) => options.find((option) => option.key === optionKey(source)))
    .find(Boolean);
  const membersShow = useMembersShow(options);
  const models = config.routes.filter((item) => item.parent?.id === route.id && sourceRouteModelShown(route, item, membersShow(item))).length;
  return (
    <SettingsRow
      media
      data-source-route={route.id}
      lead={!privacy && first ? <ProviderLead provider={first.provider} pluginEngine={first.pluginEngine} /> : <SettingsRowIcon><Sparkles size={16} aria-hidden /></SettingsRowIcon>}
      title={privacy?.route(route.id) ?? route.name}
      tag={route.hidden ? t('modelGroups.auto.hiddenTag') : route.auto ? t('modelGroups.sources.autoTag') : undefined}
      hint={[
        t('modelGroups.sourceCount', { count: activeSources.length }),
        t('modelGroups.sources.models', { count: models }),
        t(`modelGroups.strategy.${route.strategy}.title`),
        route.reservePercent ? t('modelGroups.settings.reservePercent.summary', { percent: route.reservePercent }) : '',
      ].filter(Boolean).join(' · ')}
      className={route.hidden ? '[&>span:nth-child(-n+2)]:opacity-60' : undefined}
      chevron
      onClick={onOpen}
    />
  );
}

const ADD_NONE = '__none__';

export function WholeProviderAddRow({ options, taken, onAdd }: {
  options: readonly SourceOption[]; taken: readonly ModelGroupSource[]; onAdd(source: ModelGroupSource): void;
}) {
  const { t } = useTranslation();
  const addable = options.filter((option) => option.usable && !option.fallbackOnly && !taken.some((source) => optionKey(source) === option.key));
  if (addable.length === 0) return null;
  return (
    <SettingsRow
      title={t('modelGroups.sources.addWhole')}
      wrap
      trailing={
        <Select data-settings-search-action="Adds a whole provider as a source of this route" label={t('modelGroups.sources.addWhole')} value={ADD_NONE} width="sm"
          options={[{ value: ADD_NONE, label: t('modelGroups.sources.chooseProvider') }, ...addable.map((option) => ({ value: option.key, label: option.label }))]}
          onValueChange={(key) => {
            const option = addable.find((item) => item.key === key);
            if (option) {
              onAdd({
                providerId: option.providerId,
                ...(option.agentDeviceId ? { agentDeviceId: option.agentDeviceId } : {}),
                ...(option.accountId ? { accountId: option.accountId } : {}),
              });
            }
          }} />
      }
    />
  );
}

interface SourceRouteDetailProps {
  route: ModelGroupSourceRoute;
  config: ModelGroupsConfig;
  options: readonly SourceOption[];
  localProvidersLoaded?: boolean;
  taskRouteIndex?: ProviderTaskRouteIndex;
  save(change: (latest: ModelGroupsConfig) => ModelGroupsConfig, rowEdit?: ModelGroupSourceRowEdit): Promise<boolean>;
  onBack(): void;
  onSwitchToModel?: (fromKeyboard: boolean) => void;
  switchingKind?: boolean;
  focusType?: boolean;
}

export function SourceRouteDetail(props: SourceRouteDetailProps) {
  return props.taskRouteIndex
    ? <SourceRouteDetailWithTasks {...props} taskRouteIndex={props.taskRouteIndex} />
    : <SourceRouteDetailBody {...props} />;
}

function SourceRouteDetailWithTasks(props: SourceRouteDetailProps & { taskRouteIndex: ProviderTaskRouteIndex }) {
  const { options, taskRouteIndex } = props;
  const index = useMemo(() => {
    const remote = new Map(taskRouteIndex.remote);
    const remoteOptions = new Map<string, Map<string, Provider>>();
    const sourceLabels = new Map(taskRouteIndex.sourceLabels);
    for (const { key, label, agentDeviceId, provider } of options) {
      sourceLabels.set(key, label);
      if (!agentDeviceId || !provider) continue;
      let providers = remoteOptions.get(agentDeviceId);
      if (!providers) {
        providers = new Map(remote.get(agentDeviceId)?.providers.map(item => [item.id, item]));
        remoteOptions.set(agentDeviceId, providers);
      }
      providers.set(provider.id, provider);
    }
    for (const [deviceId, providers] of remoteOptions) remote.set(deviceId, { providers: [...providers.values()] });
    return { ...taskRouteIndex, sourceLabels, remote };
  }, [options, taskRouteIndex]);
  const { usages, total } = useRouteProviderTasks(props.route, index);
  return <SourceRouteDetailBody {...props} taskRouteIndex={index} tasksBySource={usages} routeTasks={total} />;
}

const EMPTY_PROVIDER_TASK_USAGE: ProviderTaskUsage = { rows: [], summary: providerTaskSummary([]) };
const FOLLOW_AUTO_EFFORT = '__follow_model__';

function SourceRouteProviderTasks({ name, usage, sourceGroups }: {
  name: string;
  usage?: ProviderTaskUsage;
  sourceGroups?: ReadonlyMap<string, string>;
}) {
  const { rootRef, usageStatus, dialog } = useProviderTaskHeader(usage ?? EMPTY_PROVIDER_TASK_USAGE, {
    providerName: name, routeScoped: true, sourceGroups,
  });
  return <span ref={rootRef} className="contents" data-route-tasks-total={sourceGroups ? true : undefined}>{usageStatus}{dialog}</span>;
}

function remoteSourceCountLabel(option: SourceOption | undefined, accounts: number, source: ModelGroupSource, t: ReturnType<typeof useTranslation>['t']) {
  if (option?.remoteGroup) {
    const computers = providerGroupDeviceCount(option.remoteGroup.members);
    const count = option.confirmedAccountCount ?? 0;
    return count > computers
      ? `${t('modelGroups.auto.computers', { count: computers })} · ${t('modelGroups.auto.accounts', { count })}`
      : t('modelGroups.auto.computers', { count: computers });
  }
  return accounts >= 2 && isSameAccountRemoteOpenAiSubscription(source.agentDeviceId, option?.provider)
    ? t('modelGroups.auto.accounts', { count: accounts }) : undefined;
}

function SourceRouteDetailBody({ route, config, options, localProvidersLoaded = false, taskRouteIndex, tasksBySource, routeTasks, save, onBack, onSwitchToModel, switchingKind = false, focusType = false }: SourceRouteDetailProps & {
  tasksBySource?: ReadonlyMap<string, ProviderTaskUsage>;
  routeTasks?: ProviderTaskUsage;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const localGroups = useRouteProviderGroups();
  const patchOwn = (patch: (current: ModelGroupSourceRoute) => ModelGroupSourceRoute) => save((latest) => ({
    ...latest, sourceRoutes: (latest.sourceRoutes ?? []).map((item) => (item.id === route.id ? patch(item) : item)),
  }));
  const setName = (name: string) => (route.auto
    ? save((latest) => ({ ...latest, autoName: { ...(latest.autoName ?? {}), [route.id]: name } }))
    : patchOwn((current) => ({ ...current, name })));
  const resetName = () => save((latest) => ({
    ...latest,
    autoName: Object.fromEntries(Object.entries(latest.autoName ?? {}).filter(([id]) => id !== route.id)),
  }));
  const setStrategy = (strategy: RouteStrategy) => (route.auto
    ? void save((latest) => ({ ...latest, autoStrategy: { ...(latest.autoStrategy ?? {}), [route.id]: strategy } }))
    : patchOwn((current) => ({ ...current, strategy })));
  const setEffort = (effort: ModelGroupEffort | undefined) => void save((latest) => {
    const rest = Object.fromEntries(Object.entries(latest.autoEffort ?? {}).filter(([id]) => id !== route.id));
    return { ...latest, autoEffort: effort !== undefined ? { ...rest, [route.id]: effort } : rest };
  });
  const autoEffortOptions = useMemo(
    () => [
      { value: FOLLOW_AUTO_EFFORT, label: t('modelGroups.settings.autoEffortFollow') },
      ...MODEL_GROUP_EFFORTS.map((value) => ({ value, label: t(`effortLevels.${value}`) })),
    ],
    [t],
  );
  const setAutoSwitch = (on: boolean) => (route.auto
    ? void save((latest) => {
      const rest = (latest.autoSwitchOff ?? []).filter((id) => id !== route.id);
      return { ...latest, autoSwitchOff: on ? rest : [...rest, route.id] };
    })
    : patchOwn((current) => {
      const { autoSwitch: _was, ...rest } = current;
      void _was;
      return on ? rest : { ...rest, autoSwitch: false as const };
    }));
  const needsProviderReserve = Boolean(route.auto) && options.length > 0 && route.sources.some((source) => {
    const option = options.find((item) => item.key === modelGroupSourceKey(source));
    return !source.agentDeviceId && option !== undefined && !option.pool && !option.pluginEngine && !option.provider?.subscriptionPool;
  });
  const setReservePercent = (reservePercent: number | undefined) => (route.auto
    ? save((latest) => {
      const rest = Object.fromEntries(Object.entries(latest.autoReservePercent ?? {}).filter(([id]) => id !== route.id));
      return { ...latest, autoReservePercent: reservePercent !== undefined ? { ...rest, [route.id]: reservePercent } : rest };
    })
    : patchOwn((current) => {
      const { reservePercent: _was, ...rest } = current;
      void _was;
      return reservePercent !== undefined ? { ...rest, reservePercent } : rest;
    }));
  const setHidden = (hidden: boolean) => void save((latest) => {
    const rest = (latest.hiddenAuto ?? []).filter((id) => id !== route.id);
    return { ...latest, hiddenAuto: hidden ? [...rest, route.id] : rest };
  });
  const remove = async () => {
    if (!await confirm({
      title: t('modelGroups.settings.deleteRouteConfirmTitle', { name: route.name }),
      description: t('modelGroups.settings.deleteMergedRouteConfirmDescription'),
      confirmText: t('modelGroups.settings.delete'),
      cancelText: t('modelGroups.settings.cancel'),
      confirmVariant: 'destructive',
    })) return;
    if (await save((latest) => ({ ...latest, sourceRoutes: (latest.sourceRoutes ?? []).filter((item) => item.id !== route.id) }))) onBack();
  };
  const everyModel = useMemo(() => config.routes.filter((item) => item.parent?.id === route.id), [config, route.id]);
  const membersShow = useMembersShow(options);
  const expanded = useMemo(() => everyModel.filter((item) => sourceRouteModelShown(route, item, membersShow(item))), [everyModel, route, membersShow]);
  const expandedCandidates = useMemo(() => expanded.flatMap((item) => item.candidates), [expanded]);
  const models = expanded.length;
  const setModelShown = (model: string, shown: boolean, memberShown: boolean) => save((latest) => {
    const current = route.auto
      ? latest.autoModelShown?.[route.id] ?? {}
      : (latest.sourceRoutes ?? []).find((item) => item.id === route.id)?.modelShown ?? {};
    const next = {
      ...Object.fromEntries(Object.entries(current).filter(([key]) => key !== model)),
      ...(shown === memberShown ? {} : { [model]: shown }),
    };
    return route.auto
      ? { ...latest, autoModelShown: { ...(latest.autoModelShown ?? {}), [route.id]: next } }
      : { ...latest, sourceRoutes: (latest.sourceRoutes ?? []).map((item) => (item.id === route.id ? { ...item, modelShown: next } : item)) };
  });
  const setExceptions = (next: ModelGroupException[]) => save((latest) => (route.auto
    ? { ...latest, autoExceptions: { ...(latest.autoExceptions ?? {}), [route.id]: next } }
    : { ...latest, sourceRoutes: (latest.sourceRoutes ?? []).map((item) => (item.id === route.id ? { ...item, exceptions: next } : item)) }));
  const setSources = (change: (sources: ModelGroupSource[]) => ModelGroupSource[], rowEdit?: ModelGroupSourceRowEdit) => save((latest) => {
    const current = (latest.sourceRoutes ?? []).find((item) => item.id === route.id)?.sources ?? route.sources;
    if (!route.auto) {
      return { ...latest, sourceRoutes: (latest.sourceRoutes ?? []).map((item) => (item.id === route.id ? { ...item, sources: change(item.sources) } : item)) };
    }
    const next = change(current);
    const shown = new Set(next.map(optionKey));
    const away = (latest.autoSources?.[route.id] ?? []).filter((item) => !shown.has(optionKey(item)));
    return { ...latest, autoSources: { ...(latest.autoSources ?? {}), [route.id]: [...next, ...away] } };
  }, route.auto ? undefined : rowEdit);
  const patchSource = (key: string, field: 'off' | 'weight' | 'tier' | 'allowCredits', patch: (source: ModelGroupSource) => ModelGroupSource) =>
    setSources((sources) => sources.map((item) => (optionKey(item) === key ? patch(item) : item)), { id: route.id, change: 'setting', key, field });
  const optionOf = (source: ModelGroupSource) => options.find((item) => item.key === optionKey(source))
    ?? (source.accountId ? options.find((item) => item.key === optionKey({ providerId: source.providerId })) : undefined);
  const sourceLabel = (source: ModelGroupSource) => optionOf(source)?.label ?? source.providerId;
  const sourceDisplayOf = (source: ModelGroupSource) => {
    const option = optionOf(source);
    const title = option?.displayTitle ?? sourceLabel(source);
    const container = option?.displayContainer;
    const detail = [
      container && container !== title && !sameSubscriptionBrand(container, route.name) ? container : undefined,
      option?.displayDetail,
    ].filter(Boolean).join(' · ');
    return { title, detail: detail || undefined };
  };
  const sourceGroups = routeTasks && new Map<string, string>([
    ...route.sources.map(source => [optionKey(source), sourceLabel(source)] as const),
    [OTHER_ROUTE_TASK_SOURCE, t('settings.providers.tasksInUse.otherRouteSources')],
  ]);
  const moveSource = (key: string, delta: number) => setSources((sources) => {
    const index = sources.findIndex((item) => optionKey(item) === key);
    const to = index + delta;
    if (index < 0 || to < 0 || to >= sources.length) return sources;
    const next = [...sources];
    const [item] = next.splice(index, 1);
    next.splice(to, 0, item!);
    return next;
  }, { id: route.id, change: 'order' });
  const hasSources = route.sources.length > 0;
  return (
    <SettingsPageScope>
      <div data-testid="model-groups-source-route" data-source-route={route.id} className="flex min-w-0 flex-col">
        <SettingsPageHeader
          title={
            <EditableRouteTitle
              key={route.id}
              value={route.name}
              label={t('modelGroups.settings.name')}
              hint={t('modelGroups.settings.nameHint')}
              onCommit={setName}
            />
          }
          adornment={sourceGroups && <SourceRouteProviderTasks name={route.name} usage={routeTasks} sourceGroups={sourceGroups} />}
          description={route.auto && !route.hidden ? t('modelGroups.sources.note') : undefined}
          action={route.auto && route.customName ? (
            <Button
              variant="secondary"
              tone="quiet"
              size="md"
              data-model-group-reset-name
              data-settings-search-action="Restores an automatic smart provider's default name"
              onClick={() => void resetName()}
              className="shrink-0 gap-1.5"
            >
              <RotateCcw size={14} aria-hidden="true" />
              <span>{t('settings.providers.menu.resetName')}</span>
            </Button>
          ) : !route.auto && onSwitchToModel && hasSources ? (
            <RouteTypeSelect
              value="provider"
              disabled={switchingKind}
              onSelect={(next, fromKeyboard) => { if (next === 'model') onSwitchToModel(fromKeyboard); }}
            />
          ) : undefined}
          onBack={onBack}
          backLabel={t('modelGroups.settings.back')}
        />
        {route.auto && (
          <SettingsSection className="mt-6">
            <SettingsCard>
              <SettingsRow
                title={t('modelGroups.auto.show')}
                hint={route.hidden ? t('modelGroups.auto.hiddenHint') : undefined}
                wrap
                trailing={<Switch data-settings-search-action="Shows or hides an automatic route in the model picker" checked={!route.hidden} aria-label={t('modelGroups.auto.show')} onCheckedChange={(shown) => setHidden(!shown)} />}
              />
            </SettingsCard>
          </SettingsSection>
        )}
        {(!route.auto || !route.hidden) && <div className="mt-6 flex min-w-0 flex-col gap-9">
          {!route.auto && onSwitchToModel && !hasSources && (
            <RouteTypeSection
              value="provider"
              disabled={switchingKind}
              focusSelected={focusType}
              onSelect={(next, fromKeyboard) => { if (next === 'model') onSwitchToModel(fromKeyboard); }}
            />
          )}
          <SettingsSection>
            <SettingsCard>
              <SettingsRow
                title={t('modelGroups.settings.pick')}
                hint={t(route.strategy === 'expiring' ? 'modelGroups.settings.tierHint' : `modelGroups.strategy.${route.strategy}.hint`)}
                wrap
                trailing={<StrategySelect label={t('modelGroups.settings.pick')} value={route.strategy}
                  strategies={MODEL_GROUP_STRATEGIES} onChange={setStrategy} />}
              />
              {route.auto && (
                <SettingsRow
                  title={t('modelGroups.settings.effort')}
                  hint={t('modelGroups.settings.effortHint')}
                  wrap
                  trailing={
                    <Select
                      data-settings-search-action="Sets the default reasoning effort for this automatic route"
                      label={t('modelGroups.settings.effort')}
                      value={route.effort ?? FOLLOW_AUTO_EFFORT}
                      options={autoEffortOptions}
                      width="sm"
                      onValueChange={(value) => setEffort(value === FOLLOW_AUTO_EFFORT ? undefined : value as ModelGroupEffort)}
                    />
                  }
                />
              )}
              <SettingsRow
                title={t('modelGroups.settings.autoSwitch.title')}
                hint={t('modelGroups.settings.autoSwitch.hint')}
                wrap
                trailing={<Switch data-settings-search-action="Turns automatic switching to the next source on or off for this route" checked={modelGroupAutoSwitchOn(route)} aria-label={t('modelGroups.settings.autoSwitch.title')} onCheckedChange={setAutoSwitch} />}
              />
              {(route.reservePercent !== undefined || needsProviderReserve) && (
                <ReservePercentRow key={route.id} value={route.reservePercent} moved={!needsProviderReserve} onChange={setReservePercent} />
              )}
            </SettingsCard>
          </SettingsSection>
          <SettingsSection
            title={t('modelGroups.settings.sources')}
            wrapHeader={modelGroupUsesAlignment(route.strategy)}
            action={<ModelGroupAlignment taskRouteIndex={taskRouteIndex} routeId={route.id} strategy={route.strategy} revision={route}
              sourceLabels={new Map(route.sources.map(source => [modelGroupSourceKey(source), sourceLabel(source)]))}
              sourceDisplay={new Map(route.sources.map(source => [modelGroupSourceKey(source), sourceDisplayOf(source)]))} />}
            description={route.strategy === 'weighted'
              ? `${t('modelGroups.sources.models', { count: models })} · ${t('modelGroups.settings.weightHint')}`
              : route.strategy === 'expiring'
                ? `${t('modelGroups.sources.models', { count: models })} · ${t('modelGroups.settings.sourceTierHint')}`
                : t('modelGroups.sources.models', { count: models })}
          >
            <SettingsCard>
              <SortableSettingsRows<ModelGroupSource>
                items={route.sources}
                getId={optionKey}
                nameOf={sourceLabel}
                onReorder={(keys) => setSources((sources) => orderByKeys(sources, optionKey, keys), { id: route.id, change: 'order' })}
                onMove={moveSource}
                renderRow={(source, index, handle) => {
                const key = optionKey(source);
                const option = optionOf(source);
                const label = sourceLabel(source);
                const { title: rowTitle, detail: rowDetailHint } = sourceDisplayOf(source);
                const tier = source.tier ?? DEFAULT_MODEL_GROUP_TIER;
                const reason = !source.off && wholeSourceStatus(options, source, t, localProvidersLoaded);
                const quota = sourceQuotaForDisplay(sourceDisplayQuotaStatus(options, source), reason, t);
                const accounts = Math.max(
                  option?.remotePool?.accounts.filter(account => !account.paused && !isUnusedDefaultAccount(account)).length ?? 0,
                  option?.provider?.subscriptionAccountKeys?.length ?? 0,
                );
                const remoteLabel = remoteSourceCountLabel(option, accounts, source, t);
                const poolUsesCredits = sourceUsesPoolCredits(options, source);
                const offHint = modelGroupUsesAlignment(route.strategy)
                  ? t('modelGroups.settings.sourceOffAlignmentHint') : !route.auto ? null
                  : route.sources.some((other) => optionKey(other) !== key && !other.off && !sourceQuotaStatus(options, other)?.blocked
                    && !wholeSourceStatus(options, other, t, localProvidersLoaded))
                    ? t('modelGroups.settings.sourceOffHint')
                    : t('modelGroups.settings.sourceOffHintNoAlternative');
                const local = option && !source.agentDeviceId ? option : undefined;
                const localGroup = local?.provider ? localGroups[local.provider.id] : undefined;
                const sameModels = source.sameModelsOnly
                  ? everyModel.filter((child) => child.candidates.some((candidate) => optionKey(candidate) === key)).map((child) => child.name)
                  : null;
                const sameHint = !sameModels ? null
                  : sameModels.length > 0 && sameModels.length <= 3
                    ? t('modelGroups.sources.sameModelsNamed', { models: sameModels.join(t('commonUi.listSeparator')) })
                    : t('modelGroups.sources.sameModelsCount', { count: sameModels.length });
                return (
                  <AllocationSummary providerId={source.providerId} group={source.accountId ? undefined : localGroup}
                    pooled={!source.accountId && (local?.provider ? mayHaveAccounts(local.provider) : !!local?.pluginEngine?.accounts)}>
                  {(summary) => (
                  <SettingsRow
                    media
                    data-source-route-member={index}
                    data-source-route-provider={!source.agentDeviceId ? source.providerId : undefined}
                    {...(source.agentDeviceId ? {} : { 'data-route-provider': source.providerId })}
                    lead={
                      <span className="flex items-center gap-3">
                        <OrderLead handle={handle} index={index} />
                        {option ? <ProviderLead provider={option.provider} pluginEngine={option.pluginEngine} /> : <SettingsRowIcon><Sparkles size={16} aria-hidden /></SettingsRowIcon>}
                      </span>
                    }
                    title={<ProviderLink source={source} name={rowTitle} ariaName={label} />}
                    hint={(() => {
                      const detail = [rowDetailHint, remoteLabel, sameHint, summary].filter(Boolean).join(' · ');
                      if (!quota && !poolUsesCredits) return sourceRowHint(detail, reason);
                      return <>
                        {sourceRowHint(detail, reason)}
                        {quota && <>
                          {(detail || reason) && ' · '}
                          <SourceCreditsControl status={{ ...quota, usingCredits: quota.usingCredits && !reason && !source.off }} checked={source.allowCredits === true}
                            onChange={(checked) => void patchSource(key, 'allowCredits', (item) => ({
                              ...item, allowCredits: checked ? true : undefined,
                            }))} />
                        </>}
                        {poolUsesCredits && <SourcePoolCreditsNote />}
                      </>;
                    })()}
                    {...(source.sameModelsOnly ? { 'data-source-route-same-models': sameModels?.length ?? 0 } : {})}
                    className={sourceRowClassName(source.off, !!reason || quota?.blocked === true)}
                    trailing={
                      <div className="flex shrink-0 items-center gap-1">
                        {tasksBySource && (
                          <SourceRouteProviderTasks name={rowTitle} usage={tasksBySource.get(key)} />
                        )}
                        {route.strategy === 'expiring' && (
                          <span className="mr-2 flex items-center" data-model-group-source-tier={tier}>
                            <TierSelect
                              value={tier}
                              label={t('modelGroups.settings.tierAria', { name: label })}
                              onChange={(next) => void patchSource(key, 'tier', (item) => ({ ...item, tier: next }))}
                            />
                          </span>
                        )}
                        {route.strategy === 'weighted' && (
                          <span className="mr-2 flex items-center">
                            <WeightInput
                              key={JSON.stringify([route.id, key])}
                              value={modelGroupWeight(source.weight)}
                              label={t('modelGroups.settings.weightAria', { name: label })}
                              onCommit={(weight) => patchSource(key, 'weight', (item) => {
                                const { weight: _weight, ...rest } = item;
                                void _weight;
                                return weight === 1 ? rest : { ...rest, weight };
                              })}
                            />
                          </span>
                        )}
                        {!route.auto && (
                          <RowIconButton label={t('modelGroups.sources.removeAria', { name: label })}
                            onClick={() => void setSources((sources) => sources.filter((item) => optionKey(item) !== key))}><X size={15} /></RowIconButton>
                        )}
                        <Tip text={offHint}>
                          <span className="ml-2 inline-flex">
                            <Switch
                              data-settings-search-action="Turns one source of this route on or off"
                              checked={!source.off}
                              aria-label={t('modelGroups.settings.useSource', { name: label })}
                              onCheckedChange={(on) => void patchSource(key, 'off', (item) => {
                                const { off: _off, ...rest } = item;
                                void _off;
                                return on ? rest : { ...rest, off: true };
                              })}
                            />
                          </span>
                        </Tip>
                      </div>
                    }
                  />
                  )}
                  </AllocationSummary>
                );
                }}
              />
              {route.sources.length === 0 && (
                <SettingsBlock className="text-13 leading-[1.5] text-[var(--text-secondary)]">{t('modelGroups.settings.sourcesEmptyMerged')}</SettingsBlock>
              )}
              {!route.auto && route.sources.length < MODEL_GROUP_LIMITS.candidates && (
                <WholeProviderAddRow options={options} taken={route.sources}
                  onAdd={(source) => patchOwn((current) => ({ ...current, sources: [...current.sources, source] }))} />
              )}
            </SettingsCard>
          </SettingsSection>
          {everyModel.some((item) => item.parent?.model) && (
            <SettingsSection title={t('modelGroups.sources.shownModels')} description={t('modelGroups.sources.shownModelsNote')}>
              <SettingsCard>
                {everyModel.flatMap((item) => {
                  const model = item.parent?.model;
                  if (!model) return [];
                  const memberShown = membersShow(item);
                  const shown = sourceRouteModelShown(route, item, memberShown);
                  return [
                    <SettingsRow
                      key={item.id}
                      data-source-route-model={model}
                      title={item.name}
                      data-member-hidden={memberShown ? undefined : ''}
                      hint={[
                        t('modelGroups.sourceCount', { count: item.candidates.filter((candidate) => !candidate.off).length }),
                        ...(memberShown ? [] : [t('modelGroups.sources.memberHidden')]),
                      ].join(' · ')}
                      className={cn(!shown && '[&>span:first-child]:opacity-60')}
                      trailing={
                        <Switch
                          data-settings-search-action="Shows or hides one model under this provider route in the model picker"
                          checked={shown}
                          aria-label={t('modelGroups.sources.showModel', { name: item.name })}
                          onCheckedChange={(on) => void setModelShown(model, on, memberShown)}
                        />
                      }
                    />,
                  ];
                })}
              </SettingsCard>
            </SettingsSection>
          )}
          {!!route.stoppedModels?.length && (
            <SettingsSection title={t('modelGroups.sources.stoppedModels')} description={t('modelGroups.sources.stoppedModelsNote')}>
              <SettingsCard>
                {route.stoppedModels.map((item) => (
                  <SettingsRow
                    key={item.model}
                    data-source-route-stopped-model={item.model}
                    title={item.name}
                    tag={t('modelGroups.sources.stoppedTag')}
                    className="[&>span:first-child]:opacity-60"
                  />
                ))}
              </SettingsCard>
            </SettingsSection>
          )}
          <ModelGroupRouteExceptions
            key={`exceptions:${route.id}`}
            route={{ id: route.id, name: route.name, strategy: route.strategy, candidates: [], ...(route.exceptions ? { exceptions: route.exceptions } : {}) }}
            routes={config.routes.filter((item) => !item.parent)}
            onChange={(next) => setExceptions(next)}
          />
          <ModelGroupRoutePreview key={`try:${route.id}`} resetKey={JSON.stringify(route)} routes={expanded} nameCandidates={expandedCandidates} />
          {!route.auto && (
            <SettingsSection>
              <SettingsCard>
                <SettingsRow danger title={t('modelGroups.settings.deleteRoute')} onClick={() => void remove()} />
              </SettingsCard>
            </SettingsSection>
          )}
        </div>}
      </div>
    </SettingsPageScope>
  );
}

export function ModelSettingsElsewhere({ onOpenBuddyDevice }: { onOpenBuddyDevice?(deviceId: string): void }) {
  const routed = useInRouterContext();
  return routed ? (
    <Suspense fallback={null}>
      <OtherModelSettings {...(onOpenBuddyDevice ? { onOpenBuddyDevice } : {})} />
    </Suspense>
  ) : null;
}
