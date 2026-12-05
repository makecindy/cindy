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
import { isGithubCopilotProviderView } from '../../../shared/githubCopilotUsage';
import { isKimiCodingProviderView } from '../../../shared/kimiCodingUsage';
import { isOpenCodeGoProviderView } from '../../../shared/opencodeGoUsage';
import { useTranslation } from 'react-i18next';

import type { ProviderView } from '@cindy/model-providers';

import {
  getProviderAccountUsageDashboardUrlView,
  hasDeepSeekOfficialRouteView,
  isZhipuCodingPlanProviderView,
  isBailianPersonalProviderView,
} from '../../lib/providerAccountUsageView';
import { isStepFunPlanProvider } from '../../../shared/stepFunPlanUsage';
import { useProviderAccountUsage } from '../../hooks/useProviderAccountUsage';
import { Button } from '../ui/button';
import { QuotaHoverCard } from '../status/QuotaHoverCard';
import { buildBailianPersonalUsageCard, buildCommandCodeUsageCard, buildDeepSeekUsageCard, buildGithubCopilotUsageCard, buildZhipuUsageCard, buildKimiUsageCard, buildOpenCodeGoUsageCard, buildStepFunPlanUsageCard } from '../status/usageCardModel';

export function ProviderAccountUsageModule({
  provider,
  reader,
}: {
  provider?: ProviderView;
  reader?: Parameters<typeof useProviderAccountUsage>[4];
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const stepFun = !reader && isStepFunPlanProvider(provider);
  const deepSeek = !stepFun && hasDeepSeekOfficialRouteView(provider);
  const zhipu = !stepFun && isZhipuCodingPlanProviderView(provider);
  const kimi = !stepFun && isKimiCodingProviderView(provider);
  const opencodeGo = !stepFun && isOpenCodeGoProviderView(provider);
  const commandCode = !stepFun && isCommandCodeProviderView(provider);
  const githubCopilot = isGithubCopilotProviderView(provider);
  const bailian = !stepFun && !reader && isBailianPersonalProviderView(provider);
  const [bailianBusy, setBailianBusy] = useState(false);
  const [bailianFailure, setBailianFailure] = useState<ProviderAccountUsageError | null>(null);
  async function setBailianConnection(action: 'connect' | 'disconnect') {
    if (!provider?.id || bailianBusy) return;
    setBailianBusy(true);
    setBailianFailure(null);
    try {
      const result = await window.electronAPI.maker.setBailianQuotaConnection({ providerId: provider.id, action });
      if (result.status === 'unavailable' && (action === 'connect' || result.error !== 'no-credentials')) setBailianFailure(result.error);
      usage.refresh();
    } catch {
      setBailianFailure('unknown');
    } finally { setBailianBusy(false); }
  }
  const usage = useProviderAccountUsage(bailian || deepSeek || zhipu || kimi || opencodeGo || commandCode || stepFun || githubCopilot ? provider : undefined, undefined, null, {}, reader);
  const dashboardUrl = usage.result?.dashboardUrl ?? getProviderAccountUsageDashboardUrlView(provider);
  if (!bailian && !deepSeek && !zhipu && !kimi && !opencodeGo && !commandCode && !stepFun && !githubCopilot) return null;
  if (githubCopilot && (!usage.supported || usage.result?.status === 'unsupported')) return null;
  const snapshot = usage.result?.status === 'ready' ? usage.result.snapshot : null;
  const errorText = bailian && bailianFailure === 'official-cli-missing'
    ? t('providerAccountUsage.bailian.cliMissing')
    : bailian && bailianFailure
      ? t(`providerAccountUsage.bailian.error.${bailianFailure}`)
      : bailian && usage.result?.status === 'unavailable'
        ? t(`providerAccountUsage.bailian.error.${usage.result.error}`)
      : usage.result?.status === 'unavailable'
      ? t(`providerAccountUsage.${kimi ? 'kimi.' : githubCopilot ? 'githubCopilot.' : ''}error.${usage.result.error}`)
      : null;
  const account = bailian
    ? buildBailianPersonalUsageCard(snapshot?.kind === 'bailian-personal-quota' ? snapshot : null, t)
    : kimi
    ? buildKimiUsageCard(snapshot?.kind === 'kimi-coding-quota' ? snapshot : null, t)
    : githubCopilot
    ? buildGithubCopilotUsageCard(snapshot?.kind === 'github-copilot-quota' ? snapshot : null, t, locale)
    : opencodeGo
    ? buildOpenCodeGoUsageCard(snapshot?.kind === 'opencode-go-quota' ? snapshot : null, t)
    : stepFun
    ? buildStepFunPlanUsageCard(snapshot?.kind === 'stepfun-plan-quota' ? snapshot : null, t, locale)
    : commandCode
    ? buildCommandCodeUsageCard(snapshot?.kind === 'command-code-quota' ? snapshot : null, t)
    : deepSeek
    ? buildDeepSeekUsageCard(snapshot?.kind === 'deepseek-balance' ? snapshot : null, t, locale)
    : buildZhipuUsageCard(snapshot?.kind === 'zhipu-coding-plan-quota' ? snapshot : null, t);
  if (errorText && !snapshot) account.emptyText = errorText;
  // 余额来自哪个引擎的密钥：同一供应商各引擎可用不同账户，标注免得用户误读。
  if (!bailian && !kimi && !githubCopilot && usage.result?.status === 'ready' && usage.result.agent) {
    account.identity ??=
      usage.result.agent === 'claude-code'
        ? 'Claude Code'
        : usage.result.agent === 'codex'
          ? 'Codex'
          : 'Pi';
  }

  if ((bailian || kimi || opencodeGo || commandCode || stepFun || githubCopilot) && usage.result?.status === 'ready' && usage.result.stale) {
    // Copilot 保留组织共享池耗尽等提示；其它供应商沿用主干：过期时只显示过期提示。
    const staleNotice = { text: t('providerAccountUsage.kimi.stale'), tone: 'warn' as const };
    account.notices = githubCopilot ? [...(account.notices ?? []), staleNotice] : [staleNotice];
  }

  return (
    <div
      data-testid="provider-usage-module"
      className="border-t px-1 py-2"
      style={{ borderColor: 'var(--settings-theme-card-border)' }}
    >
      <QuotaHoverCard
        variant="embedded"
        account={account}
        dashboardLabel={bailian ? t('providerAccountUsage.bailian.dashboard') : opencodeGo || commandCode ? undefined : kimi ? t('providerAccountUsage.kimi.usage') : githubCopilot ? t('providerAccountUsage.githubCopilot.usage') : stepFun ? 'Step Plan' : deepSeek ? t('providerAccountUsage.openDashboard') : t('providerAccountUsage.zhipuCodingPlan.usage')}
        onOpenDashboard={!opencodeGo && !commandCode && dashboardUrl ? () => void window.electronAPI.openExternal(dashboardUrl) : undefined}
      >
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
        {(kimi || opencodeGo || commandCode || stepFun || githubCopilot) && <div className="px-4 pb-2"><Button variant="secondary" tone="quiet" size="sm" disabled={usage.busy} onClick={usage.refresh}>{t('providerAccountUsage.kimi.refresh')}</Button></div>}
      </QuotaHoverCard>
    </div>
  );
}
