import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSelectedSourceIconScheme } from '@/hooks/useSelectedSourceIconScheme';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { isCopilotUsageProvider } from '../../../shared/copilotUsage';
import { useProviderShareWeeklyQuota } from '@/features/provider-share/useProviderShareWeeklyQuota';
import { History, LayoutGrid, Share2, Sparkles, Star } from 'lucide-react';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { useTranslation } from 'react-i18next';
import type { GhostHarnessUsage } from '@cindy/plugin-protocol';
import {
  clampPluginQuotaPercent,
  pickPluginEngineQuotaPools,
  pickPluginEngineWeeklyQuota,
  type PluginEngineQuotaPool,
} from '@cindy/maker-shared/plugin-engine-quota';
import { subscriptionQuotaOverview } from '@cindy/maker-shared/subscription-selection';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { peekPluginEngineUsage, readPluginEngineUsage } from '@/hooks/pluginEngineUsage';
import { ModelPickerAccountBoundary, ModelPickerAccountProvider, useAccountPoolPreview, useModelPickerAccount, usePluginAccountPreview } from './ModelPickerAccount';
import { ModelPoolQuotaDetails, useModelPoolQuota, type ModelPoolQuota } from './ModelPoolQuota';
import { MixedBalanceDetails, mixedBalanceDescription, useMixedBalanceLookup } from './MixedBalance';
import { QUOTA_PIE_SIZE, QuotaLeftPie } from '@/components/status/MixedBalanceCard';
import { poolRecoveryTargetPercent, summarizePoolExpiring } from '@cindy/maker-shared/quota-pool-math';
import type { RouteBalance } from '@/features/model-groups/relationGraph';
import { useModelSourceNow } from './ModelSourceDetails';
import { formatPluginUsageCardWindowTitle, pluginEngineUsageBalances } from '../status/pluginEngineUsageAccount';

import type { ProviderView } from '@cindy/model-providers';

import { cn } from '@/lib/utils';
import { providerAccountLabel } from '@/lib/providerDisplayName';
import { stopWheelPropagation } from '@/lib/stopWheelPropagation';
import { Tip } from '@/components/ui/tooltip';

import {
  providerGroupUsageNote,
  useProviderWeeklyQuota,
  useProviderUsageSnapshots,
  useWeeklyQuotaFromSnapshots,
  zhipuPickerQuota,
  type ProviderGroupUsageOf,
  type ProviderUsageScope,
} from './useProviderWeeklyQuota';
import { formatQuotaResetCountdown, formatQuotaResetDuration } from '../status/usageCardModel';
import { formatCompactTimeUntilReset } from '@/lib/compactQuotaCountdown';
import { agentOptionOf } from './agentOptions';
import { ProviderRailMark } from './UnifiedFlyoutHost';
import { RemoteSourceMark } from '@/components/icons/RemoteSourceMark';
import {
  engineOfAgentKind,
  railItemDeviceId,
  railItemKey,
  type DeviceModelGroupsRailTab,
  type PluginEngineRailTab,
  type UnifiedRailFilter,
  type UnifiedRailItem,
} from './unifiedModelSelection';
import { QUOTA_FILL_COLOR_CLASSES, quotaSeverity } from '../status/QuotaBar';
import { RouteSourceMark } from '@/components/icons/RouteSourceMark';
import { isSourceRouteProviderId } from '@/features/model-groups/sourceRouteProviders';
import { OWN_ROUTES_PROVIDER_ID } from '../../../shared/auxiliaryModelSettings';

