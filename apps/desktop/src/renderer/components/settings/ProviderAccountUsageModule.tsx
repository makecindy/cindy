import { isMiniMaxPlanProvider } from '../../../shared/minimaxPlanUsage';
import { isVercelGatewayProvider } from '../../../shared/vercelGatewayUsage';
import { isCopilotUsageProvider } from '../../../shared/copilotUsage';
import { useState } from 'react';
import { PROVIDER_ACCOUNT_USAGE_AGENTS, isZhipuCodingPlanRoute, type ProviderAccountUsageError, type ProviderAccountUsageSnapshot } from '../../../shared/providerAccountUsage';

import { isCommandCodeProviderView } from '../../../shared/commandCodeUsage';
import { isKimiCodingProviderView } from '../../../shared/kimiCodingUsage';
import { isOpenCodeGoProviderView } from '../../../shared/opencodeGoUsage';
import { useTranslation } from 'react-i18next';

import type { AgentKind, ProviderView } from '@cindy/model-providers';

import {
  getProviderAccountUsageDashboardUrlView,
  hasDeepSeekOfficialRouteView,
  isMimoTokenPlanProviderView,
  isZhipuCodingPlanProviderView,
  isBailianPersonalProviderView,
  isQianfanPersonalProviderView,
  isBailianCodingProviderView,
  isOpenDesignUsageProvider,
  OPEN_DESIGN_CONSOLE_USAGE_URL,
} from '../../lib/providerAccountUsageView';
import { isStepFunPlanProvider } from '../../../shared/stepFunPlanUsage';
import { useProviderAccountUsage } from '../../hooks/useProviderAccountUsage';
import { Button } from '../ui/button';
import { QuotaHoverCard } from '../status/QuotaHoverCard';
import { buildMiniMaxPlanUsageCard, buildCopilotUsageCard, buildBailianCodingUsageCard, buildBailianPersonalUsageCard, buildQianfanPersonalUsageCard, buildCommandCodeUsageCard, buildDeepSeekUsageCard, buildMimoTokenPlanUsageCard, buildZhipuUsageCard, buildKimiUsageCard, buildOpenCodeGoUsageCard, buildStepFunPlanUsageCard, buildVercelGatewayUsageCard } from '../status/usageCardModel';
import { useProvidersPageApi } from './providersPageApi';

function selectUsageCard(provider: ProviderView | undefined, local: boolean, canConnectQianfan: boolean, agent?: AgentKind) {
  if (local && provider?.connected && !provider.suspended && !provider.removed && isCopilotUsageProvider(provider, agent)) return 'copilot';
  if (local && canConnectQianfan && isQianfanPersonalProviderView(provider, agent)) return 'qianfan';
  if (local && isStepFunPlanProvider(provider, agent)) return 'stepFun';
  if (local && isBailianCodingProviderView(provider, agent)) return 'bailianCoding';
  if (local && isBailianPersonalProviderView(provider, agent)) return 'bailian';
  if (local && isMimoTokenPlanProviderView(provider, agent)) return 'mimo';
  if (local && isMiniMaxPlanProvider(provider, agent)) return 'minimax';
  if (local && isVercelGatewayProvider(provider, agent)) return 'vercel';
  for (const runtime of agent ? [agent] : PROVIDER_ACCOUNT_USAGE_AGENTS) {
    if (!provider?.routing[runtime] || provider.routing[runtime]?.disabled) continue;
    if (isKimiCodingProviderView(provider, runtime)) return 'kimi';
    if (isOpenCodeGoProviderView(provider, runtime)) return 'opencodeGo';
    if (isCommandCodeProviderView(provider, runtime)) return 'commandCode';
    if (hasDeepSeekOfficialRouteView(provider, runtime)) return 'deepSeek';
    if (isZhipuCodingPlanRoute(provider.routing[runtime])) return 'zhipu';
  }
  if (!agent && isZhipuCodingPlanProviderView(provider)) return 'zhipu';
  return null;
}

