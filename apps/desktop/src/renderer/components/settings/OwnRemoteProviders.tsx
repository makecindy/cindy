import { useRemoteProviderDisable } from '@/lib/remoteProviderDisable';
import { Badge } from '@/components/ui/badge';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Eye, EyeOff, Power, MoreHorizontal } from 'lucide-react';
import { toast } from '@/lib/toast';
/**
 * 设置 → 模型供应商里「自己其他电脑上能用的供应商」：同账号、在线、允许远程控制的电脑上，
 * 打开了「允许被远程调用」且已连接的供应商——也就是模型列表里能选的那些远程供应商。
 *
 * 与本机供应商同在左栏，图标右上角带远程角标(与模型列表同一个 RemoteSourceMark)；点开在
 * 右栏查看所在电脑、剩余额度与开放模型；自己的供应商组可从这里进入「远程与分享」管理。供应商凭证仍在原电脑配置。
 *
 * 供应商组(provider-groups.md §10)：另一台电脑把某个供应商建成了组时，组里的电脑与分享不再单独
 * 列出，组所在电脑那一项标成供应商组，详情列出组内电脑与状态，并提供同账号管理入口。规则与模型列表同一份。
 */
import { useEffect, useMemo, useState } from 'react';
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
import { useControllableDevices, type ControllableDevice } from '@/hooks/useControllableDevices';
import { useDevicesPluginEngines } from '@/hooks/usePluginEngines';
import { useDevicesProviders } from '@/hooks/useDevicesProviders';
import { remotePluginEngineChoices } from '@/lib/pluginEngineSelection';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { providerMonogram } from '@/lib/providerModels';
import { collectRemoteProviderGroups, remoteProviderEntryKey } from '@/lib/remoteProviderGroups';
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

import { PROVIDER_PANE_HEADER_CLASS } from './ProviderAccountHeader';
import { ReadOnlyProviderModelSection, readOnlyProviderModels } from './ReadOnlyProviderModels';
import { useDeviceProviderSubscriptionCard } from './useProviderSubscriptionCard';

export interface OwnRemoteProvider {
  /** 左栏选中态的键。 */
  key: string;
  deviceId: string;
  deviceName: string;
  provider: ProviderView;
  modelVisibilityOverrides?: Record<string, boolean>;
  /** 那台电脑把这个供应商建成了供应商组。 */
  group?: ProviderGroupConfig;
}

export function ownRemoteProviderKey(deviceId: string, providerId: string): string {
  return remoteProviderEntryKey(deviceId, providerId);
}

export interface OwnRemoteProviderList {
  entries: readonly OwnRemoteProvider[];
  ownedShares: ReturnType<typeof useOwnedProviderShares>;
  /** 被其他电脑的供应商组收进去的分享(「分享给我的供应商」里不再单独列出)。 */
  hiddenShareIds: ReadonlySet<string>;
  /** 这份列表依据的在线、允许远程控制的同账号电脑；其他电脑的插件引擎沿用同一份，不再另读。 */
  devices: readonly ControllableDevice[];
}

/**
 * 在线的同账号电脑上可以远程使用的供应商，按电脑、再按那台电脑的供应商顺序排列；被其他电脑的组
 * 收进去的不再单独列出。
 */