export function UnifiedModelRail({
  items,
  active,
  onSelect,
  providers,
  providerLabel,
  interactionDisabled = false,
  providerUsage = null,
  providerGroupUsage,
  remoteSources,
  pluginEngineTabs,
  modelGroupDeviceTabs,
  routeUsageMember,
  blockedNoteOf,
}: {
  blockedNoteOf?: (item: UnifiedRailItem) => string | undefined;
  routeUsageMember?: (providerId: string) => { provider: ProviderView; agentDeviceId: string | null } | null;
  pluginEngineTabs?: readonly PluginEngineRailTab[];
  modelGroupDeviceTabs?: readonly DeviceModelGroupsRailTab[];
  items: readonly UnifiedRailItem[];
  active: UnifiedRailFilter;
  onSelect: (item: UnifiedRailItem) => void;
  providers: readonly ProviderView[];
  providerLabel: (providerId: string) => string;
  interactionDisabled?: boolean;
  providerUsage?: ProviderUsageScope | null;
  providerGroupUsage?: ProviderGroupUsageOf;
  remoteSources?: {
    localProviders: readonly ProviderView[];
    localUsageDeviceId?: string | null;
    localProviderLabel: (providerId: string) => string;
    providersOf: (deviceId: string) => readonly ProviderView[];
    labelOf: (deviceId: string, providerId: string) => string;
  };
}) {
  const { t } = useTranslation();
  const mixedOf = useMixedBalanceLookup();
  const activeKey = railItemKey(active);
  return (
    <div
      className="flex min-h-0 w-12 shrink-0 flex-col items-center gap-0.5 overflow-x-hidden overflow-y-auto scrollbar-hide border-r border-[var(--model-dropdown-border)] px-1.5 py-2"
      onWheel={stopWheelPropagation}
    >
      {items.map((item, index) => {
        const key = railItemKey(item);
        const isActive = activeKey === key;
        const previous = index > 0 ? items[index - 1] : undefined;
        const itemDeviceId = railItemDeviceId(item);
        const routeItem = (candidate: UnifiedRailItem | undefined) => !!candidate && (
          (candidate.kind === 'model-groups' && !candidate.deviceId)
          || (candidate.kind === 'provider' && isSourceRouteProviderId(candidate.providerId)));
        const separatorBefore =
          (item.kind === 'all' && previous !== undefined) ||
          (itemDeviceId !== null && (!previous || railItemDeviceId(previous) !== itemDeviceId)) ||
          (itemDeviceId === null && routeItem(previous) && !routeItem(item));
        const engineTab = item.kind === 'plugin-engine'
          ? pluginEngineTabs?.find((tab) => tab.providerId === item.providerId && (tab.deviceId ?? null) === (item.deviceId ?? null))
          : undefined;
        const engineOption =
          item.kind === 'engine' ? agentOptionOf(engineOfAgentKind(item.agent)) : null;
        const railProviders =
          item.kind === 'remote-provider'
            ? (remoteSources?.providersOf(item.deviceId) ?? [])
            : (remoteSources?.localProviders ?? providers);
        const provider =
          item.kind === 'provider' || item.kind === 'remote-provider'
            ? railProviders.find((entry) => entry.id === item.providerId)
            : undefined;
        const usageDeviceId =
          item.kind === 'remote-provider'
            ? item.deviceId
            : item.kind === 'plugin-engine' && item.deviceId
              ? item.deviceId
              : remoteSources
                ? (remoteSources.localUsageDeviceId ?? null)
                : (providerUsage?.deviceId ?? null);
        const pluginEngineQuotaTarget =
          item.kind === 'plugin-engine' &&
          !isSourceRouteProviderId(item.providerId) &&
          providerUsage !== null &&
          engineTab?.reportsUsage &&
          engineTab.key &&
          !isProviderShareAgentDeviceId(usageDeviceId)
            ? { key: engineTab.key, deviceId: usageDeviceId, providerId: item.providerId, accountPool: !!engineTab.accountPool }
            : undefined;
        const groupUsage =
          provider && (item.kind === 'provider' || item.kind === 'remote-provider')
            ? (providerGroupUsage?.(
                item.kind === 'remote-provider' ? item.deviceId : null,
                item.providerId,
              ) ?? null)
            : null;
        const usageProvider = groupUsage
          ? groupUsage.kind === 'running'
            ? groupUsage.usage?.provider
            : undefined
          : provider;
        const accountIdentity =
          usageProvider?.openAiAccount?.identity?.trim() ||
          usageProvider?.subscriptionAccount?.identity?.trim();
        const groupNote = groupUsage ? providerGroupUsageNote(groupUsage, t) : undefined;
        const isSourceRoute = item.kind === 'provider' && isSourceRouteProviderId(item.providerId);
        const routeMember = isSourceRoute
          ? routeUsageMember?.(item.providerId) ?? null : null;
        const routeMemberShare = routeMember && isProviderShareAgentDeviceId(routeMember.agentDeviceId) ? routeMember.agentDeviceId : null;
        const mixed = providerUsage !== null && (item.kind === 'provider' || (item.kind === 'plugin-engine' && !item.deviceId))
          ? mixedOf(item.providerId) : null;
        const routeMemberName = routeMember
          ? (routeMember.agentDeviceId ? remoteSources?.labelOf(routeMember.agentDeviceId, routeMember.provider.id) : undefined)
            ?? routeMember.provider.name
          : null;
        const blockedNote = blockedNoteOf?.(item);
        const label =
          item.kind === 'recent'
            ? t('newChat.modelSelector.unified.railRecent')
            : item.kind === 'favorites'
              ? t('newChat.modelSelector.unified.railFavorites')
              : item.kind === 'engine'
                ? t('newChat.modelSelector.unified.railSameEngine', {
                    agent: engineOption?.label ?? '',
                  })
                : item.kind === 'all'
                  ? t('newChat.modelSelector.unified.railAll')
                  : item.kind === 'model-groups' && item.deviceId
                    ? t('modelGroups.picker.deviceTitle', {
                        device: modelGroupDeviceTabs?.find((tab) => tab.deviceId === item.deviceId)?.name ?? '',
                      })
                  : item.kind === 'model-groups'
                    ? t('modelGroups.title')
                  : item.kind === 'plugin-engine'
                    ? (engineTab?.name ?? t('newChat.pluginEngines.genericName'))
                  : item.kind === 'remote-provider'
                    ? (remoteSources?.labelOf(item.deviceId, item.providerId) ?? item.providerId)
                    : (remoteSources?.localProviderLabel ?? providerLabel)(item.providerId);
        const railMark = item.kind === 'recent' ? (
                <History size={16} />
              ) : item.kind === 'favorites' ? (
                <Star size={16} fill={isActive ? 'currentColor' : 'none'} />
              ) : item.kind === 'engine' && engineOption ? (
                <engineOption.Mark size={14} className="shrink-0" />
              ) : item.kind === 'all' ? (
                <LayoutGrid size={16} />
              ) : item.kind === 'model-groups' && item.deviceId ? (
                <RemoteSourceMark markSize={16}>
                  <Sparkles size={16} />
                </RemoteSourceMark>
              ) : item.kind === 'model-groups' ? (
                <Sparkles size={16} />
              ) : item.kind === 'plugin-engine' && item.deviceId ? (
                <RemoteSourceMark markSize={16}>
                  <PluginEngineIcon size={16} iconDataUrl={engineTab?.iconDataUrl} className="" />
                </RemoteSourceMark>
              ) : item.kind === 'plugin-engine' && isSourceRouteProviderId(item.providerId) ? (
                <RouteSourceMark markSize={16}>
                  <PluginEngineIcon size={16} iconDataUrl={engineTab?.iconDataUrl} className="" />
                </RouteSourceMark>
              ) : item.kind === 'plugin-engine' ? (
                <PluginEngineIcon
                  size={16}
                  iconDataUrl={engineTab?.iconDataUrl}
                  className=""
                />
              ) : item.kind === 'provider' && item.providerId === OWN_ROUTES_PROVIDER_ID ? (
                <Sparkles size={16} />
              ) : item.kind === 'provider' && isSourceRouteProviderId(item.providerId) ? (
                <RouteSourceMark markSize={16}>
                  <ProviderRailMark providerId={item.providerId} providers={railProviders} />
                </RouteSourceMark>
              ) : item.kind === 'provider' ? (
                <ProviderRailMark providerId={item.providerId} providers={railProviders} />
              ) : item.kind === 'remote-provider' ? (
                !item.providerId && isProviderShareAgentDeviceId(item.deviceId) ? <Share2 size={16} /> : (
                  <RemoteSourceMark>
                    <ProviderRailMark providerId={item.providerId} providers={railProviders} />
                  </RemoteSourceMark>
                )
              ) : null;
        return (
          <div key={key} className="contents">
            {separatorBefore && (
              <div
                aria-hidden
                className="my-[3px] w-[22px] border-t border-[var(--model-dropdown-border)]"
              />
            )}
            {mixed ? (
              <RailButtonView
                label={label}
                selectedUpload={isActive && !!provider?.customIcon}
                isActive={isActive}
                itemKey={key}
                onClick={() => onSelect(item)}
                disabled={interactionDisabled}
                usageDeviceId={usageDeviceId}
                mixed={mixed}
              >
                {railMark}
              </RailButtonView>
            ) : (
            <RailButton
              shareDeviceId={
                routeMember
                  ? routeMemberShare
                  : (item.kind === 'provider' || item.kind === 'remote-provider') &&
                      isProviderShareAgentDeviceId(usageDeviceId)
                    ? usageDeviceId
                    : null
              }
              label={label}
              customProviderName={provider?.customName}
              accountIdentity={isSourceRoute ? undefined : accountIdentity}
              {...(blockedNote
                ? { groupNote: blockedNote, blocked: true }
                : routeMemberName
                ? { groupNote: t('modelGroups.picker.quotaOf', { name: routeMemberName }) }
                : groupNote ? { groupNote } : {})}
              selectedUpload={isActive && !!provider?.customIcon}
              isActive={isActive}
              itemKey={key}
              onClick={() => onSelect(item)}
              disabled={interactionDisabled}
              provider={providerUsage ? (isSourceRoute ? (routeMember && !routeMemberShare ? routeMember.provider : undefined) : usageProvider) : undefined}
              routeQuota={isSourceRoute}
              pluginEngine={pluginEngineQuotaTarget}
              usageDeviceId={
                routeMember
                  ? routeMember.agentDeviceId ?? usageDeviceId
                  : groupUsage?.kind === 'running' && groupUsage.usage
                    ? groupUsage.usage.scope.deviceId
                    : usageDeviceId
              }
            >
              {railMark}
            </RailButton>
            )}
          </div>
        );
      })}
    </div>
  );
}

