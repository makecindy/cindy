import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useLiveQuotaForeground } from '@/components/settings/useProviderSubscriptionCard';
import {
  QUOTA_WINDOW_COLUMNS,
  QuotaHoverCard,
  QuotaWindowSubgridContext,
} from '@/components/status/QuotaHoverCard';
import {
  buildSubscriptionAccountUsageCard,
} from '@/components/status/usageCardModel';
import {
  computeSettingsAccountsPool,
  PoolQuotaSummaryBanner,
  SubscriptionCapacityStrip,
} from '@/components/settings/SubscriptionCapacityStrip';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { useDeviceLinkReconnectEpoch } from '@/features/device-link/useDeviceLinkReconnectEpoch';
import { cn } from '@/lib/utils';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';

import {
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  isPluginEngineProviderIdShape,
  isSubscriptionPoolProviderIdShape,
  isSubscriptionProvider,
  isUnusedDefaultAccount,
  type SubscriptionAccountView,
  type SubscriptionProvider,
} from '../../../shared/subscriptionAccounts';

const REFRESH_MS = 60_000;

export type GroupMemberAccount = {
  account: SubscriptionAccountView;
  number: number;
};

function listedAccounts(raw: unknown, providerId: string): GroupMemberAccount[] {
  const view = raw as { providerId?: unknown; accounts?: unknown } | null | undefined;
  if (view?.providerId !== providerId || !Array.isArray(view.accounts)) return [];
  return (view.accounts as SubscriptionAccountView[]).flatMap((account, index) =>
    account.paused || isUnusedDefaultAccount(account) ? [] : [{ account, number: index + 1 }],
  );
}

export function useGroupMemberAccounts(
  providerId: string | null,
  deviceId: string | null,
  enabled: boolean,
  options?: { poolKind?: SubscriptionProvider; pluginEngine?: boolean },
): { accounts: GroupMemberAccount[] | null; loading: boolean } {
  const pool = enabled && providerId && (
    options?.pluginEngine
      ? isPluginEngineProviderIdShape(providerId)
      : options?.poolKind
        ? isSubscriptionPoolProviderIdShape(providerId)
        : isSubscriptionProvider(providerId)
  ) ? providerId : null;
  const changeProviderId = options?.poolKind ?? pool;
  const observed = useLiveQuotaForeground(pool !== null) && pool !== null ? pool : null;
  const reconnectEpoch = useDeviceLinkReconnectEpoch(
    observed && deviceId ? deviceId : undefined,
    observed && deviceId ? true : undefined,
  );
  const owner = getDataOwnerGeneration();
  const key = `${deviceId ?? ''}\n${pool ?? ''}`;
  const activeRead = useRef<{ key: string; result: Promise<unknown> } | null>(null);
  const [loaded, setLoaded] = useState<{
    key: string;
    owner: typeof owner;
    accounts: GroupMemberAccount[] | null;
  } | null>(null);
  useEffect(() => {
    if (!pool) setLoaded(null);
  }, [pool]);
  useEffect(() => {
    if (!observed) return;
    let disposed = false;
    let pending = false;
    let queued = false;
    const readKey = JSON.stringify([owner.dataOwnerId, owner.generation, deviceId, observed]);
    const refresh = async () => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      if (pending) { queued = true; return; }
      pending = true;
      try {
        let reading = activeRead.current;
        if (reading?.key === readKey) {
          queued = true;
        } else {
          const command = { action: 'read', providerId: observed } as const;
          reading = { key: readKey, result: deviceId
            ? window.electronAPI.deviceLink.invoke(deviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [command])
            : window.electronAPI.subscriptionAccounts.command(command) };
          activeRead.current = reading;
          const settled = () => { if (activeRead.current === reading) activeRead.current = null; };
          void reading.result.then(settled, settled);
        }
        const result = await reading.result;
        if (disposed || queued || !isDataOwnerGenerationCurrent(owner)) return;
        setLoaded({ key, owner, accounts: listedAccounts(result, observed) });
      } catch {
        if (disposed || queued || !isDataOwnerGenerationCurrent(owner)) return;
        setLoaded(previous => previous?.key === key && previous.owner === owner
          ? previous
          : { key, owner, accounts: null });
      } finally {
        pending = false;
        if (queued && !disposed && isDataOwnerGenerationCurrent(owner)) {
          queued = false;
          void refresh();
        }
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), REFRESH_MS);
    const matchesChange = (payloadProviderId: unknown) =>
      payloadProviderId === observed || payloadProviderId === changeProviderId;
    const offChanged = deviceId
      ? window.electronAPI.deviceLink.onRemotePush?.((push, stamp) => {
          if (push.deviceId === deviceId && push.channel === 'subscription-accounts:changed' &&
              matchesChange((push.payload as { providerId?: unknown } | null)?.providerId) &&
              isDeviceLinkRemotePushCurrent(push, stamp)) void refresh();
        })
      : window.electronAPI.subscriptionAccounts.onChanged((event) => {
          if (matchesChange(event.providerId)) void refresh();
        });
    return () => {
      disposed = true;
      window.clearInterval(timer);
      offChanged?.();
    };
  }, [observed, changeProviderId, deviceId, key, owner, reconnectEpoch]);
  const current = pool && loaded?.key === key && isDataOwnerGenerationCurrent(loaded.owner)
    ? loaded
    : null;
  return { accounts: current?.accounts ?? null, loading: pool !== null && current === null };
}

export function GroupMemberAccountList({
  accounts,
  providerId,
  hideAccountNames = false,
}: {
  accounts: GroupMemberAccount[];
  providerId: string;
  hideAccountNames?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  const nowMs = Date.now();
  const groupPool = computeSettingsAccountsPool(
    accounts.map((item) => item.account),
    providerId,
    nowMs,
  );
  const shareById = new Map(
    (groupPool?.members ?? []).map((member) => [member.id, member.sharePercent]),
  );
  return (
    <div className="space-y-2">
    <PoolQuotaSummaryBanner pool={groupPool} nowMs={nowMs} className="mx-4 mt-1" />
    <QuotaWindowSubgridContext.Provider value={true}>
      <div className={cn('grid gap-x-4', QUOTA_WINDOW_COLUMNS)}>
        {accounts.map(({ account, number }) => {
          const name =
            account.identity || t('providerGroup.member.accountFallback', { index: number });
          const usage = buildSubscriptionAccountUsageCard(account.usage, t, nowMs, locale);
          const status = account.paused
            ? t('providerGroup.member.status.paused')
            : account.status === 'ready'
              ? usage
                ? null
                : t('quotaCard.noWindows')
              : t(
                  `subscriptionAccounts.${account.status === 'signed-out' ? 'signedOut' : account.status}`,
                );
          return (
            <div
              key={account.id}
              data-testid="provider-group-member-account"
              className={cn(
                'col-span-full grid grid-cols-subgrid [&>*]:col-span-full',
                !usage && 'pb-2',
                account.paused && 'opacity-60',
              )}
            >
              {(!hideAccountNames || status) && (
                <div className="flex min-w-0 items-baseline gap-2 px-4 pt-1">
                  {!hideAccountNames && (
                    <span
                      title={name}
                      className="min-w-0 truncate text-13 font-medium text-[var(--text-primary)]"
                    >
                      {name}
                    </span>
                  )}
                  {groupPool?.hasWeightedCapacity && (shareById.get(account.id) ?? 0) > 0 && (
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
                </div>
              )}
              {usage && (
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
