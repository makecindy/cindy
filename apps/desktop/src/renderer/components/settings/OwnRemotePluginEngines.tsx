/**
 * 设置 → 模型供应商里「自己其他电脑开放的插件引擎」：同账号、在线、允许远程控制的电脑上，
 * 由插件提供、并在那台电脑上打开了「允许被远程调用」的引擎(docs/plans/acp-plugin-bridge.md 第三期)。
 * 也就是新建任务时模型列表里以「引擎 · 电脑名」列出的那些。
 *
 * 行式与详情同自己其他电脑上的普通供应商(OwnRemoteProviders)对齐：图标带远程角标，名字后带「插件」标识，
 * 所在电脑只写在悬停提示里；点开在右栏看所在电脑、状态、那台电脑上该账号的用量与开放的模型，
 * 支持在本机隐藏 / 停用，开放分享或已建立分享的引擎提供「远程与分享」管理入口。
 *
 * 读取与模型选择器共用同一份按电脑缓存(useDevicesPluginEngines)：页面打开时向每台电脑各读一次
 * 只读的 `maker:list-plugin-engines`(15 秒内已读过的不再读)，之后只给新出现的电脑补读，不轮询。
 * 用量只在打开某一项详情、且那台电脑说明该引擎会上报用量时读，与任务里的用量标签共用一分钟内的读取。
 */
import { Eye, EyeOff, MoreHorizontal, Power } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { RemoteSourceMark } from '@/components/icons/RemoteSourceMark';
import {
  QUOTA_WINDOW_COLUMNS,
  QuotaHoverCard,
  QuotaWindowSubgridContext,
} from '@/components/status/QuotaHoverCard';
import { pluginEngineUsageAccount } from '@/components/status/pluginEngineUsageAccount';
import { Badge } from '@/components/ui/badge';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { getDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useGroupMemberAccounts } from '@/features/provider-group/GroupMemberAccounts';
import { ProviderShareEntryButton } from '@/features/provider-share/ProviderShareEntryButton';
import type { ControllableDevice } from '@/hooks/useControllableDevices';
import { useDevicesPluginEngines, useRemotePluginEngines } from '@/hooks/usePluginEngines';
import { deviceDisplayName } from '@/lib/deviceName';
import { remotePluginEngineChoices } from '@/lib/pluginEngineSelection';
import { useRemoteProviderDisable } from '@/lib/remoteProviderDisable';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import type { PluginEngineView } from '../../../shared/pluginEngines';
import { PluginEngineUsage, PluginHarnessTag, PluginTag } from './PluginEngineProviders';
import { PROVIDER_PANE_HEADER_CLASS } from './ProviderAccountHeader';
import { ReadOnlyProviderModelSection } from './ReadOnlyProviderModels';
import {
  computeSettingsAccountsPool,
  PoolQuotaSummaryBanner,
  SubscriptionCapacityStrip,
} from './SubscriptionCapacityStrip';

export interface OwnRemotePluginEngine {
  /** 左栏选中态的键；带前缀，不会与本机引擎的键相同。 */
  key: string;
  deviceId: string;
  deviceName: string;
  engine: PluginEngineView;
}

export function ownRemotePluginEngineKey(deviceId: string, providerId: string): string {
  return `remote-engine:${deviceId}\n${providerId}`;
}

const AVATAR_STYLE = {
  backgroundColor: 'var(--settings-integration-avatar-bg)',
  border: '1px solid var(--settings-integration-avatar-border)',
  color: 'var(--settings-integration-avatar-icon)',
} as const;

/**
 * 在线的同账号电脑开放给这台电脑的插件引擎，按电脑、再按那台电脑的引擎顺序排列。
 * `devices` 用设置页已有的那份可控电脑列表(useOwnRemoteProviderList().devices)，不再另订一份。
 */
