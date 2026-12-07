import { currentCopilotUsage, isCopilotUsageProvider } from '../../../shared/copilotUsage';
import { buildCopilotUsageCard } from '../status/usageCardModel';
import { isCommandCodeProviderView } from '../../../shared/commandCodeUsage';
import type { CommandCodeUsageSnapshot } from '../../../shared/commandCodeUsage';
import { useProviderAccountUsage } from '@/hooks/useProviderAccountUsage';
import { COMMAND_CODE_WINDOW_LABELS } from '../status/usageCardModel';
import { currentStepFunPlanBuckets, isStepFunPlanProvider } from '../../../shared/stepFunPlanUsage';
import { PROVIDER_ACCOUNT_USAGE_AGENTS } from '../../../shared/providerAccountUsage';
import { isQianfanPersonalProviderView } from '@/lib/providerAccountUsageView';
import { currentMimoTokenPlanSnapshot, isMimoTokenPlanUsageProviderView } from '../../../shared/mimoTokenPlanUsage';
import { kimiUsageWindowMinutes } from '../../../shared/kimiCodingUsage';
import { opencodeGoUsageWindowMinutes } from '../../../shared/opencodeGoUsage';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import { isShortQuotaWindow } from '@cindy/maker-shared/quota-pool-math';
import {
  FIVE_HOUR_WINDOW_MINUTES,
  formatCompactTimeUntilReset,
  WEEKLY_WINDOW_MINUTES,
} from '@/lib/compactQuotaCountdown';
import {
  formatClaudeSubscriptionPlanLabel,
  formatCodexPlanLabel,
} from '@/lib/subscriptionPlanLabel';
import { matchScopedWindowForModel } from '../../../shared/claudeSubscriptionUsage';
import { isXaiWeeklyUsageCurrent } from '../../../shared/xaiSubscriptionUsage';
import { isSourceRouteProviderId } from '../../../shared/modelGroups';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { CHATGPT_MODEL_PREFIX } from '../../../shared/subscriptionModels';
import { RESET_PENDING_MAX_MS } from '../status/quotaResetRollup';
import {
  providerWeeklyQuotaSource,
  isZhipuPickerPlan,
  poolCodexBuckets,
  zhipuPickerQuota,
  useProviderUsageSnapshots,
  useZhipuQuotaByRuntime,
  type ProviderGroupUsage,
  type ProviderUsageScope,
  type ProviderUsageSnapshots,
} from './useProviderWeeklyQuota';
import { QUOTA_TEXT_COLOR_CLASSES, quotaSeverity } from '../status/QuotaBar';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { providerAccountLabel } from '@/lib/providerDisplayName';
import { isBailianCodingProviderView, isBailianPersonalProviderView } from '@/lib/providerAccountUsageView';
import { ModelPickerAccountProvider, useModelPickerAccount } from './ModelPickerAccount';

type SourceUsage = ProviderUsageSnapshots & {
  qianfanAgents?: readonly AgentKind[];
  commandCodeByRuntime: Partial<Record<AgentKind, CommandCodeUsageSnapshot | null>>;
  copilotAgents: AgentKind[];
};
const NO_USAGE: ReadonlyMap<string, SourceUsage> = new Map();
const UsageContext = createContext<ReadonlyMap<string, SourceUsage>>(NO_USAGE);
const ClockContext = createContext(0);

function useCommandCodeRuntimeQuota(provider: ProviderView, local: boolean, agent: AgentKind) {
  const enabled = local && isCommandCodeProviderView(provider, agent);
  const { result } = useProviderAccountUsage(enabled ? provider : undefined, agent);
  if (!enabled) return undefined;
  return result?.status === 'ready' && !result.stale && result.snapshot.kind === 'command-code-quota'
    ? result.snapshot : null;
}

/** Readers are shared by all model/favorite/sizing rows. Existing
 * account-scoped hooks own fetching and invalidation; this context only composes views. */
