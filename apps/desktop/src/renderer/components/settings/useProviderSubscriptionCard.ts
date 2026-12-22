import { useLiveQuotaForeground } from '@/hooks/useLiveQuotaForeground';
import { useProviderAccountUsage } from '@/hooks/useProviderAccountUsage';
import { isKimiCodingProviderView } from '../../../shared/kimiCodingUsage';
import { isOpenCodeGoProviderView } from '../../../shared/opencodeGoUsage';
import { useEffect } from 'react';
import { useMinuteClock } from '@/hooks/useMinuteClock';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { ProviderView } from '@cindy/model-providers';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';
import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import {
  useAccountUsage,
  requestCodexAccountRefresh,
  type RateLimitSnapshot,
} from '@/hooks/useAccountUsage';
import { useCodexRateLimits, requestCodexRateLimitsRefresh } from '@/hooks/useCodexRateLimits';
import {
  useClaudeSubscriptionUsage,
  requestClaudeSubscriptionRefresh,
} from '@/hooks/useClaudeSubscriptionUsage';
import {
  useRemoteClaudeSubscriptionUsage,
  requestRemoteClaudeSubscriptionRefresh,
} from '@/hooks/useRemoteClaudeSubscriptionUsage';
import { useDeviceLinkReconnectEpoch } from '@/features/device-link/useDeviceLinkReconnectEpoch';
import {
  selectRemoteCodexAccountUsage,
  useRemoteCodexAccountUsage,
  useRemoteCodexRefreshState,
  requestRemoteCodexLiveRefresh,
  useRemoteCodexRateLimits,
  useRemoteXaiSubscriptionUsage,
  requestRemoteCodexAccountRefresh,
  requestRemoteCodexRateLimitsRefresh,
  requestRemoteXaiSubscriptionRefresh,
} from '@/hooks/useRemoteDeviceUsage';
import {
  useXaiSubscriptionUsage,
  requestXaiSubscriptionRefresh,
} from '@/hooks/useXaiSubscriptionUsage';
import { isXaiWeeklyUsageCurrent } from '../../../shared/xaiSubscriptionUsage';
import { providerUsageReaderSource } from '../new-chat/useProviderWeeklyQuota';
import {
  buildOpenCodeGoUsageCard,
  buildKimiUsageCard,
  buildClaudeUsageCard,
  buildCodexUsageCard,
  buildXaiUsageCard,
  type UsageCardAccount,
} from '../status/usageCardModel';

export function buildSettingsCodexUsageCard(
  snapshot: MobileCodexRateLimitsResult | null,
  account: RateLimitSnapshot | null,
  t: TFunction,
  nowMs: number,
  locale?: string,
): UsageCardAccount {
  const nativeAccountId = snapshot?.account.accountId;
  const mirrorAccountId = account?.accountId;
  const sameAccount = nativeAccountId && mirrorAccountId && (
    nativeAccountId === mirrorAccountId ||
    (nativeAccountId.startsWith('…') && nativeAccountId === `…${mirrorAccountId.slice(-6)}`)
  );
  const fallback = !snapshot || sameAccount
    ? account
    : null;
  const direct = snapshot
    ? matchCodexBucketForModel(
        snapshot.rateLimitsByLimitId ?? {
          [snapshot.rateLimits.limitId ?? 'codex']: snapshot.rateLimits,
        },
        undefined,
        nowMs,
      )
    : null;
  const quota =
    snapshot?.rateLimitsByLimitId != null
      ? direct
      : direct?.primary || direct?.secondary
        ? direct
        : fallback;
  const planType = [snapshot?.account.planType, direct?.planType, fallback?.planType].find(
    (value) =>
      typeof value === 'string' && value.trim() && value.trim().toLowerCase() !== 'unknown',
  );
  const credits = fallback?.credits;
  return buildCodexUsageCard(
    quota || planType ? { ...quota, planType, credits } : null,
    null,
    t,
    nowMs,
    locale,
  );
}