const CARD_FOR_USAGE_KIND = {
  'copilot-quota': 'copilot',
  'qianfan-personal-quota': 'qianfan',
  'stepfun-plan-quota': 'stepFun',
  'bailian-coding-quota': 'bailianCoding',
  'bailian-personal-quota': 'bailian',
  'mimo-token-plan-quota': 'mimo',
  'minimax-plan-quota': 'minimax',
  'kimi-coding-quota': 'kimi',
  'opencode-go-quota': 'opencodeGo',
  'command-code-quota': 'commandCode',
  'deepseek-balance': 'deepSeek',
  'vercel-gateway-credits': 'vercel',
  'zhipu-coding-plan-quota': 'zhipu',
} as const satisfies Record<ProviderAccountUsageSnapshot['kind'], string>;

interface ProviderAccountUsageModuleProps {
  provider?: ProviderView;
  showProviderName?: boolean;
  reader?: Parameters<typeof useProviderAccountUsage>[4];
}

export function ProviderAccountUsageModule(props: ProviderAccountUsageModuleProps) {
  return <ProviderAccountUsageContent key={props.provider?.id} {...props} />;
}

function ProviderAccountUsageContent({ provider, reader, showProviderName = false }: ProviderAccountUsageModuleProps) {
  const pageApi = useProvidersPageApi();
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const canConnectQianfan = !!pageApi.maker?.setQianfanQuotaConnection;
  const fallbackCard = selectUsageCard(provider, !reader, canConnectQianfan);
  const usage = useProviderAccountUsage(fallbackCard ? provider : undefined, undefined, null, {}, reader);
  const usageKind = usage.result?.status === 'ready' ? usage.result.snapshot.kind
    : usage.result?.status === 'unavailable' ? usage.result.usageKind : undefined;
  const card = (usageKind ? CARD_FOR_USAGE_KIND[usageKind] : undefined) ?? fallbackCard;
  const copilot = card === 'copilot';
  const qianfan = card === 'qianfan';
  const stepFun = card === 'stepFun';
  const bailianCoding = card === 'bailianCoding';
  const bailian = card === 'bailian';
  const mimo = card === 'mimo';
  const minimax = card === 'minimax';
  const kimi = card === 'kimi';
  const opencodeGo = card === 'opencodeGo';
  const commandCode = card === 'commandCode';
  const deepSeek = card === 'deepSeek';
  const vercel = card === 'vercel';
  const balanceCard = deepSeek || vercel;
  const [bailianBusy, setBailianBusy] = useState(false);
  const [bailianFailure, setBailianFailure] = useState<ProviderAccountUsageError | null>(null);
  async function setBailianConnection(action: 'connect' | 'confirm' | 'disconnect', confirmationId?: string) {
    if (!provider?.id || bailianBusy) return;
    setBailianBusy(true);
    setBailianFailure(null);
    try {
      const result = await pageApi.maker.setBailianQuotaConnection({ providerId: provider.id, action, ...(confirmationId ? { confirmationId } : {}) });
      const refreshFromDisconnectEvent = bailian && action === 'disconnect' && pageApi.maker?.onBailianQuotaChanged;
      if (!refreshFromDisconnectEvent) {
        if (result.status === 'unavailable' && (action === 'connect' || result.error !== 'no-credentials')) setBailianFailure(result.error);
        usage.refresh();
      }
    } catch {
      setBailianFailure('unknown');
    } finally { setBailianBusy(false); }
  }
  const [qianfanBusy, setQianfanBusy] = useState(false);
  const [qianfanFailure, setQianfanFailure] = useState<ProviderAccountUsageError | null>(null);
  async function setQianfanConnection(action: 'connect' | 'disconnect') {
    if (!provider?.id || qianfanBusy) return;
    setQianfanBusy(true);
    setQianfanFailure(null);
    try {
      const result = await pageApi.maker.setQianfanQuotaConnection?.({ providerId: provider.id, action });
      if (result?.status === 'unavailable' && result.error !== 'no-credentials') setQianfanFailure(result.error);
      usage.refresh();
    } catch {
      setQianfanFailure('unknown');
    } finally { setQianfanBusy(false); }
  }
  const dashboardAgent = PROVIDER_ACCOUNT_USAGE_AGENTS.find(agent => card && selectUsageCard(provider, !reader, canConnectQianfan, agent) === card);
  const dashboardUrl = usage.result?.dashboardUrl ?? (dashboardAgent ? getProviderAccountUsageDashboardUrlView(provider, dashboardAgent) : undefined);
  if (!card) {
    if (isOpenDesignUsageProvider(provider)) {
      return (
        <div
          data-testid="provider-usage-module"
          data-slot="provider-account-usage"
          className="border-t px-1 py-2"
          style={{ borderColor: 'var(--settings-theme-card-border)' }}
        >
          <div className="px-1 py-1">
            <Button
              data-settings-search-action="Open the Open Design console usage page"
              variant="secondary"
              tone="quiet"
              size="sm"
              onClick={() => void pageApi.openExternal(OPEN_DESIGN_CONSOLE_USAGE_URL)}
            >
              {t('providerAccountUsage.openDesign.usage')}
            </Button>
          </div>
        </div>
      );
    }
    return null;
  }
  if ((minimax || vercel) && usage.result?.status === 'unsupported') return null;
  const snapshot = usage.result?.status === 'ready' ? usage.result.snapshot : null;
  const balanceFetchedAt = snapshot && (snapshot.kind === 'deepseek-balance' || snapshot.kind === 'vercel-gateway-credits') ? new Date(snapshot.fetchedAt) : null;
  const showBalanceRefreshError = balanceCard && usage.result?.status === 'ready'
    && usage.result.stale && usage.result.error !== undefined;
  const showBalanceRefresh = deepSeek || usage.result?.status === 'unavailable'
    || (usage.result?.status === 'ready' && usage.result.stale);
  const codingBinding = usage.result?.bailianCodingBinding;
  const codingError = bailianFailure ?? (usage.result?.status === 'unavailable' ? usage.result.error : null);
  const qianfanError = qianfanFailure ?? (usage.result?.status === 'unavailable' ? usage.result.error : null);
  const errorText = qianfan && (qianfanError === 'no-credentials' || qianfanError === 'auth' || qianfanError === 'updating')
    ? t('providerAccountUsage.qianfan.note')
    : qianfan && qianfanError
    ? t(`providerAccountUsage.error.${qianfanError}`)
    : bailianCoding
    ? codingError === 'bailian-confirmation-required' ? null
      : codingError === 'official-cli-missing' ? t('providerAccountUsage.bailian.cliMissing')
      : codingError ? t(`providerAccountUsage.bailian.error.${codingError}`) : null
    : bailian && bailianFailure === 'official-cli-missing'
    ? t('providerAccountUsage.bailian.cliMissing')
    : bailian && bailianFailure
      ? t(`providerAccountUsage.bailian.error.${bailianFailure}`)
      : bailian && usage.result?.status === 'unavailable'
        ? t(`providerAccountUsage.bailian.error.${usage.result.error}`)
      : usage.result?.status === 'unavailable'
      ? t(`providerAccountUsage.${mimo ? 'mimo.' : kimi ? 'kimi.' : ''}error.${usage.result.error}`)
      : null;
  const account = copilot
    ? buildCopilotUsageCard(snapshot?.kind === 'copilot-quota' ? snapshot : null, t, Date.now(), locale)
    : qianfan
    ? buildQianfanPersonalUsageCard(snapshot?.kind === 'qianfan-personal-quota' ? snapshot : null, t, locale)
    : bailianCoding
    ? buildBailianCodingUsageCard(snapshot?.kind === 'bailian-coding-quota' ? snapshot : null, t, locale)
    : bailian
    ? buildBailianPersonalUsageCard(snapshot?.kind === 'bailian-personal-quota' ? snapshot : null, t)
    : mimo
    ? buildMimoTokenPlanUsageCard(snapshot?.kind === 'mimo-token-plan-quota' ? snapshot : null, t, Date.now(), locale)
    : minimax
    ? buildMiniMaxPlanUsageCard(snapshot?.kind === 'minimax-plan-quota' ? snapshot : null, t, Date.now())
    : kimi
    ? buildKimiUsageCard(snapshot?.kind === 'kimi-coding-quota' ? snapshot : null, t)
    : opencodeGo
    ? buildOpenCodeGoUsageCard(snapshot?.kind === 'opencode-go-quota' ? snapshot : null, t)
    : stepFun
    ? buildStepFunPlanUsageCard(snapshot?.kind === 'stepfun-plan-quota' ? snapshot : null, t, locale)
    : commandCode
    ? buildCommandCodeUsageCard(snapshot?.kind === 'command-code-quota' ? snapshot : null, t, Date.now(), locale)
    : vercel
    ? buildVercelGatewayUsageCard(snapshot?.kind === 'vercel-gateway-credits' ? snapshot : null, t, Date.now(), locale)
    : deepSeek
    ? buildDeepSeekUsageCard(snapshot?.kind === 'deepseek-balance' ? snapshot : null, t, locale)
    : buildZhipuUsageCard(snapshot?.kind === 'zhipu-coding-plan-quota' ? snapshot : null, t);
  if (errorText && !snapshot) account.emptyText = errorText;
  if (minimax && showProviderName && provider?.name) account.title = provider.name;
  if (!bailian && !kimi && usage.result?.status === 'ready' && usage.result.agent) {
    account.identity ??=
      usage.result.agent === 'claude-code'
        ? 'Claude Code'
        : usage.result.agent === 'codex'
          ? 'Codex'
          : 'Pi';
  }

  if ((copilot || bailian || bailianCoding || mimo || minimax || kimi || opencodeGo || commandCode || stepFun) && usage.result?.status === 'ready' && usage.result.stale) {
    account.notices = [{ text: t('providerAccountUsage.kimi.stale'), tone: 'warn' }];
  }

  return (
    <div
      data-testid="provider-usage-module"
      data-slot="provider-account-usage"
      className="border-t px-1 py-2"
      style={{ borderColor: 'var(--settings-theme-card-border)' }}
    >
      <QuotaHoverCard
        variant="embedded"
        account={account}
        dashboardLabel={minimax || vercel ? undefined : copilot ? t('providerAccountUsage.copilot.dashboard') : qianfan ? t('todaySpend.openProxyUsage') : bailian || bailianCoding ? t('providerAccountUsage.bailian.dashboard') : opencodeGo || commandCode ? undefined : mimo ? t('providerAccountUsage.mimo.usage') : kimi ? t('providerAccountUsage.kimi.usage') : stepFun ? 'Step Plan' : deepSeek ? t('providerAccountUsage.openDashboard') : t('providerAccountUsage.zhipuCodingPlan.usage')}
        onOpenDashboard={!minimax && !vercel && !opencodeGo && !commandCode && dashboardUrl ? () => void pageApi.openExternal(dashboardUrl) : undefined}
      >
        {qianfan && <div className="flex flex-wrap items-center gap-2 px-4 pb-2">
          {snapshot && <p className="w-full text-xs text-muted-foreground">{t('providerAccountUsage.qianfan.note')}</p>}
          {snapshot?.kind !== 'qianfan-personal-quota' &&
            <Button data-settings-search-action="Open the Baidu Qianfan authorization window to read personal plan quota" variant="secondary" tone="quiet" size="sm" disabled={qianfanBusy} onClick={() => void setQianfanConnection('connect')}>{t('providerAccountUsage.qianfan.connect')}</Button>}
          {(snapshot?.kind === 'qianfan-personal-quota' || (usage.result?.status === 'unavailable' && usage.result.error !== 'no-credentials')) &&
            <Button data-settings-search-action="Disconnect the Baidu Qianfan personal plan quota session" variant="secondary" tone="quiet" size="sm" disabled={qianfanBusy} onClick={() => void setQianfanConnection('disconnect')}>{t('providerAccountUsage.qianfan.disconnect')}</Button>}
        </div>}
        {bailian && <div className="flex flex-wrap items-center gap-2 px-4 pb-2">
          <p className="w-full text-xs text-muted-foreground">{t('providerAccountUsage.bailian.note')}</p>
          {snapshot?.kind === 'bailian-personal-quota' ? <>
            <Button data-settings-search-action="Refresh the connected Bailian account quota" variant="secondary" tone="quiet" size="sm" disabled={usage.busy || bailianBusy} onClick={usage.refresh}>{t('providerAccountUsage.kimi.refresh')}</Button>
            <Button data-settings-search-action="Disconnect the Bailian account quota session" variant="secondary" tone="quiet" size="sm" disabled={bailianBusy} onClick={() => void setBailianConnection('disconnect')}>{t('providerAccountUsage.bailian.disconnect')}</Button>
          </> : <>
            <Button data-settings-search-action="Connect the Bailian account to read its quota" variant="secondary" tone="quiet" size="sm" disabled={bailianBusy} onClick={() => void setBailianConnection('connect')}>{t('providerAccountUsage.bailian.connect')}</Button>
            {usage.result?.status === 'unavailable' && usage.result.error !== 'no-credentials' &&
              <Button data-settings-search-action="Disconnect the Bailian account quota session after a failed read" variant="secondary" tone="quiet" size="sm" disabled={bailianBusy} onClick={() => void setBailianConnection('disconnect')}>{t('providerAccountUsage.bailian.disconnect')}</Button>}
          </>}
        </div>}
        {balanceCard && usage.supported && (deepSeek || usage.result) && (
          <div className="flex flex-wrap items-center gap-2 px-4 pb-2">
            {showBalanceRefresh && (
              <Button
                data-settings-search-action="Refresh the connected DeepSeek or Vercel AI Gateway balance"
                variant="secondary"
                tone="quiet"
                size="sm"
                disabled={usage.busy}
                onClick={usage.refresh}
              >
                {t('providerAccountUsage.deepSeek.refresh')}
              </Button>
            )}
            <div role="status" className="text-xs text-muted-foreground">
              {balanceFetchedAt && (
                <time dateTime={balanceFetchedAt.toISOString()} className="tabular-nums">
                  {t('providerAccountUsage.deepSeek.lastSuccessfulRead', {
                    time: new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' }).format(balanceFetchedAt),
                  })}
                </time>
              )}
              {showBalanceRefreshError && <div>{t('providerAccountUsage.deepSeek.refreshFailed')}</div>}
            </div>
          </div>
        )}
        {(mimo || ((minimax || copilot) && (usage.result?.status === 'unavailable' || (usage.result?.status === 'ready' && usage.result.stale))) || kimi || opencodeGo || commandCode || stepFun) && <div className="px-4 pb-2"><Button variant="secondary" tone="quiet" size="sm" disabled={usage.busy} onClick={usage.refresh}>{t('providerAccountUsage.kimi.refresh')}</Button></div>}
        {bailianCoding && <div className="flex flex-wrap items-center gap-2 px-4 pb-2">
          <p className="w-full text-xs text-muted-foreground">{t('providerAccountUsage.bailianCodingNote')}</p>
          {codingBinding?.state === 'pending'
            ? <Button data-settings-search-action="Confirm the current Bailian Coding Plan authorization" variant="secondary" tone="quiet" size="sm" disabled={bailianBusy} onClick={() => void setBailianConnection('confirm', codingBinding.confirmationId)}>{t('providerAccountUsage.bailianCodingConfirm')}</Button>
            : codingBinding?.state === 'confirmed'
              ? <Button data-settings-search-action="Refresh quota for the bound Bailian Coding Plan" variant="secondary" tone="quiet" size="sm" disabled={usage.busy || bailianBusy} onClick={usage.refresh}>{t('providerAccountUsage.kimi.refresh')}</Button>
              : codingBinding?.state !== 'disconnect-required'
                ? <Button data-settings-search-action="Authorize a Bailian Coding Plan quota session" variant="secondary" tone="quiet" size="sm" disabled={bailianBusy} onClick={() => void setBailianConnection('connect')}>{t('providerAccountUsage.bailian.connect')}</Button>
                : null}
          {codingBinding &&
            <Button data-settings-search-action="Disconnect the Bailian Coding Plan quota session" variant="secondary" tone="quiet" size="sm" disabled={bailianBusy} onClick={() => void setBailianConnection('disconnect')}>{t('providerAccountUsage.bailian.disconnect')}</Button>}
        </div>}
      </QuotaHoverCard>
    </div>
  );
}