function SourceUsageProvider({
  usageKey,
  provider,
  scope,
  readZhipu,
  children,
}: {
  /** 目录里这一行的供应商 id;供应商组读实际运行那台的账号时与 provider.id 不同。 */
  usageKey: string;
  provider: ProviderView;
  scope: ProviderUsageScope;
  readZhipu: boolean;
  children: ReactNode;
}) {
  const parent = useContext(UsageContext);
  const { source, codex, claude, xai, kimi, opencodeGo, stepFunPlan, mimoTokenPlan, copilot, qianfanPersonal, bailianPersonal, bailianCoding } = useProviderUsageSnapshots(
    provider,
    scope,
    { web: true, zhipuPerRuntime: true, readCommandCode: false },
  );
  const zhipuByAgent = useZhipuQuotaByRuntime(readZhipu ? provider : undefined);
  const selfDeviceId = useOptionalAuthDeviceId();
  const local = scope.deviceId === null || scope.deviceId === selfDeviceId;
  const claudeCodeQuota = useCommandCodeRuntimeQuota(provider, local, 'claude-code');
  const codexQuota = useCommandCodeRuntimeQuota(provider, local, 'codex');
  const piQuota = useCommandCodeRuntimeQuota(provider, local, 'pi');
  const value = useMemo(() => {
    const qianfanAgents = local
      ? PROVIDER_ACCOUNT_USAGE_AGENTS.filter(agent => isQianfanPersonalProviderView(provider, agent))
      : [];
    if (!source && !qianfanAgents.length && claudeCodeQuota === undefined && codexQuota === undefined && piQuota === undefined) return parent;
    const next = new Map(parent);
    next.set(usageKey, { source, codex, claude, xai, kimi, opencodeGo, stepFunPlan, mimoTokenPlan, copilot, qianfanPersonal, bailianPersonal, bailianCoding, zhipuByAgent,
      copilotAgents: PROVIDER_ACCOUNT_USAGE_AGENTS.filter(agent => isCopilotUsageProvider(provider, agent)),
      qianfanAgents,
      commandCodeByRuntime: { 'claude-code': claudeCodeQuota, codex: codexQuota, pi: piQuota },
    });
    return next;
  }, [parent, usageKey, source, codex, claude, xai, kimi, opencodeGo, stepFunPlan, mimoTokenPlan, copilot, qianfanPersonal, bailianPersonal, bailianCoding, zhipuByAgent, provider, local, claudeCodeQuota, codexQuota, piQuota]);
  return <UsageContext.Provider value={value}>{children}</UsageContext.Provider>;
}

