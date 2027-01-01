import { useRemoteProviderDisable } from '@/lib/remoteProviderDisable';
import { Badge } from '@/components/ui/badge';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Eye, EyeOff, Power, MoreHorizontal } from 'lucide-react';
import { toast } from '@/lib/toast';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { ProviderView } from '@cindy/model-providers';
import { remoteInvocationModels } from '@cindy/model-providers';
import { isProviderLogoKind } from '@cindy/model-providers/branding';

import { CustomProviderIcon } from '@/components/icons/CustomProviderIcon';
import { hasProviderLogo, ProviderLogoMark } from '@/components/icons/ProviderLogoMark';
import { RemoteSourceMark } from '@/components/icons/RemoteSourceMark';
import { remoteAgentProviders } from '@/components/new-chat/unifiedModelSelection';
import {
  QUOTA_WINDOW_COLUMNS,
  QuotaHoverCard,
  QuotaWindowSubgridContext,
} from '@/components/status/QuotaHoverCard';
import { buildSubscriptionAccountUsageCard } from '@/components/status/usageCardModel';
import {
  computeSettingsAccountsPool,
  PoolQuotaSummaryBanner,
  SubscriptionCapacityStrip,
} from './SubscriptionCapacityStrip';
import { Tip } from '@/components/ui/tooltip';
import { useGroupMemberAccounts } from '@/features/provider-group/GroupMemberAccounts';
import { RemoteProviderGroupMembers } from '@/features/provider-group/RemoteProviderGroupMembers';
import { ProviderShareEntryButton } from '@/features/provider-share/ProviderShareEntryButton';
import { useOwnedProviderShares } from '@/features/provider-share/useOwnedProviderShares';
import { useLocalProviderGroups } from '@/features/provider-group/useLocalProviderGroups';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { subscribeDeviceProviders } from '@/hooks/useDeviceProviders';
import { useControllableDevices, type ControllableDevice } from '@/hooks/useControllableDevices';
import { useDevicesPluginEngines } from '@/hooks/usePluginEngines';
import { useDevicesProviders, type DeviceProvidersSnapshot } from '@/hooks/useDevicesProviders';
import { remotePluginEngineChoices } from '@/lib/pluginEngineSelection';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { providerMonogram } from '@/lib/providerModels';
import { refreshRemoteCatalogSnapshot } from '@/lib/remoteCatalogSnapshot';
import { collectRemoteProviderGroups, remoteProviderEntryKey, type RemoteProviderGroups } from '@/lib/remoteProviderGroups';
import {
  formatClaudeSubscriptionPlanLabel,
  formatCodexPlanLabel,
} from '@/lib/subscriptionPlanLabel';
import { cn } from '@/lib/utils';
import { PROVIDER_SHARE_AGENT_DEVICE_PREFIX } from '../../../shared/providerShare';
import { providerGroupDeviceCount, type ProviderGroupConfig } from '../../../shared/providerGroup';
import {
  isSubscriptionProvider,
  type SubscriptionProvider,
} from '../../../shared/subscriptionAccounts';

import { ProviderAccountHeader } from './ProviderAccountHeader';
import { useProviderTaskHeader, type ProviderTaskUsage } from './ProviderTasksInUse';
import { ReadOnlyProviderModelSection, readOnlyProviderModels } from './ReadOnlyProviderModels';
import { useDeviceProviderSubscriptionCard } from './useProviderSubscriptionCard';

export interface OwnRemoteProvider {
  key: string;
  deviceId: string;
  deviceName: string;
  provider: ProviderView;
  modelVisibilityOverrides?: Record<string, boolean>;
  group?: ProviderGroupConfig;
}

export function ownRemoteProviderKey(deviceId: string, providerId: string): string {
  return remoteProviderEntryKey(deviceId, providerId);
}

export interface OwnRemoteProviderList {
  entries: readonly OwnRemoteProvider[];
  catalogs: ReadonlyMap<string, DeviceProvidersSnapshot>;
  groups: RemoteProviderGroups;
  ownedShares: ReturnType<typeof useOwnedProviderShares>;
  hiddenShareIds: ReadonlySet<string>;
  devices: readonly ControllableDevice[];
}