interface RailButtonProps {
  label: string;
  customProviderName?: boolean;
  accountIdentity?: string;
  groupNote?: string;
  blocked?: boolean;
  selectedUpload: boolean;
  isActive: boolean;
  itemKey: string;
  onClick: () => void;
  disabled: boolean;
  provider?: ProviderView;
  routeQuota?: boolean;
  pluginEngine?: { key: string; deviceId: string | null; providerId: string; accountPool: boolean };
  usageDeviceId: string | null;
  shareDeviceId?: string | null;
  children: ReactNode;
}

function RailButton(props: RailButtonProps) {
  if (props.shareDeviceId) {
    return <SharedProviderQuotaButton {...props} shareDeviceId={props.shareDeviceId} />;
  }
  if (props.pluginEngine) {
    return <PluginEngineQuotaButton {...props} pluginEngine={props.pluginEngine} />;
  }
  if (props.provider && props.groupNote)
    return <ProviderQuotaButton {...props} provider={props.provider} />;
  return props.provider ? (
    <ModelPickerAccountBoundary
      providerId={props.provider.auth?.method === 'oauth' ? props.provider.id : ''}
      subscriptionPool={!!props.provider.subscriptionPool || !!props.provider.subscriptionAccountPool}
      deviceId={props.usageDeviceId}
    >
      <ProviderQuotaButton {...props} provider={props.provider} />
    </ModelPickerAccountBoundary>
  ) : (
    <RailButtonView {...props} />
  );
}