export function useOwnRemotePluginEngines(
  devices: readonly ControllableDevice[],
  active = true,
): readonly OwnRemotePluginEngine[] {
  const deviceIds = useMemo(() => active ? devices.map((device) => device.deviceId) : [], [active, devices]);
  const { catalogues, read } = useDevicesPluginEngines(deviceIds, true);
  // 这次打开页面已经读过的电脑。电脑离线后移出，再上线时重新读；换账号后全部重新读。
  const readRef = useRef<{ owner: DataOwnerGeneration; ids: Set<string> } | null>(null);
  const owner = getDataOwnerGeneration();
  useEffect(() => {
    if (readRef.current?.owner !== owner) readRef.current = { owner, ids: new Set() };
    const done = readRef.current.ids;
    for (const id of [...done]) if (!deviceIds.includes(id)) done.delete(id);
    for (const id of deviceIds) {
      if (done.has(id)) continue;
      done.add(id);
      read(id);
    }
  }, [owner, deviceIds, read]);
  return useMemo(
    () => remotePluginEngineChoices(devices, catalogues, (id, name) => deviceDisplayName(id, name))
      .flatMap((choice): OwnRemotePluginEngine[] => {
        if (!choice.deviceId) return [];
        const { deviceId, deviceName, ...engine } = choice;
        return [{
          key: ownRemotePluginEngineKey(deviceId, engine.providerId),
          deviceId,
          deviceName: deviceName ?? deviceDisplayName(deviceId),
          engine,
        }];
      }),
    [devices, catalogues],
  );
}

function RemoteEngineIcon({ engine, size }: { engine: PluginEngineView; size: number }) {
  return (
    <RemoteSourceMark markSize={size}>
      <PluginEngineIcon size={size} iconDataUrl={engine.iconDataUrl} className="" />
    </RemoteSourceMark>
  );
}

/** 左栏里的远程插件引擎行：与远程供应商同一行式，不参与拖动排序。 */
export function OwnRemotePluginEngineRows({
  entries,
  selectedKey,
  onSelect,
}: {
  entries: readonly OwnRemotePluginEngine[];
  selectedKey: string | null;
  onSelect: (key: string) => void;
}) {
  const { t } = useTranslation();
  if (entries.length === 0) return null;
  return (
    <div data-testid="own-remote-plugin-engines" className="flex flex-col gap-0.5">
      {entries.map((entry) => {
        const label = t('settings.providers.remote.rowLabel', { provider: entry.engine.name, device: entry.deviceName });
        const selected = selectedKey === entry.key;
        return (
          <Tip key={entry.key} text={label} side="right" contentClassName="max-w-[360px] break-words">
            <button
              type="button"
              data-testid="own-remote-plugin-engine-row"
              data-settings-search-action="Open the detail of a plugin engine on another of your computers"
              data-listed-source={`${entry.deviceId}:${entry.engine.providerId}`}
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
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg" style={AVATAR_STYLE}>
                <RemoteEngineIcon engine={entry.engine} size={14} />
              </span>
              <span
                className="min-w-0 flex-1 truncate text-13 font-medium"
                style={{ color: entry.engine.suspended ? 'var(--text-tertiary)' : 'var(--settings-section-title)' }}
              >
                {entry.engine.name}
              </span>
              <PluginTag size="row" />
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: entry.engine.suspended ? 'var(--text-tertiary)' : 'var(--remote-status-ready)' }}
              />
            </button>
          </Tip>
        );
      })}
    </div>
  );
}

/**
 * 右栏：自己另一台电脑开放的一个插件引擎。引擎本身配置仍在那台电脑上做，这里提供与普通远程供应商一致的
 * 本机隐藏 / 停用菜单；支持跨账号分享或已建立分享时提供「远程与分享」入口，进入该电脑的分享管理页。
 * 打开时与模型选择器同一时机请那台电脑的插件重新上报模型(按电脑 60 秒冷却)，新列表随复读回来。
 */