export function useOwnRemoteProviderList(): OwnRemoteProviderList {
  const devices = useControllableDevices();
  const deviceIds = useMemo(() => devices.map((device) => device.deviceId), [devices]);
  const catalogs = useDevicesProviders(deviceIds, { retainDisplaySnapshot: true });
  const localGroups = useLocalProviderGroups();
  const { entries, hiddenShareIds, groups } = useMemo(() => {
    const groups = collectRemoteProviderGroups(
      devices.flatMap((device) => {
        const catalog = catalogs.get(device.deviceId);
        return catalog ? [{ deviceId: device.deviceId, providers: catalog.providers }] : [];
      }),
      localGroups,
      { includeDisabledGroups: true },
    );
    const entries = devices.flatMap((device) => {
      const catalog = catalogs.get(device.deviceId);
      if (!catalog) return [];
      const remoteProviderIds = new Set(
        remoteAgentProviders(catalog.providers).map((provider) => provider.id),
      );
      return catalog.providers
        .filter((provider) => (remoteProviderIds.has(provider.id)
          || groups.groups.has(remoteProviderEntryKey(device.deviceId, provider.id)))
          && ((provider.connected && !provider.suspended)
            || groups.groups.has(remoteProviderEntryKey(device.deviceId, provider.id))))
        .filter((provider) => !groups.hidden.has(remoteProviderEntryKey(device.deviceId, provider.id)))
        .map((provider): OwnRemoteProvider => {
          const key = ownRemoteProviderKey(device.deviceId, provider.id);
          const group = groups.groups.get(key);
          return {
            key,
            deviceId: device.deviceId,
            deviceName: device.name,
            provider: remoteInvocationModels(provider),
            ...(catalog.modelVisibilityOverrides !== undefined
              ? { modelVisibilityOverrides: catalog.modelVisibilityOverrides }
              : {}),
            ...(group ? { group } : {}),
          };
        });
    });
    const hiddenShareIds = new Set<string>();
    for (const key of groups.hidden) {
      const agentDeviceId = key.slice(0, key.indexOf('\n'));
      if (agentDeviceId.startsWith(PROVIDER_SHARE_AGENT_DEVICE_PREFIX)) {
        hiddenShareIds.add(agentDeviceId.slice(PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length));
      }
    }
    return { entries, hiddenShareIds, groups };
  }, [catalogs, devices, localGroups]);
  const { catalogues: engineCatalogues } = useDevicesPluginEngines(deviceIds);
  const shareDeviceIds = useMemo(() => [
    ...entries.map(entry => entry.deviceId),
    ...remotePluginEngineChoices(devices, engineCatalogues, id => id).flatMap(choice => choice.deviceId ? [choice.deviceId] : []),
  ], [entries, devices, engineCatalogues]);
  const ownedShares = useOwnedProviderShares(shareDeviceIds);
  const visibleEntries = useMemo(
    () => entries.filter(({ deviceId, provider, group }) =>
      !provider.subscriptionPoolAlias || group || ownedShares.get(deviceId)?.has(provider.id)),
    [entries, ownedShares],
  );
  return { entries: visibleEntries, hiddenShareIds, ownedShares, devices, catalogs, groups };
}

export function useOwnRemoteProviders(): readonly OwnRemoteProvider[] {
  return useOwnRemoteProviderList().entries;
}

function RemoteProviderIcon({ provider, size }: { provider: ProviderView; size: number }) {
  return (
    <RemoteSourceMark markSize={size}>
      <CustomProviderIcon svg={provider.customIcon} size={size}>
        {isProviderLogoKind(provider.logoKind) || hasProviderLogo(provider.id, provider.routing) ? (
          <ProviderLogoMark providerId={provider.id} routing={provider.routing} logoKind={provider.logoKind} size={size} />
        ) : (
          <span className="text-15 font-medium leading-none">{providerMonogram(provider.name)}</span>
        )}
      </CustomProviderIcon>
    </RemoteSourceMark>
  );
}