function PluginEngineQuotaButton(props: RailButtonProps & { pluginEngine: NonNullable<RailButtonProps['pluginEngine']> }) {
  const selfDeviceId = useOptionalAuthDeviceId();
  const deviceId = props.pluginEngine.deviceId === selfDeviceId ? null : props.pluginEngine.deviceId;
  const shared = usePluginAccountPreview(props.pluginEngine.providerId, deviceId);
  if (!props.pluginEngine.accountPool || shared !== undefined) return <PluginEngineQuotaButtonContent {...props} sharedAccount={shared} />;
  return <ModelPickerAccountProvider enabled deviceId={deviceId} providerIds={[props.pluginEngine.providerId]}>
    <PluginEngineQuotaButtonContent {...props} />
  </ModelPickerAccountProvider>;
}

export const PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS = 8_000;

function PluginEngineQuotaButtonContent(props: RailButtonProps & { pluginEngine: NonNullable<RailButtonProps['pluginEngine']>; sharedAccount?: ReturnType<typeof usePluginAccountPreview> }) {
  const { t, i18n } = useTranslation();
  const selfDeviceId = useOptionalAuthDeviceId();
  const usageDeviceId = props.pluginEngine.deviceId && props.pluginEngine.deviceId === selfDeviceId
    ? null
    : props.pluginEngine.deviceId;
  const ownerForPeek = getDataOwnerGeneration();
  const targetKey = `${ownerForPeek.dataOwnerId ?? ''}:${ownerForPeek.generation}:${usageDeviceId ?? ''}:${props.pluginEngine.key}`;
  const localAccount = useAccountPoolPreview(props.pluginEngine.providerId, usageDeviceId);
  const account = props.sharedAccount === undefined ? localAccount : props.sharedAccount;
  const [reading, setReading] = useState<{ targetKey: string; usage: GhostHarnessUsage } | null>(() => {
    const cached = peekPluginEngineUsage(ownerForPeek, usageDeviceId, props.pluginEngine.key);
    return cached ? { targetKey, usage: cached } : null;
  });
  const contextNow = useModelSourceNow();
  const now = contextNow || Date.now();
  useEffect(() => {
    if (props.pluginEngine.accountPool && account) return;
    const owner = getDataOwnerGeneration();
    let active = true;
    void readPluginEngineUsage(owner, usageDeviceId, props.pluginEngine.key).result.then((usage) => {
      if (!active || !isDataOwnerGenerationCurrent(owner)) return;
      setReading(usage ? { targetKey, usage } : null);
    });
    return () => { active = false; };
  }, [usageDeviceId, props.pluginEngine.key, props.pluginEngine.accountPool, account, targetKey]);
  const members = account?.members;
  const usage = props.pluginEngine.accountPool && account
    ? (members ? (members.length === 1 ? members[0].usage?.plugin ?? null : null) : account.usage?.plugin ?? null)
    : reading?.targetKey === targetKey
      ? reading.usage
      : peekPluginEngineUsage(ownerForPeek, usageDeviceId, props.pluginEngine.key);
  const pools = pickPluginEngineQuotaPools(usage, now);
  const availablePools = pools ? pools.filter((pool) => !pool.overview.limited) : null;
  const initialPool = pools
    ? (availablePools && availablePools.length > 0 ? availablePools : pools).reduce((lowest, pool) =>
        pool.remaining < lowest.remaining ? pool : lowest,
      )
    : null;
  const initialPoolIndex = initialPool && pools ? Math.max(0, pools.indexOf(initialPool)) : 0;
  const poolCount = pools?.length ?? 0;
  const rotationKey = poolCount > 1 ? `${targetKey}\0${pools!.map((pool) => pool.id).join('\0')}` : '';
  const initialPoolIndexRef = useRef(initialPoolIndex);
  useEffect(() => {
    initialPoolIndexRef.current = initialPoolIndex;
  });
  const [poolRotation, setPoolRotation] = useState<{ key: string; index: number } | null>(null);
  useEffect(() => {
    if (!rotationKey || poolCount <= 1) {
      setPoolRotation(null);
      return;
    }
    const startIndex = initialPoolIndexRef.current % poolCount;
    setPoolRotation((prev) => (prev?.key === rotationKey ? prev : { key: rotationKey, index: startIndex }));
    const timer = setInterval(() => {
      setPoolRotation((prev) => {
        const currentIndex = prev?.key === rotationKey ? prev.index : startIndex;
        return { key: rotationKey, index: (currentIndex + 1) % poolCount };
      });
    }, PLUGIN_RAIL_POOL_ROTATE_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [rotationKey, poolCount]);

  const activePool = pools && pools.length > 0
    ? (poolCount > 1 && poolRotation?.key === rotationKey
        ? pools[poolRotation.index % poolCount]!
        : pools[initialPoolIndex]!)
    : null;
  const barPool = activePool;
  const shortLowPool = availablePools
    ?.filter((pool) => pool.overview.shortLow && pool.overview.shortWindow)
    .reduce<PluginEngineQuotaPool | null>(
      (lowest, pool) => (!lowest || pool.remaining < lowest.remaining ? pool : lowest),
      null,
    ) ?? null;
  const overview = barPool ? barPool.overview : pickPluginEngineWeeklyQuota(usage, now);
  const balances = usage ? pluginEngineUsageBalances(usage, i18n.language, t) : [];
  const primaryResetsAtSec =
    overview.primary && typeof overview.primary.resetsAt === 'number' && overview.primary.resetsAt > 0
      ? overview.primary.resetsAt / 1000
      : null;
  const weeklyRemaining = overview.primary ? Math.round(overview.primary.remainingPercent) : null;
  const pluginShortThrottled =
    weeklyRemaining !== null && weeklyRemaining > 0
    && overview.shortWindow !== null && overview.shortWindow.remainingPercent <= 0;
  const quota = overview.primary
    ? pluginShortThrottled
      ? {
          usedPercent: 100,
          resetsAt:
            typeof overview.shortWindow?.resetsAt === 'number' && overview.shortWindow.resetsAt > 0
              ? overview.shortWindow.resetsAt / 1000
              : primaryResetsAtSec,
          cycleRemaining: weeklyRemaining,
          shortThrottled: true,
        }
      : { usedPercent: 100 - overview.primary.remainingPercent, resetsAt: primaryResetsAtSec }
    : null;
  const subOverview = weeklyRemaining !== null
    ? subscriptionQuotaOverview([{ remaining: weeklyRemaining, resetsAt: primaryResetsAtSec }], now)
    : null;
  const allPoolsLimited = pools ? availablePools?.length === 0 : overview.limited;
  const earliestPoolRecoveryMs = pools && allPoolsLimited
    ? pools.reduce<number | null>((earliest, pool) => {
        const candidate = pool.overview.recoveryResetsAt;
        if (typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate <= now) {
          return earliest;
        }
        return earliest === null || candidate < earliest ? candidate : earliest;
      }, null)
    : null;
  const earliestRecoveryPool = pools && allPoolsLimited && earliestPoolRecoveryMs !== null
    ? pools.find((pool) => pool.overview.recoveryResetsAt === earliestPoolRecoveryMs) ?? barPool
    : null;
  const recoveryMs = pools && allPoolsLimited ? earliestPoolRecoveryMs : overview.recoveryResetsAt;
  const recoverySec = recoveryMs !== null ? recoveryMs / 1000 : null;
  const pluginWarning = allPoolsLimited
    ? {
        kind: 'limited' as const,
        label: (earliestRecoveryPool ? `${earliestRecoveryPool.label} · ` : '') + (recoverySec
          ? t('subscriptionAccounts.quotaRecoverIn', { duration: formatQuotaResetDuration(recoverySec, now, t) })
          : t('subscriptionAccounts.quotaExhausted')),
      }
    : shortLowPool && shortLowPool.overview.shortWindow
      ? {
          kind: 'low' as const,
          label: `${shortLowPool.label} · ${t('subscriptionAccounts.quotaFiveHourRemaining', { percent: Math.round(shortLowPool.overview.shortWindow.remainingPercent) })}`,
        }
      : !pools && overview.shortLow && overview.shortWindow
        ? {
            kind: 'low' as const,
            label: t('subscriptionAccounts.quotaFiveHourRemaining', { percent: Math.round(overview.shortWindow.remainingPercent) }),
          }
        : null;
  const tooltipWindows = pools ? pools.flatMap((pool) => pool.overview.liveWindows) : overview.liveWindows;
  const pluginTooltipLines = [
    ...tooltipWindows.map((row) =>
      [
        formatPluginUsageCardWindowTitle(row, t),
        row.remainingPercent <= 0
          ? t('quotaCard.exhausted')
          : t('quotaCard.remainingPercent', { percent: Math.round(clampPluginQuotaPercent(row.remainingPercent)) }),
        row.resetsAt ? formatQuotaResetCountdown(row.resetsAt / 1000, now, t) : null,
      ]
        .filter(Boolean)
        .join(' · '),
    ),
    ...balances,
  ];
  const pluginActivePool = activePool && poolCount > 1
    ? { id: activePool.id, label: activePool.label, remaining: activePool.remaining }
    : null;
  return (
    <RailButtonView
      {...props}
      quota={quota}
      pluginActivePool={pluginActivePool}
      pluginWarning={pluginWarning}
      pluginResetSoon={!!subOverview?.resetSoonCount}
      pluginTooltipLines={pluginTooltipLines.length > 0 ? pluginTooltipLines : undefined}
    />
  );
}

function SharedProviderQuotaButton(props: RailButtonProps & { shareDeviceId: string }) {
  const quota = useProviderShareWeeklyQuota(props.shareDeviceId);
  return <RailButtonView {...props} quota={quota} />;
}

function ProviderQuotaButton(props: RailButtonProps & { provider: ProviderView }) {
  const { t } = useTranslation();
  const pickerAccount = useModelPickerAccount(props.provider.id, props.usageDeviceId);
  const usage = useProviderUsageSnapshots(props.provider, { deviceId: props.usageDeviceId ?? null }, {
    allowBailianPersonal: !props.routeQuota,
  });
  const ownQuota = useWeeklyQuotaFromSnapshots(usage);
  const mixedCopilotRoutes = usage.source === 'copilot' && Object.entries(props.provider.routing).some(([agent, route]) =>
    !!route?.upstream && !route.disabled && !isCopilotUsageProvider(props.provider, agent as keyof ProviderView['routing']));
  const quota = mixedCopilotRoutes ? null : ownQuota;
  const pool = useModelPoolQuota(props.provider.id, props.usageDeviceId, usage);
  const identity = pool?.isPool
    ? t('providerGroup.member.accountCount', { count: pool.members.length })
    : pool && pickerAccount ? pool.members[0].identity
    : pickerAccount
      ? pickerAccount.identity
      : props.accountIdentity;
  const displayedQuota = pool
    ? pool.average === null
      ? null
      : {
          usedPercent: 100 - pool.average,
          resetsAt: pool.isPool ? null : pool.members[0]?.resetsAt ?? null,
          cycleRemaining: pool.shortThrottled ? pool.cycleRemaining : null,
          shortThrottled: pool.shortThrottled,
        }
    : quota;
  const zhipuPlanLabel = !pool && usage.source === 'zhipu-coding-plan'
    ? quota?.zhipuPlan?.plan ?? zhipuPickerQuota(usage.zhipuCodingPlan).plan
    : null;
  return <RailButtonView {...props} accountIdentity={identity} quota={displayedQuota} pool={pool} zhipuPlanLabel={zhipuPlanLabel} />;
}

function RailButtonView({
  label,
  customProviderName,
  accountIdentity,
  groupNote,
  blocked = false,
  isActive,
  itemKey,
  onClick,
  disabled,
  children,
  selectedUpload,
  quota: ownQuota,
  zhipuPlanLabel,
  pool,
  pluginActivePool,
  pluginWarning,
  pluginResetSoon = false,
  pluginTooltipLines,
  mixed,
}: RailButtonProps & {
  quota?: ReturnType<typeof useProviderWeeklyQuota>;
  zhipuPlanLabel?: string | null;
  pool?: ModelPoolQuota | null;
  pluginActivePool?: { id: string; label: string; remaining: number } | null;
  pluginWarning?: { kind: 'limited' | 'low'; label: string } | null;
  pluginResetSoon?: boolean;
  pluginTooltipLines?: string[];
  mixed?: RouteBalance;
}) {
  const { t } = useTranslation();
  const mark = useSelectedSourceIconScheme(selectedUpload);
  const nowMs = pool?.now ?? Date.now();
  const quota = mixed?.left != null ? { usedPercent: 100 - mixed.left, resetsAt: null } : ownQuota;
  const remaining = quota ? Math.round(100 - quota.usedPercent) : null;
  const cycleRemaining =
    mixed?.left != null
      ? poolRecoveryTargetPercent(mixed.pool, nowMs)
      : pool?.weightedPool
        ? poolRecoveryTargetPercent(pool.weightedPool, nowMs)
        : ownQuota?.shortThrottled && ownQuota.cycleRemaining != null
          ? ownQuota.cycleRemaining
          : null;
  const showDualLayer = cycleRemaining !== null && remaining !== null && cycleRemaining > remaining + 1;
  const isShortThrottled =
    mixed?.left != null
      ? mixed.pool?.shortThrottled === true
      : pool?.shortThrottled === true || ownQuota?.shortThrottled === true;
  const quotaLabelKey = mixed?.left == null && ownQuota?.monthly
    ? 'quotaCard.monthlyLabel'
    : ownQuota?.planAllowance && mixed?.left == null ? 'providerAccountUsage.stepFunPlan.allowance' : 'quotaCard.weeklyLabel';
  const quotaLabel = pool?.hasAccountDetails
    ? pool.label
    : remaining === null
      ? null
      : showDualLayer && isShortThrottled
        ? `${pluginActivePool ? `${pluginActivePool.label} · ` : ''}${t('quotaCard.remainingPercent', { percent: remaining })} · ${t('modelGroups.balance.cycleRemaining', { percent: cycleRemaining })}`
        : `${pluginActivePool ? pluginActivePool.label : t(mixed?.left == null ? ownQuota?.labelKey ?? quotaLabelKey : quotaLabelKey)} · ${t('quotaCard.remainingPercent', { percent: remaining })}`;
  const reset = formatQuotaResetCountdown(quota?.resetsAt, nowMs, t);
  const zhipuWindows = mixed?.left == null ? ownQuota?.zhipuPlan?.windows : undefined;
  const showZhipuPlan = mixed?.left == null && (zhipuPlanLabel || zhipuWindows?.length);
  const zhipuLines = zhipuWindows?.map(window => [
    t(window.labelKey),
    t('quotaCard.remainingPercent', { percent: Math.round(100 - window.usedPercent) }),
    formatCompactTimeUntilReset(window.resetsAt, nowMs, t, window.windowMinutes),
  ].filter(Boolean).join(' · '));
  const displayLabel = groupNote ? label : providerAccountLabel(label, accountIdentity, t, customProviderName);
  const note = groupNote ? providerAccountLabel(groupNote, accountIdentity, t) : null;
  const accountLines = pool?.hasAccountDetails ? pool.members.map((member) =>
    [
      member.identity,
      member.remaining === null
        ? '—'
        : member.cycleRemaining !== null && member.cycleRemaining > member.remaining + 1
          ? `${t('quotaCard.remainingPercent', { percent: member.remaining })} · ${t('modelGroups.balance.cycleRemaining', { percent: member.cycleRemaining })}`
          : `${t('quotaCard.weeklyLabel')} · ${t('quotaCard.remainingPercent', { percent: member.remaining })}`,
      member.fiveHourLabel,
      member.recovery,
      member.resetSoon && member.cycleReset
        ? `${t('subscriptionAccounts.quotaResetSoon')} · ${member.cycleReset}`
        : member.reset,
    ]
      .filter(Boolean)
      .join(' · '),
  ) : undefined;
  const mixedExpiringLeft = mixed ? (summarizePoolExpiring(mixed.resetSoon, mixed.pool)?.poolPercent ?? null) : null;
  const warning = mixed ? null : pool?.warning ?? pluginWarning ?? null;
  const resetSoonCount = mixed ? mixed.resetSoon.length : pool?.resetSoonCount ?? (pluginResetSoon ? 1 : 0);
  const warningText = pool?.warningLabel ?? pluginWarning?.label ?? null;
  const description = mixed
    ? mixedBalanceDescription(mixed, t)
    : [note, ...(showZhipuPlan ? [zhipuPlanLabel, ...(zhipuLines ?? [])] : [quotaLabel]), ...(!pool?.hasAccountDetails ? [warningText] : []), ...(accountLines ?? []), ...(pluginTooltipLines ?? [])].filter(Boolean).join(' · ');
  const tooltip = mixed ? (
    <MixedBalanceDetails balance={mixed} title={displayLabel} />
  ) : pool && (pool.hasAccountDetails || pool.warning) ? (
    <>
      <div>{displayLabel}</div>
      <ModelPoolQuotaDetails pool={pool} accountInTitle={!groupNote && !!accountIdentity && displayLabel.includes(accountIdentity)} />
    </>
  ) : pluginTooltipLines?.length ? (
    <div className="space-y-1">
      <div>{displayLabel}</div>
      {pluginActivePool && quotaLabel && (
        <div data-plugin-active-pool="" className="font-medium text-[var(--text-primary)]">
          {quotaLabel}
        </div>
      )}
      {pluginTooltipLines.map((line, index) => (
        <div key={index}>{line}</div>
      ))}
      {pluginResetSoon && <div className="text-11">{t('subscriptionAccounts.quotaResetHint')}</div>}
    </div>
  ) : showZhipuPlan ? (
    <>
      <div>{[displayLabel, zhipuPlanLabel].filter(Boolean).join(' · ')}</div>
      {note && <div>{note}</div>}
      {zhipuLines?.map(line => <div key={line}>{line}</div>)}
    </>
  ) : quotaLabel || note ? (
    <>
      <div>{displayLabel}</div>
      {note && <div>{note}</div>}
      {quotaLabel && <div>{quotaLabel}</div>}
      {reset && <div>{reset}</div>}
    </>
  ) : (
    displayLabel
  );
  return (
    <Tip
      text={tooltip}
      side="right"
      contentClassName="max-w-[360px] break-words"
      disabled={disabled}
    >
      <button
        type="button"
        disabled={disabled}
        onClick={onClick}
        aria-label={displayLabel}
        aria-description={description || undefined}
        aria-pressed={isActive}
        data-rail-item={itemKey}
        data-blocked={blocked || undefined}
        data-quota-pool-id={pluginActivePool?.id}
        data-quota-pool-label={pluginActivePool?.label}
        className={cn(
          'relative flex h-[38px] w-[34px] shrink-0 flex-col items-center justify-center rounded-lg transition-colors',
          isActive
            ? 'bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)]'
            : 'text-[var(--text-tertiary)] hover:bg-[var(--model-item-hover)] hover:text-[var(--text-secondary)]',
          (disabled || blocked) && 'opacity-50',
          disabled && 'cursor-not-allowed',
        )}
      >
        <span ref={mark} className="flex h-[24px] items-center justify-center">{children}</span>
        {mixedExpiringLeft !== null ? (
          <span aria-hidden data-pool-reset-soon="" className="pointer-events-none absolute right-0.5 top-0.5 flex">
            <QuotaLeftPie percent={mixedExpiringLeft} size={QUOTA_PIE_SIZE.corner} />
          </span>
        ) : (warning?.kind === 'low' || !!resetSoonCount) && (
          <span
            aria-hidden
            data-pool-reset-soon={resetSoonCount ? '' : undefined}
            data-quota-warning={warning?.kind === 'low' ? warning.kind : undefined}
            className={cn(
              'pointer-events-none absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full',
              warning?.kind === 'low' ? 'bg-[var(--warning-fg)]' : 'bg-[var(--quota-bar-spare)]',
            )}
          />
        )}
        {quota && (
          <span
            aria-hidden="true"
            data-weekly-remaining={remaining}
            data-cycle-remaining={showDualLayer ? cycleRemaining : undefined}
            data-mixed-remaining={mixed ? remaining : undefined}
            className="absolute bottom-[3px] h-[3px] w-[22px] overflow-hidden rounded-full"
            style={{
              color: isActive
                ? undefined
                : 'color-mix(in srgb, var(--text-primary) 40%, var(--text-secondary))',
              backgroundColor: 'color-mix(in srgb, currentColor 18%, transparent)',
            }}
          >
            <span
              className={cn(
                'relative z-[1] block h-full rounded-full',
                quotaSeverity(quota.usedPercent) === 'normal'
                  ? 'bg-current'
                  : QUOTA_FILL_COLOR_CLASSES[quotaSeverity(quota.usedPercent)],
              )}
              style={{ width: `${100 - quota.usedPercent}%` }}
            />
            {showDualLayer && (
              <span
                className={cn(
                  'pointer-events-none absolute inset-y-0 left-0 z-0 block h-full rounded-full bg-current opacity-45',
                  cycleRemaining < 98.5 && 'border-r border-dashed border-current',
                )}
                style={{ width: `${cycleRemaining}%` }}
              />
            )}
          </span>
        )}
      </button>
    </Tip>
  );
}