export function OwnRemotePluginEngineDetail({
  entry,
  pendingShareRequests = 0,
  onManage,
}: {
  entry: OwnRemotePluginEngine;
  pendingShareRequests?: number;
  onManage?: () => void;
}) {
  const { t } = useTranslation();
  const disable = useRemoteProviderDisable();
  const { engine } = entry;
  const { refresh } = useRemotePluginEngines(entry.deviceId);
  useEffect(() => {
    refresh();
  }, [refresh]);
  const models = useMemo(
    () => engine.models.map((model) => ({ id: model.id, name: model.displayName || model.id })),
    [engine.models],
  );
  return (
    <div data-testid="own-remote-plugin-engine-detail" className="flex min-h-0 flex-1 flex-col">
      <div className={PROVIDER_PANE_HEADER_CLASS}>
        <div className="flex flex-wrap items-center gap-3 gap-y-2">
          <div className="flex min-w-0 flex-auto basis-[220px] items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg" style={AVATAR_STYLE}>
              <RemoteEngineIcon engine={engine} size={18} />
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span
                  className="min-w-0 truncate text-14 font-medium leading-tight"
                  style={{ color: engine.suspended ? 'var(--text-tertiary)' : 'var(--settings-section-title)' }}
                >
                  {engine.name}
                </span>
                <PluginTag size="detail" />
                <PluginHarnessTag engine={engine} />
              </div>
              <span className="truncate text-13 leading-tight" style={{ color: 'var(--settings-integration-subtitle)' }}>
                {entry.deviceName}
              </span>
            </div>
          </div>
          <span role="status" className="inline-flex shrink-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: engine.suspended ? 'var(--text-tertiary)' : 'var(--remote-status-ready)' }}
            />
            {t(engine.suspended
              ? 'settings.providers.pill.suspended'
              : disable.isHidden(entry.deviceId, engine.providerId)
                ? 'settings.providers.pill.hidden'
                : 'settings.providers.remote.statusReady')}
          </span>
          {onManage && (
            <ProviderShareEntryButton groupSize={null} pendingCount={pendingShareRequests} onOpen={onManage} />
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Tip text={t('settings.providers.detail.moreActionsAria')}>
                <button
                  type="button"
                  aria-label={t('settings.providers.detail.moreActionsAria')}
                  data-settings-search-action="Open the remote provider actions menu"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--surface-hover)]"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  <MoreHorizontal size={18} />
                </button>
              </Tip>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                disabled={!disable.available}
                onClick={() => {
                  void disable
                    .setHidden(entry.deviceId, engine.providerId, !disable.isHidden(entry.deviceId, engine.providerId))
                    .catch(() => toast.error(t('settings.providers.models.visibilityWriteFailed')));
                }}
              >
                {disable.isHidden(entry.deviceId, engine.providerId)
                  ? <Eye size={18} className="mr-2.5" />
                  : <EyeOff size={18} className="mr-2.5" />}
                {t(
                  disable.isHidden(entry.deviceId, engine.providerId)
                    ? 'settings.providers.menu.showProvider'
                    : 'settings.providers.menu.hideProvider',
                )}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!disable.available}
                onClick={() => {
                  void disable
                    .setDisabled(entry.deviceId, engine.providerId, !disable.isDisabled(entry.deviceId, engine.providerId))
                    .catch(() => toast.error(t('settings.providers.models.accessWriteFailed')));
                }}
              >
                <Power size={18} className="mr-2.5" />
                {t(
                  disable.isDisabled(entry.deviceId, engine.providerId)
                    ? 'settings.providers.menu.enableProvider'
                    : 'settings.providers.menu.disableProvider',
                )}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <div
        data-testid="provider-detail-scroll"
        className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain"
      >
        {!engine.suspended && (
          <div className="shrink-0 border-t px-5 py-3" style={{ borderColor: 'var(--settings-theme-card-border)' }}>
            <p className="text-13 leading-[1.5]" style={{ color: 'var(--settings-section-desc)' }}>
              {t('settings.providers.remote.detailNote', { device: entry.deviceName })}
            </p>
          </div>
        )}
        {engine.suspended && (
          <div className="border-t px-5 py-3 text-13 text-[var(--text-tertiary)]" style={{ borderColor: 'var(--settings-theme-card-border)' }}>
            {t('settings.providers.detail.suspendedBanner')}
          </div>
        )}
        {!engine.suspended && disable.isHidden(entry.deviceId, engine.providerId) && (
          <div className="border-t px-5 py-3 text-13 text-[var(--text-tertiary)]" style={{ borderColor: 'var(--settings-theme-card-border)' }}>
            {t('settings.providers.remote.hiddenBanner')}
          </div>
        )}
        {!engine.suspended && (engine.accounts || engine.reportsUsage) && (
          <OwnRemotePluginEngineQuota key={`usage:${entry.key}`} entry={entry} />
        )}
        {!engine.suspended && (
          <ReadOnlyProviderModelSection
            title={t('settings.providers.remote.modelsTitle')}
            models={models}
            note={models.length === 0 ? t('settings.providers.plugin.modelsEmpty') : null}
            testId="own-remote-plugin-engine-models"
          />
        )}
      </div>
    </div>
  );
}