export function useProviderSubscriptionCard(
  provider?: ProviderView,
  options: { live?: boolean } = {},
): UsageCardAccount | null {
  const { t, i18n } = useTranslation();
  const source = provider ? providerUsageReaderSource({ ...provider, suspended: false }) : null;
  const providerId = provider?.id ?? 'openai';
  const { snapshot, failed, refreshing, refresh } = useCodexRateLimits(source === 'codex', providerId, options);
  const account = useAccountUsage(
    undefined,
    source === 'codex' ? 'codex' : undefined,
    'app-server',
    undefined,
    providerId,
    options,
  );
  const claude = useClaudeSubscriptionUsage(source === 'claude', providerId, options);
  const xai = useXaiSubscriptionUsage(source === 'xai', providerId, options);
  const nowMs = useMinuteClock(!!source);
  useEffect(() => {
    if (!options.live && source === 'xai' && !isXaiWeeklyUsageCurrent(xai, nowMs)) requestXaiSubscriptionRefresh(providerId);
  }, [source, xai, nowMs, providerId, options.live]);
  if (source === 'codex' && (snapshot || account || failed)) {
    const card = buildSettingsCodexUsageCard(
      snapshot,
      account,
      t,
      nowMs,
      i18n?.resolvedLanguage ?? i18n?.language,
    );
    if (failed) card.refreshFailure = { retry: refresh, retrying: refreshing };
    return card;
  }
  if (source === 'claude' && claude) return buildClaudeUsageCard(claude, t);
  if (source === 'xai' && xai) return buildXaiUsageCard(xai, null, t, nowMs);
  return null;
}

function useRemoteProviderSubscriptionCard(
  provider: ProviderView | undefined,
  deviceId: string | null,
  groupLive: boolean,
  refreshEpoch: number,
): UsageCardAccount | null {
  const { t, i18n } = useTranslation();
  const source = provider && deviceId ? providerUsageReaderSource({ ...provider, suspended: false }) : null;
  const providerId = provider?.id ?? 'openai';
  const liveObservation = groupLive ? { live: true, refreshEpoch } : { live: false };
  const codex = useRemoteCodexAccountUsage(source === 'codex' ? deviceId : null, providerId, { live: !groupLive, groupLive, refreshEpoch });
  const codexRefresh = useRemoteCodexRefreshState(source === 'codex' && !groupLive ? deviceId : null, providerId);
  const limits = useRemoteCodexRateLimits(groupLive && source === 'codex' ? deviceId : null, providerId);
  const claude = useRemoteClaudeSubscriptionUsage(source === 'claude' ? deviceId : null, providerId, liveObservation);
  const xai = useRemoteXaiSubscriptionUsage(source === 'xai' ? deviceId : null, providerId, liveObservation);
  const nowMs = useMinuteClock(!!source);
  if (source === 'codex') {
    const account = selectRemoteCodexAccountUsage(codex, 'app-server');
    if (!groupLive) {
      if (!account && !codexRefresh.failed) return null;
      const card = buildCodexUsageCard(account, null, t, nowMs, i18n?.resolvedLanguage ?? i18n?.language);
      if (codexRefresh.failed && deviceId) card.refreshFailure = {
        retry: () => requestRemoteCodexLiveRefresh(deviceId, providerId), retrying: codexRefresh.refreshing,
      };
      return card;
    }
    return limits || account
      ? buildSettingsCodexUsageCard(limits, account, t, nowMs, i18n?.resolvedLanguage ?? i18n?.language)
      : null;
  }
  if (source === 'claude' && claude) return buildClaudeUsageCard(claude, t);
  if (source === 'xai' && xai) return buildXaiUsageCard(xai, null, t, nowMs);
  return null;
}

export { useLiveQuotaForeground };

