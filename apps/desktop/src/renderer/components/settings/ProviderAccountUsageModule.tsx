import { isMiniMaxPlanProvider } from '../../../shared/minimaxPlanUsage';
import { isCopilotUsageProvider } from '../../../shared/copilotUsage';
import { useState } from 'react';
import type { ProviderAccountUsageError } from '../../../shared/providerAccountUsage';
/**
 * ProviderAccountUsageModule —— API Key 计费供应商的余额/额度卡（设置 → 模型供应商详情）。
 *
 * 样式完全对齐订阅卡（Codex/Claude/xAI）：同一个 QuotaHoverCard、同一个壳。差异只在
 * 数据源——这里经 useProviderAccountUsage 读供应商自己的账户接口（DeepSeek 余额、
 * 智谱 Coding Plan 额度窗口），投影成 UsageCardAccount 后交同一张卡渲染。不支持的
 * 供应商返回 null，不占位。
 */

import { isCommandCodeProviderView } from '../../../shared/commandCodeUsage';
import { isKimiCodingProviderView } from '../../../shared/kimiCodingUsage';
import { isOpenCodeGoProviderView } from '../../../shared/opencodeGoUsage';
import { useTranslation } from 'react-i18next';

import type { ProviderView } from '@cindy/model-providers';

import {
  getProviderAccountUsageDashboardUrlView,
  hasDeepSeekOfficialRouteView,
  isMimoTokenPlanProviderView,
  isZhipuCodingPlanProviderView,
  isBailianPersonalProviderView,
  isQianfanPersonalProviderView,
  isBailianCodingProviderView,
} from '../../lib/providerAccountUsageView';
import { isStepFunPlanProvider } from '../../../shared/stepFunPlanUsage';
import { useProviderAccountUsage } from '../../hooks/useProviderAccountUsage';
import { Button } from '../ui/button';
import { QuotaHoverCard } from '../status/QuotaHoverCard';
import { buildMiniMaxPlanUsageCard, buildCopilotUsageCard, buildBailianCodingUsageCard, buildBailianPersonalUsageCard, buildQianfanPersonalUsageCard, buildCommandCodeUsageCard, buildDeepSeekUsageCard, buildMimoTokenPlanUsageCard, buildZhipuUsageCard, buildKimiUsageCard, buildOpenCodeGoUsageCard, buildStepFunPlanUsageCard } from '../status/usageCardModel';
import { useProvidersPageApi } from './providersPageApi';

export function ProviderAccountUsageModule({
  provider,
  reader,
  showProviderName = false,
}: {
  provider?: ProviderView;
  showProviderName?: boolean;
  reader?: Parameters<typeof useProviderAccountUsage>[4];
}) {
  const pageApi = useProvidersPageApi();
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const copilot = !reader && provider?.connected === true && !provider.suspended && !provider.removed && isCopilotUsageProvider(provider);
  const stepFun = !reader && isStepFunPlanProvider(provider);
  const deepSeek = !stepFun && hasDeepSeekOfficialRouteView(provider);
  const zhipu = !stepFun && isZhipuCodingPlanProviderView(provider);
  const mimo = !stepFun && !reader && isMimoTokenPlanProviderView(provider);
  const minimax = !stepFun && !mimo && !reader && isMiniMaxPlanProvider(provider);
  const kimi = !stepFun && isKimiCodingProviderView(provider);
  const opencodeGo = !stepFun && isOpenCodeGoProviderView(provider);
  const commandCode = !stepFun && isCommandCodeProviderView(provider);
  const qianfan = !reader && !!pageApi.maker?.setQianfanQuotaConnection && isQianfanPersonalProviderView(provider);
  const bailian = !stepFun && !reader && isBailianPersonalProviderView(provider);
  const bailianCoding = !stepFun && !reader && isBailianCodingProviderView(provider);
  const [bailianBusy, setBailianBusy] = useState(false);
  const [bailianFailure, setBailianFailure] = useState<ProviderAccountUsageError | null>(null);
  async function setBailianConnection(action: 'connect' | 'confirm' | 'disconnect', confirmationId?: string) {
    if (!provider?.id || bailianBusy) return;
    setBailianBusy(true);
    setBailianFailure(null);
    try {
      const result = await pageApi.maker.setBailianQuotaConnection({ providerId: provider.id, action, ...(confirmationId ? { confirmationId } : {}) });
      if (result.status === 'unavailable' && (action === 'connect' || result.error !== 'no-credentials')) setBailianFailure(result.error);
      usage.refresh();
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
  const usage = useProviderAccountUsage(copilot || qianfan || bailianCoding || bailian || deepSeek || zhipu || mimo || minimax || kimi || opencodeGo || commandCode || stepFun ? provider : undefined, undefined, null, {}, reader);
  const dashboardUrl = usage.result?.dashboardUrl ?? getProviderAccountUsageDashboardUrlView(provider);
  if (!copilot && !qianfan && !bailianCoding && !bailian && !deepSeek && !zhipu && !mimo && !minimax && !kimi && !opencodeGo && !commandCode && !stepFun) return null;
  if (minimax && usage.result?.status === 'unsupported') return null;
  const snapshot = usage.result?.status === 'ready' ? usage.result.snapshot : null;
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
    : deepSeek
    ? buildDeepSeekUsageCard(snapshot?.kind === 'deepseek-balance' ? snapshot : null, t, locale)
    : buildZhipuUsageCard(snapshot?.kind === 'zhipu-coding-plan-quota' ? snapshot : null, t);
  if (errorText && !snapshot) account.emptyText = errorText;
  if (minimax && showProviderName && provider?.name) account.title = provider.name;
  // 余额来自哪个引擎的密钥：同一供应商各引擎可用不同账户，标注免得用户误读。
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
        dashboardLabel={minimax ? undefined : copilot ? t('providerAccountUsage.copilot.dashboard') : qianfan ? t('todaySpend.openProxyUsage') : bailian || bailianCoding ? t('providerAccountUsage.bailian.dashboard') : opencodeGo || commandCode ? undefined : mimo ? t('providerAccountUsage.mimo.usage') : kimi ? t('providerAccountUsage.kimi.usage') : stepFun ? 'Step Plan' : deepSeek ? t('providerAccountUsage.openDashboard') : t('providerAccountUsage.zhipuCodingPlan.usage')}
        onOpenDashboard={!minimax && !opencodeGo && !commandCode && dashboardUrl ? () => void pageApi.openExternal(dashboardUrl) : undefined}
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