export function OwnRemoteProviderRows({
  entries,
  selectedKey,
  onSelect,
}: {
  entries: readonly OwnRemoteProvider[];
  selectedKey: string | null;
  onSelect: (key: string) => void;
}) {
  const { t } = useTranslation();
  if (entries.length === 0) return null;
  return (
    <div data-testid="own-remote-providers" className="flex flex-col gap-0.5">
      {entries.map((entry) => {
        const name = providerDisplayName(entry.provider, t);
        const label = t(
          entry.group ? 'settings.providers.remote.rowLabelGroup' : 'settings.providers.remote.rowLabel',
          { provider: name, device: entry.deviceName },
        );
        const selected = selectedKey === entry.key;
        return (
          <Tip key={entry.key} text={label} side="right" contentClassName="max-w-[360px] break-words">
            <button
              type="button"
              data-testid="own-remote-provider-row"
              data-settings-search-action="Open the detail of a provider on another of your computers"
              data-listed-source={`${entry.deviceId}:${entry.provider.id}`}
              aria-current={selected}
              aria-label={label}
              onClick={() => onSelect(entry.key)}
              className={cn(
                'flex w-full items-center gap-2.5 rounded-lg py-2 pl-3 pr-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]',
                selected
                  ? 'bg-[var(--settings-menu-bg-selected)]'
                  : 'hover:bg-[var(--settings-menu-bg-hover)]',
              )}
            >
              <span
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
                style={{
                  backgroundColor: 'var(--settings-integration-avatar-bg)',
                  border: '1px solid var(--settings-integration-avatar-border)',
                  color: 'var(--settings-integration-avatar-icon)',
                }}
              >
                <RemoteProviderIcon provider={entry.provider} size={14} />
              </span>
              <span
                className="min-w-0 flex-1 truncate text-13 font-medium"
                style={{ color: entry.provider.suspended ? 'var(--text-tertiary)' : 'var(--settings-section-title)' }}
              >
                {name}
              </span>
              <span
                className={cn(
                  'select-none text-11 tabular-nums',
                  !entry.provider.suspended && entry.group ? 'min-w-0 max-w-[55%] truncate' : 'shrink-0',
                )}
                title={
                  !entry.provider.suspended && entry.group
                    ? t('settings.providers.remote.groupBadge', { count: providerGroupDeviceCount(entry.group.members) })
                    : undefined
                }
                style={{ color: 'var(--text-tertiary)' }}
              >
                {entry.provider.suspended ? t('settings.providers.pill.suspended') : entry.group
                  ? t('settings.providers.remote.groupBadge', { count: providerGroupDeviceCount(entry.group.members) })
                  : t('settings.providers.models.modelCount', {
                      count: readOnlyProviderModels(entry.provider, entry.modelVisibilityOverrides).length,
                    })}
              </span>
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: entry.provider.suspended ? 'var(--text-tertiary)' : 'var(--remote-status-ready)' }}
              />
            </button>
          </Tip>
        );
      })}
    </div>
  );
}