export function useDeviceProviderSubscriptionCard(
  provider: ProviderView | undefined,
  deviceId: string | null,
  options: { live?: boolean; active?: boolean } = {},
): UsageCardAccount | null {
  const foreground = useLiveQuotaForeground(options.live === true);
  const active = !options.live || (options.active !== false && foreground);
  const activeProvider = active ? provider : undefined;
  const source = activeProvider
    ? providerUsageReaderSource({ ...activeProvider, suspended: false })
    : null;
  const providerId = activeProvider?.id;
  const epoch = useDeviceLinkReconnectEpoch(
    options.live && source ? deviceId ?? undefined : undefined,
    options.live ? true : undefined,
  );
  const local = useProviderSubscriptionCard(deviceId === null ? activeProvider : undefined, {
    live: options.live === true,
  });
  const remote = useRemoteProviderSubscriptionCard(
    deviceId === null ? undefined : activeProvider,
    deviceId,
    options.live === true,
    epoch,
  );
  useEffect(() => {
    if (!options.live || !source || !providerId) return;
    const timer = window.setInterval(
      () => refreshSubscriptionCard(source, providerId, deviceId, { background: true }),
      15_000,
    );
    return () => window.clearInterval(timer);
  }, [options.live, source, providerId, deviceId]);
  const { t } = useTranslation();
  const opencodeGo = useProviderAccountUsage(
    provider && isOpenCodeGoProviderView(provider) ? provider : undefined,
    undefined,
    deviceId,
    { live: options.live === true, active, refreshEpoch: epoch },
  );
  const kimi = useProviderAccountUsage(
    deviceId && isKimiCodingProviderView(provider) ? provider : undefined,
    undefined,
    deviceId,
    { live: options.live === true, active, refreshEpoch: epoch },
  );
  if (opencodeGo.supported) {
    const snapshot = opencodeGo.result?.status === 'ready' ? opencodeGo.result.snapshot : null;
    const card = buildOpenCodeGoUsageCard(
      snapshot?.kind === 'opencode-go-quota' ? snapshot : null,
      t,
    );
    if (opencodeGo.result?.status === 'unavailable') {
      card.emptyText = t(`providerAccountUsage.error.${opencodeGo.result.error}`);
    }
    if (opencodeGo.result?.status === 'ready' && opencodeGo.result.stale) {
      card.notices = [{ text: t('providerAccountUsage.kimi.stale'), tone: 'warn' }];
    }
    return card;
  }
  if (deviceId && kimi.supported) {
    const snapshot = kimi.result?.status === 'ready' ? kimi.result.snapshot : null;
    const card = buildKimiUsageCard(snapshot?.kind === 'kimi-coding-quota' ? snapshot : null, t);
    if (kimi.result?.status === 'unavailable') card.emptyText = t(`providerAccountUsage.kimi.error.${kimi.result.error}`);
    if (kimi.result?.status === 'ready' && kimi.result.stale) card.notices = [{ text: t('providerAccountUsage.kimi.stale'), tone: 'warn' }];
    return card;
  }
  return deviceId === null ? local : remote;
}

function refreshSubscriptionCard(
  source: NonNullable<ReturnType<typeof providerUsageReaderSource>>,
  providerId: string,
  deviceId: string | null,
  scheduling?: { background?: boolean },
): void {
  if (deviceId) {
    if (source === 'codex') {
      requestRemoteCodexRateLimitsRefresh(deviceId, providerId, false, scheduling);
      requestRemoteCodexAccountRefresh(deviceId, providerId, false, scheduling);
    } else if (source === 'claude') {
      requestRemoteClaudeSubscriptionRefresh(deviceId, providerId, false, scheduling);
    } else if (source === 'xai') requestRemoteXaiSubscriptionRefresh(deviceId, providerId, false, scheduling);
  } else if (source === 'codex') {
    requestCodexRateLimitsRefresh(providerId);
    requestCodexAccountRefresh(providerId, true);
  } else if (source === 'claude') requestClaudeSubscriptionRefresh(providerId, true);
  else if (source === 'xai') requestXaiSubscriptionRefresh(providerId, true);
}