/** 与 OwnRemoteProviderQuota 一致：账号列表长时间未回包时允许回退单账号默认卡。 */
const REMOTE_ACCOUNTS_LOADING_GRACE_MS = 8_000;

/**
 * 自己另一台电脑上插件引擎的账号与用量：插件声明支持多账号时，经既有 `maker:subscription-accounts`
 * 只读列出该电脑上的每个活跃账号与各自用量；不支持多账号或旧电脑不支持时回退单账号 `PluginEngineUsage`。
 */
function OwnRemotePluginEngineQuota({ entry }: { entry: OwnRemotePluginEngine }) {
  const { t, i18n } = useTranslation();
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  const { engine } = entry;
  const canReadAccounts =
    Boolean(engine.accounts) && typeof window.electronAPI?.deviceLink?.invoke === 'function';
  const { accounts, loading: accountsLoading } = useGroupMemberAccounts(
    canReadAccounts ? engine.providerId : null,
    canReadAccounts ? entry.deviceId : null,
    canReadAccounts,
    { pluginEngine: true },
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

  if (accounts !== null) {
    if (accounts.length === 0) return null;
    const nowMs = Date.now();
    const formatUsage = (usage: (typeof accounts)[number]['account']['usage']) =>
      usage?.plugin
        ? pluginEngineUsageAccount(usage.plugin, {
            title: t('quotaCard.usageTitle'),
            now: nowMs,
            language: locale ?? 'en',
            t,
          })
        : null;
    const formatPlan = (
      account: (typeof accounts)[number]['account'],
      fallback?: string | null,
    ) => (account.apiKey ? t('settings.providers.custom.fields.apiKey') : account.plan || fallback || undefined);
    const hasUsageContent = (usage: ReturnType<typeof formatUsage>) =>
      Boolean(usage && (usage.windows.length > 0 || (usage.details?.length ?? 0) > 0));

    if (accounts.length === 1) {
      const [{ account }] = accounts;
      const usage = formatUsage(account.usage);
      const plan = formatPlan(account, usage?.planLabel);
      if (usage && hasUsageContent(usage)) {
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
                <SubscriptionCapacityStrip estimates={account.capacity} locale={i18n.language} />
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
      engine.providerId,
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
              const usage = formatUsage(account.usage);
              const hasUsage = hasUsageContent(usage);
              const plan = formatPlan(account, usage?.planLabel);
              const status =
                account.status === 'ready'
                  ? hasUsage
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
                    !hasUsage && 'pb-2',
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
                  {hasUsage && usage && (
                    <QuotaHoverCard variant="embedded" hideIdentity account={usage} nowMs={nowMs}>
                      {!account.apiKey && account.capacity?.length ? (
                        <SubscriptionCapacityStrip estimates={account.capacity} locale={i18n.language} />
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

  if (!useFallback || !engine.reportsUsage) return null;
  return <PluginEngineUsage key={`usage:${entry.key}`} deviceId={entry.deviceId} engineKey={engine.key} />;
}
