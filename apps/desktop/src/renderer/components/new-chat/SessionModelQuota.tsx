import { useEffect, useReducer } from 'react';
import { useTranslation } from 'react-i18next';
import { extractAccountQuotaState } from '@cindy/maker-shared/quota-pool-math';
import type { BalanceAccountUsage } from '@cindy/maker-shared/mixed-balance';
import type { ProviderView } from '@cindy/model-providers';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { useCodexRateLimits } from '@/hooks/useCodexRateLimits';
import { useClaudeSubscriptionUsage } from '@/hooks/useClaudeSubscriptionUsage';
import { remainingPercentLabel } from '@/lib/quotaHeadline';
import { QuotaLeftPie } from '../status/MixedBalanceCard';
import { quotaWindowLabel } from '../status/usageCardModel';
import { sessionAccountUsage, useSessionQuotaAccount } from './SessionSubscriptionAccount';
import { localCodexQuotaView, providerUsageReaderSource } from './useProviderWeeklyQuota';

interface QuotaLabelProps {
  modelId: string;
  compact: boolean;
}

interface SessionModelQuotaProps extends QuotaLabelProps {
  providerId?: string | null;
  provider?: ProviderView;
  deviceId?: string | null;
}

export function SessionModelQuota({ id, ...props }: SessionModelQuotaProps & { id: string }) {
  return <span id={id} className="contents"><SessionQuotaValue {...props} /></span>;
}

function SessionQuotaValue({ providerId, provider, deviceId, ...label }: SessionModelQuotaProps) {
  const visible = useWindowShown();
  const account = useSessionQuotaAccount(providerId, deviceId ?? null);
  if (!visible || !account) return null;
  if (account.state === 'legacy') {
    if (deviceId || !provider || provider.id !== providerId || provider.removed) return null;
    const source = providerUsageReaderSource(provider);
    if (source === 'codex' && account.providerId === 'openai') return <CodexQuota {...label} providerId={provider.id} />;
    if (source === 'claude' && account.providerId === 'anthropic') return <ClaudeQuota {...label} providerId={provider.id} />;
    return null;
  }
  if (account.state === 'bound') {
    const member = account.account;
    if (member.kind === 'apiKey' || member.paused || member.blocked ||
      (member.status !== 'ready' && member.status !== 'limited')) return null;
  }
  const usage = sessionAccountUsage(account)?.usage;
  return usage ? <QuotaLabel {...label} usage={usage} /> : null;
}

function CodexQuota({ providerId, ...label }: QuotaLabelProps & { providerId: string }) {
  const { snapshot, failed } = useCodexRateLimits(true, providerId, { live: true });
  const buckets = !failed && localCodexQuotaView(snapshot)?.buckets;
  return buckets ? <QuotaLabel {...label} usage={{ codex: { buckets } }} /> : null;
}

function ClaudeQuota({ providerId, ...label }: QuotaLabelProps & { providerId: string }) {
  const claude = useClaudeSubscriptionUsage(true, providerId, { live: true });
  return claude ? <QuotaLabel {...label} usage={{ claude }} /> : null;
}

function QuotaLabel({ modelId, compact, usage }: QuotaLabelProps & { usage: BalanceAccountUsage }) {
  const { t } = useTranslation();
  const now = Date.now();
  const quota = extractAccountQuotaState({ usage, model: { id: modelId } }, now);
  const nextReset = quota?.levelWindows.reduce((next, window) => Math.min(next, window.resetsAtMs ?? Infinity), Infinity);
  const [tick, refresh] = useReducer(value => value + 1, 0);
  useEffect(() => {
    if (!nextReset || !Number.isFinite(nextReset)) return;
    const timer = window.setTimeout(refresh, Math.min(2_147_483_647, Math.max(1, Math.ceil(nextReset - Date.now()))));
    return () => window.clearTimeout(timer);
  }, [nextReset, tick]);

  if (!quota) return null;
  const remaining = remainingPercentLabel(quota.usableNowPercent);
  const details = [quota.shortWindow, quota.mainWindow].flatMap(window => window
    ? [t('todaySpend.codex.windowSegment', {
        label: quotaWindowLabel(window.windowMinutes, t),
        remaining: `${remainingPercentLabel(window.remainingPercent)}%`,
      })]
    : []).join(' · ');
  return (
    <span title={details} className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-12 font-normal tabular-nums text-[var(--text-secondary)]">
      <span className="sr-only">{details}</span>
      {compact && <QuotaLeftPie percent={quota.usableNowPercent} />}
      <span aria-hidden>{compact ? `${remaining}%` : t('quotaCard.remainingPercent', { percent: remaining })}</span>
    </span>
  );
}
