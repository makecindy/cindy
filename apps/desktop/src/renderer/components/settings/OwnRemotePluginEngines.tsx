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
import { ProviderAccountHeader } from './ProviderAccountHeader';
import { useProviderTaskHeader, type ProviderTaskUsage } from './ProviderTasksInUse';
import { ReadOnlyProviderModelSection } from './ReadOnlyProviderModels';
import {
  computeSettingsAccountsPool,
  PoolQuotaSummaryBanner,
  SubscriptionCapacityStrip,
} from './SubscriptionCapacityStrip';

export interface OwnRemotePluginEngine {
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

export function useOwnRemotePluginEngines(
  devices: readonly ControllableDevice[],
  active = true,
): readonly OwnRemotePluginEngine[] {
  const deviceIds = useMemo(() => active ? devices.map((device) => device.deviceId) : [], [active, devices]);
  const { catalogues, read } = useDevicesPluginEngines(deviceIds, true);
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

export function OwnRemotePluginEngineDetail({
  entry,
  taskUsage,
  pendingShareRequests = 0,
  onManage,
}: {
  taskUsage?: ProviderTaskUsage;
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
  const taskHeader = useProviderTaskHeader(taskUsage, { providerName: engine.name, pluginModels: models });
  return (
    <div ref={taskHeader.rootRef} data-testid="own-remote-plugin-engine-detail" className="flex min-h-0 flex-1 flex-col">
      <ProviderAccountHeader icon={<RemoteEngineIcon engine={engine} size={18}/>} title={engine.name} titleMuted={engine.suspended} subtitle={entry.deviceName} badges={<><PluginTag size="detail"/><PluginHarnessTag engine={engine}/></>}
        usageStatus={taskHeader.usageStatus}
        actions={<><span role="status" className="inline-flex shrink-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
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
          )}</>}
        overflowMenu={(collapsed) => <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Tip text={t('settings.providers.detail.moreActionsAria')}>
                <button data-provider-tasks-overflow-trigger
                  type="button"
                  aria-label={t('settings.providers.detail.moreActionsAria')}
                  data-settings-search-action="Open the remote provider actions menu"
                  className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--surface-hover)]"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  <MoreHorizontal size={18} />{taskHeader.runningDot(collapsed)}
                </button>
              </Tip>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" onCloseAutoFocus={taskHeader.onCloseAutoFocus}>
              {taskHeader.menuItem(collapsed)}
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
          </DropdownMenu>}
      />
      {taskHeader.dialog}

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

const REMOTE_ACCOUNTS_LOADING_GRACE_MS = 8_000;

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
      engine.name,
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