export function ModelSourceUsageProvider({
  providers,
  scope,
  groupUsageOf,
  isolated = false,
  children,
}: {
  providers: readonly ProviderView[];
  /** null: this directory may not show any account's usage. */
  scope: ProviderUsageScope | null;
  /** 目录里的供应商组读谁的账号(provider-groups.md §10);缺省 = 都按目录归属读。 */
  groupUsageOf?: (providerId: string) => ProviderGroupUsage | null;
  /**
   * 不继承外层目录的用量:嵌在另一份目录里的行(收藏区里另一台电脑的收藏)与外层可能有同 id 的
   * 供应商,继承会把外层账号的余量显示在这一行上。
   */
  isolated?: boolean;
  children: ReactNode;
}) {
  const [nowMs, setNowMs] = useState(Date.now);
  const enabled = scope !== null && !isProviderShareAgentDeviceId(scope.deviceId);
  const deviceId = scope?.deviceId ?? null;
  const selfDeviceId = useOptionalAuthDeviceId();
  const accountProviders = (enabled ? providers : [])
    .filter(
      (provider) =>
        !isSourceRouteProviderId(provider.id) &&
        // Built-in subscriptions and providers Cindy created for subscription accounts
        // (2026-11-13): each shows the quota of its own accounts.
        (provider.id === 'anthropic' || provider.id === 'openai' || !!provider.subscriptionPool || !!provider.subscriptionAccountPool) &&
        provider.auth?.method === 'oauth' &&
        !provider.subscriptionAccount?.reconnectRequired,
    )
    .map((provider) => provider.id);
  // A shared directory has no private pool, but its rail may also contain an
  // explicitly owned computer. Each rail boundary checks its own source.
  const previewPool = scope !== null;
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [enabled]);
  // Readers follow the directory's owner: remote directories read the device's mirrors,
  // never this desktop's accounts, even for matching IDs.
  const content = enabled
    ? providers.reduce<ReactNode>((content, row) => {
        if (isSourceRouteProviderId(row.id)) return content;
        // 供应商组：任务正经组在某台运行时读那台的账号，还没分到电脑时不显示某一台的配额。
        const group = groupUsageOf?.(row.id);
        if (group && (group.kind !== 'running' || !group.usage)) return content;
        const provider = group?.kind === 'running' && group.usage ? group.usage.provider : row;
        const readerDeviceId =
          group?.kind === 'running' && group.usage ? group.usage.scope.deviceId : deviceId;
        const source = providerWeeklyQuotaSource(provider);
        const stepFun = isStepFunPlanProvider(provider);
        const mimo = isMimoTokenPlanUsageProviderView(provider);
        const copilot = (readerDeviceId === null || readerDeviceId === selfDeviceId) && isCopilotUsageProvider(provider);
        const zhipu = (readerDeviceId === null || readerDeviceId === selfDeviceId) && isZhipuPickerPlan(provider);
        const qianfan = (readerDeviceId === null || readerDeviceId === selfDeviceId) && isQianfanPersonalProviderView(provider);
        const bailian = (readerDeviceId === null || readerDeviceId === selfDeviceId) &&
          (isBailianPersonalProviderView(provider) || isBailianCodingProviderView(provider));
        const commandCode = (readerDeviceId === null || readerDeviceId === selfDeviceId) && isCommandCodeProviderView(provider);
        if (provider.auth?.method !== 'oauth' && source !== 'kimi' && source !== 'opencode-go' && !stepFun && !mimo && !qianfan && !bailian && !zhipu && !commandCode)
          return content;
        if ((!source && !stepFun && !mimo && !copilot && !qianfan && !bailian && !zhipu && !commandCode) || provider.subscriptionAccount?.reconnectRequired) return content;
        return (
          <SourceUsageProvider
            key={`${readerDeviceId ?? ''}:${provider.id}:${row.id}`}
            usageKey={row.id}
            provider={provider}
            scope={{ deviceId: readerDeviceId }}
            readZhipu={zhipu}
          >
            {content}
          </SourceUsageProvider>
        );
      }, children)
    : children;
  return (
    <ModelPickerAccountProvider
      enabled={previewPool}
      taskId={scope?.taskId}
      providerIds={accountProviders}
      deviceId={deviceId === selfDeviceId ? null : deviceId}
    >
      <ClockContext.Provider value={nowMs}>
        {isolated ? (
          <UsageContext.Provider value={NO_USAGE}>{content}</UsageContext.Provider>
        ) : (
          content
        )}
      </ClockContext.Provider>
    </ModelPickerAccountProvider>
  );
}

interface QuotaWindow {
  labelKey?: string;
  titleIncludesLabel?: boolean;
  usedPercent: number;
  resetsAt?: number | null;
  expiresAt?: number;
  windowMinutes?: number | null;
}