export function useOwnRemoteProviderList(): OwnRemoteProviderList {
  const devices = useControllableDevices();
  const deviceIds = useMemo(() => devices.map((device) => device.deviceId), [devices]);
  const catalogs = useDevicesProviders(deviceIds, { retainDisplaySnapshot: true });
  // 本机自己建的组：组那一项就是本机的供应商(在上面本机那一段)，组里的远程供应商与分享同样收起。
  const localGroups = useLocalProviderGroups();
  const { entries, hiddenShareIds } = useMemo(() => {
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
        // 带组的项照常列出：组所在电脑自己的这个供应商掉登录、被停用或关闭远程调用时，
        // 组仍按组员分配，组员也仍收在组里，不能让组和组员一起从设置里消失。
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
    return { entries, hiddenShareIds };
  }, [catalogs, devices, localGroups]);
  // 只开放了插件引擎的电脑也要读它的分享名单，否则分享出去的引擎分不进「我分享的供应商」。
  // 引擎列表由设置页的 useOwnRemotePluginEngines 读取，这里只看已读到的结果，不另发请求。
  const { catalogues: engineCatalogues } = useDevicesPluginEngines(deviceIds);
  const shareDeviceIds = useMemo(() => [
    ...entries.map(entry => entry.deviceId),
    ...remotePluginEngineChoices(devices, engineCatalogues, id => id).flatMap(choice => choice.deviceId ? [choice.deviceId] : []),
  ], [entries, devices, engineCatalogues]);
  const ownedShares = useOwnedProviderShares(shareDeviceIds);
  const visibleEntries = useMemo(
    // Merged entries still exist for saved routes. Keep management rows for shares and groups.
    () => entries.filter(({ deviceId, provider, group }) =>
      !provider.subscriptionPoolAlias || group || ownedShares.get(deviceId)?.has(provider.id)),
    [entries, ownedShares],
  );
  return { entries: visibleEntries, hiddenShareIds, ownedShares, devices };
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

/** 左栏里的远程供应商行：与本机供应商同一行式，接在它们下面、不参与拖动排序；所在电脑只写在悬停提示里。 */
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

/**
 * 右栏：自己另一台电脑上的一个供应商。供应商本身只读；是供应商组时提供「远程与分享」入口，
 * 提示点只数本机生成的链接带来、由本机负责弹窗的待审批申请。
 */
export function OwnRemoteProviderDetail({ entry, pendingShareRequests = 0, onManage }: {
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
  return (
    <div data-testid="own-remote-provider-detail" className="flex min-h-0 flex-1 flex-col">
      <div className={PROVIDER_PANE_HEADER_CLASS}>
        <div className="flex flex-wrap items-center gap-3 gap-y-2">
          <div className="flex min-w-0 flex-auto basis-[220px] items-center gap-3">
            <div
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
              style={{
                backgroundColor: 'var(--settings-integration-avatar-bg)',
                border: '1px solid var(--settings-integration-avatar-border)',
                color: 'var(--settings-integration-avatar-icon)',
              }}
            >
              <RemoteProviderIcon provider={entry.provider} size={18} />
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span
                className="min-w-0 truncate text-14 font-medium leading-tight"
                style={{ color: entry.provider.suspended ? 'var(--text-tertiary)' : 'var(--settings-section-title)' }}
              >
                {name}
              </span>
              <span
                className="truncate text-13 leading-tight"
                style={{ color: 'var(--settings-integration-subtitle)' }}
              >
                {entry.deviceName}
              </span>
            </div>
          </div>
          <span role="status" className="inline-flex shrink-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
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
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Tip text={t('settings.providers.detail.moreActionsAria')}>
                <button type="button" aria-label={t('settings.providers.detail.moreActionsAria')}
                  data-settings-search-action="Open the remote provider actions menu"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--surface-hover)]"
                  style={{ color: 'var(--text-tertiary)' }}>
                  <MoreHorizontal size={18} />
                </button>
              </Tip>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {/* 与本机供应商同一组词:隐藏只收起选择器里的那一项,停用是这台电脑不再用它。 */}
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
          </DropdownMenu>
        </div>
      </div>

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
          testId="own-remote-provider-models"
        />}
      </div>
    </div>
  );
}

/** 与供应商组成员展开读取一致：账号列表长时间未回包时允许回退单账号默认卡。 */
const REMOTE_ACCOUNTS_LOADING_GRACE_MS = 8_000;

/** 同账号远程电脑上支持按账号池读取的订阅供应商(内置或拆分/独立创建的账号池)。 */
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

/** 只随当前详情读取那台电脑的订阅额度；组的额度保留在各成员里，不取组所在电脑代替。 */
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

  // 先确定账号池列表，避免先显示旧单卡再整块切换；旧电脑不支持或超时后回退单卡。
  // 明确返回空数组(例如全部已暂停)时不回退默认账号的旧缓存。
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