export function OwnRemoteProviderDetail({ entry, taskUsage, pendingShareRequests = 0, onManage }: {
  taskUsage?: ProviderTaskUsage;
  entry: OwnRemoteProvider;
  pendingShareRequests?: number;
  onManage?: () => void;
}) {
  const { t } = useTranslation();
  const disable = useRemoteProviderDisable();
  const name = providerDisplayName(entry.provider, t);
  const models = useMemo(
    () => readOnlyProviderModels(entry.provider, entry.modelVisibilityOverrides),
    [entry.provider, entry.modelVisibilityOverrides],
  );
  const pending = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    if (pending.current) return;
    pending.current = true;
    setRefreshing(true);
    const owner = getDataOwnerGeneration();
    let failed = false;
    const unsubscribe = subscribeDeviceProviders(entry.deviceId, (event) => {
      failed = event.status === 'error';
    }, { observeOnly: true });
    try {
      await refreshRemoteCatalogSnapshot(entry.deviceId);
    } catch {
      failed = true;
    } finally {
      unsubscribe();
      pending.current = false;
      setRefreshing(false);
    }
    if (failed && isDataOwnerGenerationCurrent(owner)) {
      toast.error(t('settings.providers.models.refreshFailed'), {
        action: {
          label: t('settings.providers.button.retry'),
          onClick: () => { if (isDataOwnerGenerationCurrent(owner)) void refresh(); },
        },
      });
    }
  };
  const taskHeader = useProviderTaskHeader(taskUsage, { providerName: name });
  return (
    <div ref={taskHeader.rootRef} data-testid="own-remote-provider-detail" className="flex min-h-0 flex-1 flex-col">
      <ProviderAccountHeader icon={<RemoteProviderIcon provider={entry.provider} size={18}/>} title={name} titleMuted={entry.provider.suspended} subtitle={entry.deviceName}
        usageStatus={taskHeader.usageStatus}
        actions={<><span role="status" className="inline-flex shrink-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: entry.provider.suspended ? 'var(--text-tertiary)' : 'var(--remote-status-ready)' }}
            />
            {t(entry.provider.suspended
              ? 'settings.providers.pill.suspended'
              : disable.isHidden(entry.deviceId, entry.provider.id)
                ? 'settings.providers.pill.hidden'
                : 'settings.providers.remote.statusReady')}
          </span>
          {onManage && (
            <ProviderShareEntryButton
              groupSize={entry.group ? entry.group.members.length : null}
              pendingCount={pendingShareRequests}
              onOpen={onManage}
            />
          )}</>}
        overflowMenu={(collapsed) => <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Tip text={t('settings.providers.detail.moreActionsAria')}>
                <button data-provider-tasks-overflow-trigger type="button" aria-label={t('settings.providers.detail.moreActionsAria')}
                  data-settings-search-action="Open the remote provider actions menu"
                  className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--surface-hover)]"
                  style={{ color: 'var(--text-tertiary)' }}>
                  <MoreHorizontal size={18} />{taskHeader.runningDot(collapsed)}
                </button>
              </Tip>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" onCloseAutoFocus={taskHeader.onCloseAutoFocus}>
              {taskHeader.menuItem(collapsed)}
              <DropdownMenuItem disabled={!disable.available} onClick={() => {
                void disable.setHidden(entry.deviceId, entry.provider.id, !disable.isHidden(entry.deviceId, entry.provider.id))
                  .catch(() => toast.error(t('settings.providers.models.visibilityWriteFailed')));
              }}>
                {disable.isHidden(entry.deviceId, entry.provider.id)
                  ? <Eye size={18} className="mr-2.5" />
                  : <EyeOff size={18} className="mr-2.5" />}
                {t(disable.isHidden(entry.deviceId, entry.provider.id) ? 'settings.providers.menu.showProvider' : 'settings.providers.menu.hideProvider')}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!disable.available} onClick={() => {
                void disable.setDisabled(entry.deviceId, entry.provider.id, !disable.isDisabled(entry.deviceId, entry.provider.id))
                  .catch(() => toast.error(t('settings.providers.models.accessWriteFailed')));
              }}>
                <Power size={18} className="mr-2.5" />
                {t(disable.isDisabled(entry.deviceId, entry.provider.id) ? 'settings.providers.menu.enableProvider' : 'settings.providers.menu.disableProvider')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>}
      />
      {taskHeader.dialog}

      <div
        data-testid="provider-detail-scroll"
        className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain"
      >
        {!entry.provider.suspended && <div
          className="shrink-0 border-t px-5 py-3"
          style={{ borderColor: 'var(--settings-theme-card-border)' }}
        >
          <p className="text-13 leading-[1.5]" style={{ color: 'var(--settings-section-desc)' }}>
            {t(entry.group ? 'settings.providers.remote.groupNote' : 'settings.providers.remote.detailNote', {
              device: entry.deviceName,
            })}
          </p>
        </div>}

        {entry.provider.suspended && (
          <div className="border-t px-5 py-3 text-13 text-[var(--text-tertiary)]" style={{ borderColor: 'var(--settings-theme-card-border)' }}>
            {t('settings.providers.detail.suspendedBanner')}
          </div>
        )}
        {!entry.provider.suspended && disable.isHidden(entry.deviceId, entry.provider.id) && (
          <div className="border-t px-5 py-3 text-13 text-[var(--text-tertiary)]" style={{ borderColor: 'var(--settings-theme-card-border)' }}>
            {t('settings.providers.remote.hiddenBanner')}
          </div>
        )}
        {!entry.provider.suspended && !entry.group && <OwnRemoteProviderQuota key={entry.key} entry={entry} />}

        {entry.group && (
          <RemoteProviderGroupMembers deviceId={entry.deviceId} providerId={entry.provider.id} config={entry.group} />
        )}

        {!entry.provider.suspended && <ReadOnlyProviderModelSection
          title={t('settings.providers.remote.modelsTitle')}
          models={models}
          note={models.length === 0 ? t('settings.providers.remote.modelsEmpty') : null}
          onRefresh={() => void refresh()}
          refreshing={refreshing}
          testId="own-remote-provider-models"
        />}
      </div>
    </div>
  );
}