function modelSourceQuota(
  usage: ProviderUsageSnapshots | undefined,
  modelId: string,
  nowMs: number,
): {
  plan: string | null;
  windows: QuotaWindow[];
} {
  if (!usage) return { plan: null, windows: [] };
  if (usage.source === 'kimi')
    return {
      plan: null,
      windows:
        usage.kimi?.windows.map((w) => ({
          labelKey: `providerAccountUsage.kimi.${w.id}`,
          usedPercent: w.usedPercent,
          resetsAt: w.resetsAt === null ? null : w.resetsAt / 1000,
          windowMinutes: kimiUsageWindowMinutes(w.id),
        })) ?? [],
    };
  if (usage.source === 'stepfun-plan')
    return {
      plan: null,
      windows: currentStepFunPlanBuckets(usage.stepFunPlan, nowMs).map(window => ({
        labelKey: 'providerAccountUsage.stepFunPlan.allowance',
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt === null ? null : window.resetsAt / 1000,
        ...(window.resetsAt === null ? { expiresAt: window.expiresAt / 1000 } : {}),
      })),
    };
  if (usage.source === 'copilot') {
    const current = currentCopilotUsage(usage.copilot, nowMs);
    return {
      plan: usage.copilot?.plan.replace(/[_-]/g, ' ') ?? null,
      windows: current?.percentRemaining == null ? [] : [{
        labelKey: 'providerAccountUsage.mimo.period',
        usedPercent: 100 - current.percentRemaining,
        resetsAt: current.resetsAt === null ? null : current.resetsAt / 1000,
      }],
    };
  }
  if (usage.source === 'bailian-coding') {
    const current = usage.bailianCoding;
    return {
      plan: current?.level ?? null,
      windows: current?.windows.filter(window => window.resetsAt === null || window.resetsAt > nowMs).map(window => ({
        labelKey: window.id === 'per5Hour' ? 'providerAccountUsage.kimi.limit_5h' : window.id === 'perWeek' ? 'providerAccountUsage.kimi.limit_7d' : 'providerAccountUsage.kimi.limit_month_total',
        usedPercent: 100 * (1 - window.remaining / window.total),
        resetsAt: window.resetsAt === null ? null : window.resetsAt / 1000,
      })) ?? [],
    };
  }
  if (usage.source === 'mimo-token-plan') {
    const current = currentMimoTokenPlanSnapshot(usage.mimoTokenPlan, nowMs);
    return {
      plan: current?.planCode ? current.planCode.toUpperCase() : null,
      windows: current
        ? [{
            labelKey: 'providerAccountUsage.mimo.period',
            usedPercent: current.usedPercent,
            resetsAt: current.resetsAt === null ? null : current.resetsAt / 1000,
          }]
        : [],
    };
  }
  if (usage.source === 'qianfan-personal') {
    const current = usage.qianfanPersonal;
    return { plan: null, windows: current && current.expiresAt > nowMs ? [{
      labelKey: 'providerAccountUsage.kimi.limit_month_total',
      usedPercent: 100 * (current.used / current.total),
      resetsAt: null, expiresAt: current.expiresAt / 1000,
    }] : [] };
  }
  if (usage.source === 'bailian-personal') {
    const snapshot = usage.bailianPersonal;
    return {
      plan: null,
      windows: snapshot && (snapshot.resetsAt === null || snapshot.resetsAt > nowMs)
        ? [{
            labelKey: 'quotaCard.monthlyLabel',
            usedPercent: snapshot.usedPercent,
            resetsAt: snapshot.resetsAt === null ? null : snapshot.resetsAt / 1000,
          }]
        : [],
    };
  }
  if (usage.source === 'zhipu-coding-plan') return zhipuPickerQuota(usage.zhipuCodingPlan);
  if (usage.source === 'opencode-go')
    return {
      plan: null,
      windows:
        usage.opencodeGo?.windows.map((window) => ({
          labelKey:
            window.id === 'rolling'
              ? 'providerAccountUsage.kimi.limit_5h'
              : window.id === 'weekly'
                ? 'providerAccountUsage.kimi.limit_7d'
                : 'providerAccountUsage.kimi.limit_month_total',
          usedPercent: window.usedPercent,
          resetsAt: window.resetsAt === null ? null : window.resetsAt / 1000,
          windowMinutes: opencodeGoUsageWindowMinutes(window.id),
        })) ?? [],
    };
  if (usage.source === 'codex') {
    const data = usage.codex;
    // Mirror codexAccountUsageLimit: native pool bridges consume app-server
    // buckets; legacy web bridges keep their independent WHAM slot.
    const bucket = modelId.startsWith(CHATGPT_MODEL_PREFIX) && !data?.nativeAccountPool
      ? data?.web
      : matchCodexBucketForModel(data?.buckets, data?.nativeAccountPool ? modelId.replace(/^chatgpt\//, '') : modelId, nowMs);
    return {
      plan: formatCodexPlanLabel(
        modelId.startsWith(CHATGPT_MODEL_PREFIX) && !data?.nativeAccountPool
          ? bucket?.planType
          : (bucket?.planType ?? data?.planType),
      ),
      windows: [bucket?.primary, bucket?.secondary].filter((w): w is NonNullable<typeof w> => !!w),
    };
  }
  if (usage.source === 'claude') {
    const data = usage.claude;
    const weekly = data && (matchScopedWindowForModel(data.scoped, modelId) ?? data.sevenDay);
    return {
      plan: formatClaudeSubscriptionPlanLabel(data?.subscriptionType, data?.planTier, data?.planDisplayName),
      windows: [
        data?.fiveHour && { window: data.fiveHour, windowMinutes: FIVE_HOUR_WINDOW_MINUTES },
        weekly && { window: weekly, windowMinutes: WEEKLY_WINDOW_MINUTES },
      ]
        .filter((w): w is NonNullable<typeof w> => !!w)
        .map(({ window, windowMinutes }) => ({
          usedPercent: window.utilization,
          resetsAt: window.resetsAt,
          windowMinutes,
        })),
    };
  }
  const data = usage.xai;
  // xAI resetsAt may fall back to a non-weekly period end, so it is not capped.
  return {
    plan: data?.planLabel ?? null,
    windows:
      data && isXaiWeeklyUsageCurrent(data, nowMs) && typeof data.creditUsagePercent === 'number'
        ? [{ usedPercent: data.creditUsagePercent, resetsAt: data.resetsAt }]
        : [],
  };
}

export function useModelSourceUsage(providerId: string) { return useContext(UsageContext).get(providerId); }

export function useModelSourceNow() { return useContext(ClockContext); }

export function ModelSourceDetails({
  providerId,
  label,
  customProviderName,
  accountIdentity,
  modelId,
  agent,
  className,
}: {
  providerId: string;
  label: string;
  customProviderName?: boolean;
  accountIdentity?: string;
  modelId: string;
  agent?: AgentKind;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const usages = useContext(UsageContext);
  const nowMs = useContext(ClockContext);
  const pickerAccount = useModelPickerAccount(providerId);
  // Created subscription providers (2026-11-13) report their pool kind; built-ins are their own.
  const codex = (pickerAccount?.kind ?? providerId) === 'openai';
  const poolParts = pickerAccount?.members?.map((account, index) => {
    const view = modelSourceQuota(
      {
        source: codex ? 'codex' : 'claude',
        codex: {
          buckets: poolCodexBuckets(account.usage),
          planType: account.planType ?? account.plan ?? null,
          web: null,
          nativeAccountPool: true,
        },
        claude: account.usage?.claude ?? null,
        xai: null,
      },
      modelId,
      nowMs,
    );
    const live = view.windows.filter(
      (window) =>
        Number.isFinite(window.usedPercent) &&
        !(
          typeof window.resetsAt === 'number' &&
          window.resetsAt > 0 &&
          window.resetsAt * 1000 <= nowMs
        ),
    );
    const liveLong = live.filter((window) => !isShortQuotaWindow({ windowMinutes: window.windowMinutes ?? 0 }));
    const liveShort = live.filter((window) => isShortQuotaWindow({ windowMinutes: window.windowMinutes ?? 0 }));
    const longUsed = liveLong.length ? Math.max(...liveLong.map((window) => window.usedPercent)) : null;
    const shortUsed = liveShort.length ? Math.max(...liveShort.map((window) => window.usedPercent)) : null;
    const used = longUsed !== null
      ? (shortUsed !== null && shortUsed >= 100 && Math.round(100 - Math.max(0, Math.min(100, longUsed))) > 0 ? 100 : longUsed)
      : shortUsed;
    const percent = used === null ? '—' : `${Math.round(100 - Math.max(0, Math.min(100, used)))}%`;
    const name =
      account.identity ?? t('providerGroup.member.accountFallback', { index: index + 1 });
    const detail = live
      .map((window) =>
        [
          t('quotaCard.remainingPercent', {
            percent: Math.round(100 - Math.max(0, Math.min(100, window.usedPercent))),
          }),
          formatCompactTimeUntilReset(window.resetsAt, nowMs, t, window.windowMinutes),
        ]
          .filter(Boolean)
          .join(' · '),
      )
      .join(' · ');
    const memberPlan =
      codex
        ? formatCodexPlanLabel(account.planType ?? account.plan)
        : formatClaudeSubscriptionPlanLabel(account.plan, account.planTier, account.planDisplayName);
    return { percent, title: [name, memberPlan, detail || '—'].filter(Boolean).join(' · ') };
  });
  const candidateUsage = usages.get(providerId);
  const sourceUsage = candidateUsage?.source === 'copilot' && agent && !candidateUsage.copilotAgents.includes(agent)
    ? undefined : candidateUsage;
  const showQianfan = agent && sourceUsage?.qianfanAgents?.includes(agent);
  const zhipuByAgent = sourceUsage?.zhipuByAgent;
  const usage = sourceUsage && showQianfan
    ? { ...sourceUsage, source: 'qianfan-personal' as const }
    : sourceUsage && agent && zhipuByAgent && Object.hasOwn(zhipuByAgent, agent)
    ? { ...sourceUsage, source: 'zhipu-coding-plan' as const, zhipuCodingPlan: zhipuByAgent[agent] }
    : sourceUsage?.source === 'zhipu-coding-plan' && !agent
      ? { ...sourceUsage, zhipuCodingPlan: Object.values(zhipuByAgent ?? {}).find(snapshot => snapshot != null) }
      : sourceUsage;
  const commandCode = agent ? sourceUsage?.commandCodeByRuntime[agent] : undefined;
  const quota: ReturnType<typeof modelSourceQuota> = commandCode === undefined
    ? modelSourceQuota(usage, modelId, nowMs)
    : {
        plan: commandCode?.planId?.toUpperCase() ?? null,
        windows: commandCode?.windows.map(window => ({
          labelKey: COMMAND_CODE_WINDOW_LABELS[window.id],
          titleIncludesLabel: true,
          usedPercent: window.usedPercent,
          resetsAt: window.resetsAt === null ? null : window.resetsAt / 1000,
        })) ?? [],
      };
  const { windows } = quota;
  const plan = pickerAccount
    ? codex
      ? formatCodexPlanLabel(pickerAccount.planType ?? pickerAccount.plan)
      : formatClaudeSubscriptionPlanLabel(pickerAccount.plan, pickerAccount.planTier, pickerAccount.planDisplayName)
    : quota.plan;
  const qianfan = usage?.source === 'qianfan-personal' && windows.length ? usage.qianfanPersonal : null;
  const qianfanAmount = qianfan ? t(
    qianfan.unit === 'credits' ? 'menubar.detail.allowanceCredits' : 'menubar.detail.allowanceTokens',
    { remaining: (qianfan.total - qianfan.used).toLocaleString(i18n?.resolvedLanguage, { maximumFractionDigits: 2 }),
      total: qianfan.total.toLocaleString(i18n?.resolvedLanguage, { maximumFractionDigits: 2 }) },
  ) : null;
  const parts = windows
    .filter((window) => Number.isFinite(window.usedPercent))
    .map((window) => {
      const reset = formatCompactTimeUntilReset(window.resetsAt, nowMs, t, window.windowMinutes);
      const label = window.labelKey ? t(window.labelKey) : null;
      const expiryCountdown = formatCompactTimeUntilReset(window.expiresAt, nowMs, t);
      const countdown =
        (expiryCountdown ? t('providerAccountUsage.stepFunPlan.expiresIn', { time: expiryCountdown }) : null) ??
        reset ?? label;
      const titleLabel = usage?.source === 'zhipu-coding-plan' ? label : null;
      // Do not present the previous period's percentage as a fresh quota.
      const expired =
        typeof window.resetsAt === 'number' &&
        window.resetsAt > 0 &&
        window.resetsAt * 1000 <= nowMs;
      const pending = expired && nowMs - window.resetsAt! * 1000 < RESET_PENDING_MAX_MS;
      const remaining = Math.round(100 - Math.max(0, Math.min(100, window.usedPercent)));
      return {
        countdown: pending ? t('quotaCard.resetPending') : (countdown ?? '—'),
        percentage: expired ? null : `${remaining}%`,
        remaining: expired ? null : remaining,
        title: [
          !expired && window.titleIncludesLabel && reset ? label : titleLabel,
          expired
            ? pending ? t('quotaCard.resetPending') : '—'
            : titleLabel ? reset : countdown,
          expired ? null : t('quotaCard.remainingPercent', { percent: remaining }),
        ].filter(Boolean).join(' · '),
        // Expired windows rank below every live one, even a live window at 0% used.
        short: typeof window.windowMinutes === 'number' && isShortQuotaWindow({ windowMinutes: window.windowMinutes }),
        used: expired ? -1 : window.usedPercent,
      };
    });
  // Show the cycle window while healthy, and switch to an exhausted (<=0%) short window only when blocked.
  const pickTightest = (list: typeof parts) =>
    list.reduce<(typeof parts)[number] | undefined>(
      (best, part) => (!best || part.used >= best.used ? part : best),
      undefined,
    );
  const liveParts = parts.filter((part) => part.used >= 0);
  const longBest = pickTightest(liveParts.filter((part) => !part.short));
  const shortBest = pickTightest(liveParts.filter((part) => part.short));
  const tightest = longBest
    ? (shortBest && shortBest.used >= 100 && (longBest.remaining ?? 0) > 0 ? shortBest : longBest)
    : (shortBest ?? pickTightest(parts));
  const identity = poolParts?.length
    ? undefined
    : pickerAccount
      ? pickerAccount.identity
      : accountIdentity;
  const copilotUsage = sourceUsage;
  const copilotDetails = copilotUsage?.source === 'copilot' && copilotUsage.copilot
    ? buildCopilotUsageCard(copilotUsage.copilot, t, nowMs).details : undefined;
  const source = [providerAccountLabel(label, identity, t, customProviderName), plan, ...copilotDetails ?? []].filter(Boolean).join(' · ');
  return (
    <div
      data-model-source-details
      title={
        poolParts?.length
          ? [source, ...poolParts.map((part) => part.title)].join('\n')
          : [source, ...(qianfanAmount ? [qianfanAmount] : []), ...parts.map((part) => part.title)].join(' · ')
      }
      className={cn(
        'flex w-0 min-w-full items-center gap-1 whitespace-nowrap pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)]',
        className,
      )}
    >
      <span className="min-w-0 truncate">{source}</span>
      {tightest && (
        <span aria-hidden className="shrink-0">
          ·
        </span>
      )}
      {tightest && (
        <span className="min-w-0 max-w-[70%] truncate tabular-nums">
          <span>
            {qianfanAmount && <>{qianfanAmount}{' \u00b7 '}</>}{tightest.countdown}
            {tightest.percentage !== null && (
              <>
                {' '}
                <span className={tightest.remaining !== null && tightest.remaining <= 0 ? 'text-[var(--text-tertiary)]' : QUOTA_TEXT_COLOR_CLASSES[quotaSeverity(tightest.used)]}>
                  {tightest.percentage}
                </span>
              </>
            )}
          </span>
        </span>
      )}
    </div>
  );
}