const REMOTE_ACCOUNTS_LOADING_GRACE_MS = 8_000;

function remoteSubscriptionPoolKind(provider: ProviderView): SubscriptionProvider | null {
  if (
    provider.removed ||
    provider.auth?.method !== 'oauth' ||
    (provider.access && provider.access.kind !== 'subscription')
  ) {
    return null;
  }
  if (isSubscriptionProvider(provider.id)) return provider.id;
  return provider.subscriptionAccountPool ?? provider.subscriptionPool ?? null;
}

function remoteAccountPlanLabel(
  poolKind: SubscriptionProvider | null,
  account: { plan?: string; planTier?: string; planDisplayName?: string; planType?: string },
  fallback?: string | null,
): string | undefined {
  return (
    (poolKind === 'openai'
      ? formatCodexPlanLabel(account.planType ?? account.plan)
      : formatClaudeSubscriptionPlanLabel(
          account.plan,
          account.planTier,
          account.planDisplayName,
        )) ??
    fallback ??
    undefined
  );
}

function OwnRemoteProviderQuota({ entry }: { entry: OwnRemoteProvider }) {
  const { t, i18n } = useTranslation();
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  const poolKind = remoteSubscriptionPoolKind(entry.provider);
  const canReadAccounts =
    poolKind !== null && typeof window.electronAPI?.deviceLink?.invoke === 'function';
  const { accounts, loading: accountsLoading } = useGroupMemberAccounts(
    canReadAccounts ? entry.provider.id : null,
    canReadAccounts ? entry.deviceId : null,
    canReadAccounts,
    poolKind ? { poolKind } : undefined,
  );
  const [waitedOut, setWaitedOut] = useState(false);
  useEffect(() => {
    if (!canReadAccounts || !accountsLoading) {
      setWaitedOut(false);
      return;
    }
    const timer = window.setTimeout(() => setWaitedOut(true), REMOTE_ACCOUNTS_LOADING_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [canReadAccounts, accountsLoading]);

  const useFallback =
    !canReadAccounts || (!accountsLoading && accounts === null) || (accountsLoading && waitedOut);
  const fallbackCard = useDeviceProviderSubscriptionCard(
    useFallback ? entry.provider : undefined,
    useFallback ? entry.deviceId : null,
  );

  if (accounts !== null) {
    if (accounts.length === 0) return null;
    const nowMs = Date.now();
    if (accounts.length === 1) {
      const [{ account }] = accounts;
      const usage = buildSubscriptionAccountUsageCard(account.usage, t, nowMs, locale);
      const plan = remoteAccountPlanLabel(poolKind, account, usage?.planLabel);
      if (usage?.windows.length) {
        return (
          <div
            data-testid="provider-usage-module"
            className="shrink-0 border-t px-1 py-2"
            style={{ borderColor: 'var(--settings-theme-card-border)' }}
          >
            <QuotaHoverCard
              variant="embedded"
              account={{
                ...usage,
                ...(account.identity ? { identity: account.identity } : {}),
                ...(plan ? { planLabel: plan } : {}),
              }}
              nowMs={nowMs}
            >
              {!account.apiKey && account.capacity?.length ? (
                <SubscriptionCapacityStrip estimates={account.capacity} locale={locale} />
              ) : null}
            </QuotaHoverCard>
          </div>
        );
      }
      if (account.status === 'ready') return null;
      const status = t(
        `subscriptionAccounts.${account.status === 'signed-out' ? 'signedOut' : account.status}`,
      );
      return (
        <div
          data-testid="provider-usage-module"
          className="shrink-0 border-t px-5 py-3"
          style={{ borderColor: 'var(--settings-theme-card-border)' }}
        >
          <div className="flex min-w-0 items-center gap-2">
            {account.identity && (
              <span
                title={account.identity}
                className="min-w-0 truncate text-13 font-medium text-[var(--text-primary)]"
              >
                {account.identity}
              </span>
            )}
            <span title={status} className="min-w-0 truncate text-12 text-[var(--text-secondary)]">
              {status}
            </span>
            {plan && (
              <Badge
                data-testid="quota-plan-badge"
                tone="outline"
                className="ml-auto max-w-[65%] whitespace-normal break-words"
              >
                {plan}
              </Badge>
            )}
          </div>
        </div>
      );
    }

    const remotePool = computeSettingsAccountsPool(
      accounts.map((item) => item.account),
      poolKind ?? entry.provider.id,
      nowMs,
    );
    const shareById = new Map(
      (remotePool?.members ?? []).map((member) => [member.id, member.sharePercent]),
    );
    return (
      <div
        data-testid="provider-usage-module"
        className="shrink-0 border-t pb-2"
        style={{ borderColor: 'var(--settings-theme-card-border)' }}
      >
        <div className="flex items-baseline gap-2 px-5 pb-1 pt-3">
          <span
            className="text-13 font-medium"
            style={{ color: 'var(--settings-section-title)' }}
          >
            {t('subscriptionAccounts.title')}
          </span>
          <span className="text-12 tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
            {accounts.length}
          </span>
        </div>
        <PoolQuotaSummaryBanner pool={remotePool} nowMs={nowMs} className="mx-4 mb-2 mt-1.5" />
        <QuotaWindowSubgridContext.Provider value={true}>
          <div className={cn('grid gap-x-4 px-1', QUOTA_WINDOW_COLUMNS)}>
            {accounts.map(({ account, number }, index) => {
              const accountName =
                account.identity || t('providerGroup.member.accountFallback', { index: number });
              const usage = buildSubscriptionAccountUsageCard(account.usage, t, nowMs, locale);
              const hasWindows = Boolean(usage?.windows.length);
              const plan = remoteAccountPlanLabel(poolKind, account, usage?.planLabel);
              const status =
                account.status === 'ready'
                  ? hasWindows
                    ? null
                    : t('quotaCard.noWindows')
                  : t(
                      `subscriptionAccounts.${account.status === 'signed-out' ? 'signedOut' : account.status}`,
                    );
              return (
                <div
                  key={account.id}
                  data-testid="own-remote-provider-account"
                  className={cn(
                    'col-span-full grid grid-cols-subgrid [&>*]:col-span-full',
                    !hasWindows && 'pb-2',
                  )}
                >
                  {index > 0 && (
                    <div
                      aria-hidden="true"
                      className="mx-4 my-1.5 h-px bg-[var(--border-default)]"
                    />
                  )}
                  <div className="flex min-w-0 items-center gap-2 px-4 pb-0.5 pt-1.5">
                    <span
                      title={accountName}
                      className="min-w-0 truncate text-13 font-medium text-[var(--text-primary)]"
                    >
                      {accountName}
                    </span>
                    {remotePool?.hasWeightedCapacity && (shareById.get(account.id) ?? 0) > 0 && (
                      <span className="shrink-0 text-11 tabular-nums text-[var(--text-tertiary)]">
                        {t('modelGroups.balance.memberShare', { percent: shareById.get(account.id)! })}
                      </span>
                    )}
                    {status && (
                      <span
                        title={status}
                        className="min-w-0 truncate text-12 text-[var(--text-secondary)]"
                      >
                        {status}
                      </span>
                    )}
                    {plan && (
                      <Badge
                        data-testid="quota-plan-badge"
                        tone="outline"
                        className="ml-auto max-w-[65%] whitespace-normal break-words"
                      >
                        {plan}
                      </Badge>
                    )}
                  </div>
                  {hasWindows && usage && (
                    <QuotaHoverCard variant="embedded" hideIdentity account={usage} nowMs={nowMs}>
                      {!account.apiKey && account.capacity?.length ? (
                        <SubscriptionCapacityStrip estimates={account.capacity} locale={locale} />
                      ) : null}
                    </QuotaHoverCard>
                  )}
                </div>
              );
            })}
          </div>
        </QuotaWindowSubgridContext.Provider>
      </div>
    );
  }

  if (!fallbackCard?.windows.length) return null;
  return (
    <div
      data-testid="provider-usage-module"
      className="shrink-0 border-t px-1 py-2"
      style={{ borderColor: 'var(--settings-theme-card-border)' }}
    >
      <QuotaHoverCard variant="embedded" account={fallbackCard} />
    </div>
  );
}
