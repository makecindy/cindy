import { isCommandCodeProviderView, type CommandCodeUsageSnapshot } from '../../../shared/commandCodeUsage';
import { COMMAND_CODE_WINDOW_LABELS } from '../status/usageCardModel';
import { currentStepFunPlanBuckets, isStepFunPlanProvider, type StepFunPlanUsageSnapshot } from '../../../shared/stepFunPlanUsage';
import type { QianfanPersonalUsageSnapshot } from '../../../shared/qianfanPersonalUsage';
import { currentCopilotUsage, isCopilotUsageProvider, type CopilotUsageSnapshot } from '../../../shared/copilotUsage';
import { currentMimoTokenPlanSnapshot, isMimoTokenPlanUsageProviderView, type MimoTokenPlanUsageSnapshot } from '../../../shared/mimoTokenPlanUsage';
import type { BailianPersonalUsageSnapshot } from '../../../shared/bailianPersonalUsage';
import { limitingBailianCodingWindow, type BailianCodingUsageSnapshot } from '../../../shared/bailianCodingUsage';
import {
  isZhipuCodingPlanRoute,
  PROVIDER_ACCOUNT_USAGE_AGENTS,
  type ProviderAccountUsageRequest,
  type ProviderAccountUsageResult,
  type ZhipuCodingPlanQuotaSnapshot,
} from '../../../shared/providerAccountUsage';
import { isBailianCodingProviderView, isBailianPersonalProviderView, isQianfanPersonalProviderView, isZhipuCodingPlanProviderView } from '@/lib/providerAccountUsageView';
import { FIVE_HOUR_WINDOW_MINUTES, WEEKLY_WINDOW_MINUTES } from '@/lib/compactQuotaCountdown';
import { useProviderAccountUsage } from '@/hooks/useProviderAccountUsage';
import type { KimiCodingUsageSnapshot } from '../../../shared/kimiCodingUsage';
import type { OpenCodeGoUsageSnapshot } from '../../../shared/opencodeGoUsage';
import { useEffect, useMemo, useState } from 'react';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import type { SubscriptionAccountUsage } from '../../../shared/subscriptionAccounts';
import { useModelPickerAccount, type ModelPickerAccountInfo } from './ModelPickerAccount';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { isSourceRouteProviderId } from '../../../shared/modelGroups';
import { providerUsageReaderSource, providerWeeklyQuotaSource, isRoutingQuotaPlan, routingPlanReaders } from '../../../shared/providerQuotaSource';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';
import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import { isShortQuotaWindow } from '@cindy/maker-shared/quota-pool-math';
import { useCodexRateLimits } from '@/hooks/useCodexRateLimits';
import {
  splitCodexAccountUsagePayload,
  useAccountUsage,
  type RateLimitSnapshot,
} from '@/hooks/useAccountUsage';
import { useClaudeSubscriptionUsage } from '@/hooks/useClaudeSubscriptionUsage';
import { useXaiSubscriptionUsage } from '@/hooks/useXaiSubscriptionUsage';
import { useRemoteClaudeSubscriptionUsage } from '@/hooks/useRemoteClaudeSubscriptionUsage';
import {
  useRemoteCodexAccountUsage,
  useRemoteXaiSubscriptionUsage,
  type RemoteCodexAccountUsagePayload,
} from '@/hooks/useRemoteDeviceUsage';
import type { ClaudeSubscriptionUsageSnapshot } from '../../../shared/claudeSubscriptionUsage';
import {
  isXaiWeeklyUsageCurrent,
  type XaiSubscriptionUsageSnapshot,
} from '../../../shared/xaiSubscriptionUsage';

export interface ProviderWeeklyQuota {
  usedPercent: number;
  planAllowance?: boolean;
  labelKey?: string;
  monthly?: boolean;
  resetsAt?: number | null;
  /** Upper-layer cycle remaining percent when throttled by a tighter short window. */
  cycleRemaining?: number | null;
  shortThrottled?: boolean;
  zhipuPlan?: ReturnType<typeof zhipuPickerQuota>;
}

export function isZhipuPickerPlan(provider: ProviderView): boolean {
  return provider.connected && !provider.suspended && !provider.removed &&
    provider.auth?.method === 'apiKey' && isZhipuCodingPlanProviderView(provider) &&
    Object.values(provider.routing).some(isZhipuCodingPlanRoute);
}

export function zhipuPickerQuota(snapshot: ZhipuCodingPlanQuotaSnapshot | null | undefined) {
  const window = (value: ZhipuCodingPlanQuotaSnapshot['fiveHour'], windowMinutes: number, labelKey: string) =>
    value && Number.isFinite(value.usedPercent)
      ? { usedPercent: value.usedPercent, resetsAt: value.resetsAt === null ? null : value.resetsAt / 1000, windowMinutes, labelKey }
      : null;
  return {
    plan: snapshot && !snapshot.noPlan ? snapshot.level?.toUpperCase() ?? null : null,
    windows: snapshot && !snapshot.noPlan
      ? [
          window(snapshot.fiveHour, FIVE_HOUR_WINDOW_MINUTES, 'quotaCard.fiveHourLabel'),
          window(snapshot.weekly, WEEKLY_WINDOW_MINUTES, 'quotaCard.weeklyLabel'),
        ].filter(value => value !== null)
      : [],
  };
}

/**
 * Whose subscription accounts a model directory may show: this desktop (`deviceId: null`)
 * or the linked device that owns the directory. Remote reads share the session usage chip's
 * device mirrors, so the picker never borrows this desktop's quota and reuses their snapshots.
 */
export interface ProviderUsageScope {
  deviceId: string | null;
  taskId?: string;
}

/**
 * 供应商组那一项的用量读谁(provider-groups.md §10「模型列表」)：组那一项代表组里的几台电脑，
 * 不拿组所在电脑自己的账号当整个组的用量。
 */
export type ProviderGroupUsage =
  /** 任务还没经这个组分到电脑(新任务、还没运行过、用的不是这个组)：不显示某一台的配额。 */
  | { kind: 'unassigned' }
  /**
   * 任务正经这个组在这台电脑上运行：读那台的账号，与输入框下方的用量同一份。
   * usage 为 null = 读不到那台的账号(别人分享的电脑、那台的目录还没读到)。
   */
  | {
      kind: 'running';
      /** 那台电脑的名字;null = 就是这台电脑。 */
      deviceName: string | null;
      usage: { provider: ProviderView; scope: ProviderUsageScope } | null;
    };

/**
 * 某个目录里的某个供应商是不是供应商组、用量读谁；不是组返回 null。
 * directoryDeviceId:目录所在的电脑,null = 任务所在电脑的目录。
 */
export type ProviderGroupUsageOf = (
  directoryDeviceId: string | null,
  providerId: string,
) => ProviderGroupUsage | null;

type CodexBucket = MobileCodexRateLimitsResult['rateLimits'];

/** Codex account usage in one shape, whether it came from local app-server reads or a device. */
export interface CodexQuotaView {
  /** app-server limit buckets keyed by limitId; model matching never crosses buckets. */
  buckets: Record<string, CodexBucket> | null;
  planType: string | null;
  /** WHAM (openai-web) slot consumed by chatgpt/ bridge models. */
  web: RateLimitSnapshot | null;
  /** Native pool bridges consume the selected account's app-server buckets. */
  nativeAccountPool?: boolean;
}

/** Unknown percentages stay unknown; do not turn absent quota into a zero. */
export function poolCodexBuckets(usage: SubscriptionAccountUsage | null): CodexQuotaView['buckets'] {
  if (!usage?.codex) return null;
  const window = (value: NonNullable<SubscriptionAccountUsage['codex']>['buckets'][string]['primary']) =>
    value && typeof value.usedPercent === 'number' && Number.isFinite(value.usedPercent)
      ? { ...value, usedPercent: value.usedPercent } : null;
  return Object.fromEntries(Object.entries(usage.codex.buckets).map(([key, bucket]) =>
    [key, { ...bucket, primary: window(bucket.primary), secondary: window(bucket.secondary) }]));
}

export function localCodexQuotaView(
  snapshot: MobileCodexRateLimitsResult | null,
  web: RateLimitSnapshot | null = null,
): CodexQuotaView | null {
  if (!snapshot) return web ? { buckets: null, planType: null, web } : null;
  return {
    buckets: snapshot.rateLimitsByLimitId ?? {
      [snapshot.rateLimits.limitId ?? 'codex']: snapshot.rateLimits,
    },
    planType: snapshot.account.planType,
    web,
  };
}

/** Same slot and bucket split as the remote usage chip (selectRemoteCodexAccountUsage). */
export function remoteCodexQuotaView(
  payload: RemoteCodexAccountUsagePayload | null,
): CodexQuotaView | null {
  if (!payload) return null;
  const parts = splitCodexAccountUsagePayload(payload);
  const appServer = parts.appServer ?? null;
  const buckets =
    parts.appServerBuckets && Object.keys(parts.appServerBuckets).length > 0
      ? parts.appServerBuckets
      : appServer
        ? { [appServer.limitId ?? 'codex']: appServer }
        : null;
  return { buckets, planType: appServer?.planType ?? null, web: parts.web ?? null };
}

export function weeklyQuota(
  used: unknown,
  resetsAt: number | null | undefined,
  nowMs: number,
): ProviderWeeklyQuota | null {
  if (typeof used !== 'number' || !Number.isFinite(used)) return null;
  // A completed window is unknown until refreshed, never an inferred 100%.
  if (typeof resetsAt === 'number' && resetsAt > 0 && resetsAt * 1000 <= nowMs) return null;
  return { usedPercent: Math.max(0, Math.min(100, used)), resetsAt };
}

/** Pair a live weekly quota with an exhausted (<=0%) short window (e.g. 5h) for dual-layer display. */
export function combineWeeklyWithShortWindow(
  weekly: ProviderWeeklyQuota | null,
  shortUsed: unknown,
  shortResetsAtSec: number | null | undefined,
  nowMs: number,
): ProviderWeeklyQuota | null {
  if (!weekly) return null;
  const short = weeklyQuota(shortUsed, shortResetsAtSec, nowMs);
  if (!short) return weekly;
  const weeklyRemaining = Math.round(100 - weekly.usedPercent);
  if (short.usedPercent >= 100 && weeklyRemaining > 0) {
    return {
      ...weekly,
      usedPercent: 100,
      resetsAt: short.resetsAt ?? weekly.resetsAt,
      cycleRemaining: weeklyRemaining,
      shortThrottled: true,
    };
  }
  return weekly;
}

export function codexWeeklyQuota(
  view: CodexQuotaView | null,
  nowMs: number,
): ProviderWeeklyQuota | null {
  // Only the account's generic bucket belongs on the provider icon. Model-specific
  // promotions cannot stand in for the account's quota, even when they arrived last.
  const bucket = matchCodexBucketForModel(view?.buckets, undefined, nowMs);
  let weekly: ProviderWeeklyQuota | null = null;
  let shortWindow: { usedPercent: number; resetsAt?: number | null } | null = null;
  for (const window of [bucket?.primary, bucket?.secondary]) {
    if (!window) continue;
    if (window.windowMinutes === 10_080) {
      const quota = weeklyQuota(window.usedPercent, window.resetsAt, nowMs);
      if (quota && !weekly) weekly = quota;
    } else if (typeof window.windowMinutes === 'number' && isShortQuotaWindow({ windowMinutes: window.windowMinutes })) {
      if (!shortWindow) shortWindow = window;
    }
  }
  if (!weekly) return null;
  return combineWeeklyWithShortWindow(weekly, shortWindow?.usedPercent, shortWindow?.resetsAt, nowMs);
}

export { providerUsageReaderSource, providerWeeklyQuotaSource };

export function pickerAccountWeeklyQuota(providerId: string, account: ModelPickerAccountInfo, now: number) {
  if (providerId === 'openai') {
    return codexWeeklyQuota({ buckets: poolCodexBuckets(account.usage), planType: account.plan ?? null, web: null }, now);
  }
  const weekly = weeklyQuota(account.usage?.claude?.sevenDay?.utilization, account.usage?.claude?.sevenDay?.resetsAt, now);
  return combineWeeklyWithShortWindow(
    weekly,
    account.usage?.claude?.fiveHour?.utilization,
    account.usage?.claude?.fiveHour?.resetsAt,
    now,
  );
}

export interface ProviderUsageSnapshots {
  source: 'codex' | 'claude' | 'xai' | 'kimi' | 'opencode-go' | 'stepfun-plan' | 'mimo-token-plan' | 'copilot' | 'bailian-coding' | 'bailian-personal' | 'qianfan-personal' | 'zhipu-coding-plan' | 'command-code' | null;
  bailianCoding?: BailianCodingUsageSnapshot | null;
  kimi?: KimiCodingUsageSnapshot | null;
  opencodeGo?: OpenCodeGoUsageSnapshot | null;
  stepFunPlan?: StepFunPlanUsageSnapshot | null;
  copilot?: CopilotUsageSnapshot | null;
  mimoTokenPlan?: MimoTokenPlanUsageSnapshot | null;
  qianfanPersonal?: QianfanPersonalUsageSnapshot | null;
  bailianPersonal?: BailianPersonalUsageSnapshot | null;
  zhipuCodingPlan?: ZhipuCodingPlanQuotaSnapshot | null;
  zhipuByAgent?: Partial<Record<AgentKind, ZhipuCodingPlanQuotaSnapshot | null>>;
  commandCode?: CommandCodeUsageSnapshot | null;
  codex: CodexQuotaView | null;
  claude: ClaudeSubscriptionUsageSnapshot | null;
  xai: XaiSubscriptionUsageSnapshot | null;
}

/**
 * One connection's subscription usage from the scope's owner. Local and remote readers are
 * mutually exclusive; each existing hook keeps owning its cache, fetching and invalidation.
 */
function readyZhipuQuota(result: ProviderAccountUsageResult | null) {
  return result?.status === 'ready' && !result.stale && result.snapshot.kind === 'zhipu-coding-plan-quota'
    ? result.snapshot : null;
}

export function useZhipuQuotaByRuntime(provider: ProviderView | undefined) {
  const eligible = (agent: AgentKind) =>
    isZhipuCodingPlanRoute(provider?.routing[agent]) ? provider : undefined;
  const claude = readyZhipuQuota(useProviderAccountUsage(eligible('claude-code'), 'claude-code').result);
  const codex = readyZhipuQuota(useProviderAccountUsage(eligible('codex'), 'codex').result);
  const pi = readyZhipuQuota(useProviderAccountUsage(eligible('pi'), 'pi').result);
  return useMemo(() => {
    if (!provider) return undefined;
    const byAgent: ProviderUsageSnapshots['zhipuByAgent'] = {};
    // A null value still identifies a GLM route. It must not borrow another plan
    // while loading or when its credentials are unavailable.
    const snapshots = { 'claude-code': claude, codex, pi };
    for (const agent of PROVIDER_ACCOUNT_USAGE_AGENTS) {
      if (isZhipuCodingPlanRoute(provider.routing[agent])) byAgent[agent] = snapshots[agent];
    }
    return byAgent;
  }, [provider, claude, codex, pi]);
}

export function useProviderUsageSnapshots(
  provider: ProviderView,
  scope: ProviderUsageScope,
  { web = false, allowBailianPersonal = true, zhipuPerRuntime = false, readCommandCode = true }:
    { web?: boolean; allowBailianPersonal?: boolean; zhipuPerRuntime?: boolean; readCommandCode?: boolean } = {},
): ProviderUsageSnapshots {

  // Per-provider readers do not resolve accounts of providers Cindy created; those come from
  // the picker's account-pool read below.
  const reader = providerUsageReaderSource(provider);
  // A can be an explicit source in B's catalog. Reading A's own quota is local,
  // even though its catalog remains routed through B for visibility checks.
  // Normalize here so rail rows, model details and group members agree.
  const selfDeviceId = useOptionalAuthDeviceId();
  const local = scope.deviceId === null || scope.deviceId === selfDeviceId;
  const remoteDeviceId = local ? null : scope.deviceId;
  // Synthetic source-route entries (`sroute:*`) never own a plan quota of their own.
  const ownsPlanQuota = local && !isSourceRouteProviderId(provider.id);
  const qianfanAgent = ownsPlanQuota
    ? PROVIDER_ACCOUNT_USAGE_AGENTS.find(agent => isQianfanPersonalProviderView(provider, agent))
    : undefined;
  const qianfanUsage = useProviderAccountUsage(qianfanAgent ? provider : undefined, qianfanAgent);
  const existingSource = ownsPlanQuota && isStepFunPlanProvider(provider)
    ? 'stepfun-plan'
    : ownsPlanQuota && isMimoTokenPlanUsageProviderView(provider)
      ? 'mimo-token-plan'
      : ownsPlanQuota && isCopilotUsageProvider(provider) ? 'copilot'
      : providerWeeklyQuotaSource(provider) ??
        (ownsPlanQuota && isBailianCodingProviderView(provider) ? 'bailian-coding' : null) ??
        (ownsPlanQuota && allowBailianPersonal && isBailianPersonalProviderView(provider) ? 'bailian-personal' : null) ??
        (ownsPlanQuota && isZhipuPickerPlan(provider) ? 'zhipu-coding-plan' : null);
  const commandCodeAgents = readCommandCode && !existingSource && ownsPlanQuota
    ? PROVIDER_ACCOUNT_USAGE_AGENTS.filter(agent => isCommandCodeProviderView(provider, agent))
    : [];
  const source = existingSource ?? (commandCodeAgents.length ? 'command-code' : null);
  const pickerAccount = useModelPickerAccount(provider.id, scope.deviceId);
  const { snapshot: localCodex } = useCodexRateLimits(local && reader === 'codex' && !pickerAccount, provider.id);
  const localWeb = useAccountUsage(
    undefined,
    local && web && reader === 'codex' && !pickerAccount ? 'codex' : undefined,
    'openai-web',
    undefined,
    provider.id,
  );
  // Leave the engine unset so the main process picks whichever MiMo route has a stored key.
  // Only a connection that also has a Bailian route needs pinning: unpinned reads go to Bailian first.
  const mimoAgent = source === 'mimo-token-plan' && (isBailianPersonalProviderView(provider) || isBailianCodingProviderView(provider))
    ? PROVIDER_ACCOUNT_USAGE_AGENTS.find((agent) => isMimoTokenPlanUsageProviderView(provider, agent))
    : undefined;
  const readZhipuQuota = useMemo(() => {
    if (source !== 'zhipu-coding-plan' || zhipuPerRuntime) return undefined;
    const agents = PROVIDER_ACCOUNT_USAGE_AGENTS.filter(agent => isZhipuCodingPlanRoute(provider.routing[agent]));
    return async (input: { providerId: string; forceRefresh: boolean }): Promise<ProviderAccountUsageResult> => {
      // Keep the generic account reader on a confirmed GLM route. Only a missing
      // credential (a local lookup) should advance to another runtime, not a failed request.
      for (const agent of agents) {
        const request: ProviderAccountUsageRequest = { ...input, agent };
        const result = await window.electronAPI.maker.fetchProviderAccountUsage(request);
        if (result.status === 'unsupported' || (result.status === 'unavailable' && result.error === 'no-credentials')) continue;
        return result;
      }
      return { status: 'unavailable', error: 'no-credentials' };
    };
  }, [source, provider.routing, zhipuPerRuntime]);
  // Unpinned reads already skip missing keys. Only pin when the provider also
  // has an unrelated route, which must not be selected for the Command Code rail.
  const pinCommandCode = source === 'command-code' && PROVIDER_ACCOUNT_USAGE_AGENTS.some(agent => {
    const route = provider.routing[agent];
    return route && !route.disabled && !commandCodeAgents.includes(agent);
  });
  const mixedPlanAgents = useMemo(() => qianfanAgent && source
    ? PROVIDER_ACCOUNT_USAGE_AGENTS.filter(agent => {
        if (isQianfanPersonalProviderView(provider, agent)) return false;
        if (isRoutingQuotaPlan(source)) return routingPlanReaders[source](provider, agent);
        if (source === 'bailian-personal') return isBailianPersonalProviderView(provider, agent);
        if (source === 'bailian-coding') return isBailianCodingProviderView(provider, agent);
        return false;
      })
    : [], [provider, qianfanAgent, source]);
  const accountUsage = useProviderAccountUsage(
    source === 'copilot' || source === 'kimi' || source === 'opencode-go' || source === 'stepfun-plan' || source === 'mimo-token-plan' ||
      source === 'bailian-personal' || source === 'bailian-coding' || source === 'command-code' || readZhipuQuota ? provider : undefined,
    mixedPlanAgents[0] ?? mimoAgent ?? (pinCommandCode ? commandCodeAgents[0] : undefined),
    remoteDeviceId,
    { credentialFallbackAgents: mixedPlanAgents },
    readZhipuQuota,
  );
  // The mixed-route case leaves room for at most two Command Code runtimes.
  // Only a missing key permits fallback, not an authenticated account failure.
  const fallbackAgent = mixedPlanAgents.length === 0 && pinCommandCode && accountUsage.result?.status === 'unavailable'
    && accountUsage.result.error === 'no-credentials' ? commandCodeAgents[1] : undefined;
  const fallbackUsage = useProviderAccountUsage(fallbackAgent ? provider : undefined, fallbackAgent);
  const commandCodeResult = fallbackAgent ? fallbackUsage.result : accountUsage.result;
  const localClaude = useClaudeSubscriptionUsage(local && reader === 'claude' && !pickerAccount, provider.id);
  const localXai = useXaiSubscriptionUsage(local && source === 'xai', provider.id);
  const remoteCodex = useRemoteCodexAccountUsage(
    reader === 'codex' && !pickerAccount ? remoteDeviceId : null,
    provider.id,
    { live: true, web },
  );
  const remoteClaude = useRemoteClaudeSubscriptionUsage(
    reader === 'claude' && !pickerAccount ? remoteDeviceId : null,
    provider.id,
  );
  const remoteXai = useRemoteXaiSubscriptionUsage(
    source === 'xai' ? remoteDeviceId : null,
    provider.id,
  );
  const codex = useMemo(
    () =>
      source !== 'codex'
        ? null
        : pickerAccount
          ? { buckets: poolCodexBuckets(pickerAccount.usage), planType: pickerAccount.plan ?? null, web: null, nativeAccountPool: true }
          : local ? localCodexQuotaView(localCodex, localWeb) : remoteCodexQuotaView(remoteCodex),
    [source, local, localCodex, localWeb, remoteCodex, pickerAccount],
  );
  return {
    source,
    bailianCoding: source === 'bailian-coding' && accountUsage.result?.status === 'ready' && !accountUsage.result.stale
      && accountUsage.result.snapshot.kind === 'bailian-coding-quota' ? accountUsage.result.snapshot : null,
    kimi: source === 'kimi' && accountUsage.result?.status === 'ready' && !accountUsage.result.stale
      && accountUsage.result.snapshot.kind === 'kimi-coding-quota' ? accountUsage.result.snapshot : null,
    stepFunPlan: source === 'stepfun-plan' && accountUsage.result?.status === 'ready' && !accountUsage.result.stale
      && accountUsage.result.snapshot.kind === 'stepfun-plan-quota' ? accountUsage.result.snapshot : null,
    copilot: source === 'copilot' && accountUsage.result?.status === 'ready' && !accountUsage.result.stale
      && accountUsage.result.snapshot.kind === 'copilot-quota' ? accountUsage.result.snapshot : null,
    mimoTokenPlan: source === 'mimo-token-plan' && accountUsage.result?.status === 'ready' && !accountUsage.result.stale
      && accountUsage.result.snapshot.kind === 'mimo-token-plan-quota' ? accountUsage.result.snapshot : null,
    qianfanPersonal: qianfanUsage.result?.status === 'ready' && !qianfanUsage.result.stale
      && qianfanUsage.result.snapshot.kind === 'qianfan-personal-quota' ? qianfanUsage.result.snapshot : null,
    bailianPersonal: source === 'bailian-personal' && accountUsage.result?.status === 'ready' && !accountUsage.result.stale
      && accountUsage.result.snapshot.kind === 'bailian-personal-quota' ? accountUsage.result.snapshot : null,
    zhipuCodingPlan: source === 'zhipu-coding-plan' && accountUsage.result?.status === 'ready' && !accountUsage.result.stale
      && accountUsage.result.snapshot.kind === 'zhipu-coding-plan-quota' ? accountUsage.result.snapshot : null,
    commandCode: source === 'command-code' && commandCodeResult?.status === 'ready' && !commandCodeResult.stale
      && commandCodeResult.snapshot.kind === 'command-code-quota' ? commandCodeResult.snapshot : null,
    opencodeGo: source === 'opencode-go' && accountUsage.result?.status === 'ready' && !accountUsage.result.stale
      && accountUsage.result.snapshot.kind === 'opencode-go-quota' ? accountUsage.result.snapshot : null,
    codex,
    claude: source === 'claude' ? (pickerAccount ? pickerAccount.usage?.claude ?? null : local ? localClaude : remoteClaude) : null,
    xai: source === 'xai' ? (local ? localXai : remoteXai) : null,
  };
}

export function useProviderWeeklyQuota(
  provider: ProviderView,
  scope: ProviderUsageScope,
): ProviderWeeklyQuota | null {
  return useWeeklyQuotaFromSnapshots(useProviderUsageSnapshots(provider, scope));
}

/** Reuse one account reader for the rail's bar and short-window warning. */
export function useWeeklyQuotaFromSnapshots({ source, codex, claude, xai, kimi, opencodeGo, stepFunPlan, mimoTokenPlan, copilot, bailianPersonal, bailianCoding, zhipuCodingPlan, commandCode }: ProviderUsageSnapshots): ProviderWeeklyQuota | null {
  const [nowMs, setNowMs] = useState(Date.now);
  // Local display clock only; fetching and cached-first updates remain in the
  // existing hooks. Hide expired windows even when the panel is left open.
  useEffect(() => {
    if (!source) return;
    const timer = setInterval(() => setNowMs(Date.now()), source === 'zhipu-coding-plan' ? 1000 : 30_000);
    return () => clearInterval(timer);
  }, [source]);
  if (source === 'kimi') {
    const weeklyWindow = kimi?.windows.find(w => w.id === 'limit_7d');
    const shortWindow = kimi?.windows.find(w => w.id === 'limit_5h');
    const weekly = weeklyQuota(weeklyWindow?.usedPercent, weeklyWindow?.resetsAt ? weeklyWindow.resetsAt / 1000 : null, nowMs);
    return combineWeeklyWithShortWindow(
      weekly,
      shortWindow?.usedPercent,
      shortWindow?.resetsAt ? shortWindow.resetsAt / 1000 : null,
      nowMs,
    );
  }
  if (source === 'stepfun-plan') {
    const buckets = currentStepFunPlanBuckets(stepFunPlan, nowMs);
    const bucket = buckets.length === 1 ? buckets[0] : undefined;
    return bucket ? { usedPercent: bucket.usedPercent, resetsAt: bucket.resetsAt === null ? null : bucket.resetsAt / 1000, planAllowance: true } : null;
  }
  if (source === 'copilot') {
    const active = currentCopilotUsage(copilot, nowMs);
    return active?.percentRemaining == null ? null : {
      usedPercent: 100 - active.percentRemaining,
      resetsAt: active.resetsAt === null ? null : active.resetsAt / 1000,
      planAllowance: true,
    };
  }
  if (source === 'bailian-coding') {
    const window = limitingBailianCodingWindow(bailianCoding, nowMs);
    return window ? { usedPercent: 100 * (1 - window.remaining / window.total), resetsAt: window.resetsAt === null ? null : window.resetsAt / 1000, planAllowance: true } : null;
  }
  if (source === 'mimo-token-plan') {
    const current = currentMimoTokenPlanSnapshot(mimoTokenPlan, nowMs);
    return current
      ? {
          usedPercent: current.usedPercent,
          resetsAt: current.resetsAt === null ? null : current.resetsAt / 1000,
          planAllowance: true,
        }
      : null;
  }
  if (source === 'zhipu-coding-plan') {
    const { plan, windows } = zhipuPickerQuota(zhipuCodingPlan);
    const live = windows.flatMap(window => {
      const quota = weeklyQuota(window.usedPercent, window.resetsAt, nowMs);
      return quota ? [{ ...window, usedPercent: quota.usedPercent }] : [];
    });
    const short = live.find(window => window.windowMinutes === FIVE_HOUR_WINDOW_MINUTES);
    const weekly = live.find(window => window.windowMinutes === WEEKLY_WINDOW_MINUTES);
    const shortThrottled = !!short && !!weekly
      && short.usedPercent >= 100
      && Math.round(100 - weekly.usedPercent) > 0;
    const tightest = shortThrottled ? short : weekly ?? short;
    return tightest ? {
      usedPercent: tightest.usedPercent,
      resetsAt: tightest.resetsAt,
      shortThrottled,
      cycleRemaining: shortThrottled && weekly ? Math.round(100 - weekly.usedPercent) : null,
      zhipuPlan: { plan, windows: live },
    } : null;
  }
  if (source === 'bailian-personal' && bailianPersonal) {
    const quota = weeklyQuota(bailianPersonal.usedPercent, bailianPersonal.resetsAt === null ? null : bailianPersonal.resetsAt / 1000, nowMs);
    return quota ? { ...quota, monthly: true } : null;
  }
  if (source === 'command-code') {
    let quota: ProviderWeeklyQuota | null = null;
    for (const window of commandCode?.windows ?? []) {
      const candidate = weeklyQuota(window.usedPercent, window.resetsAt === null ? null : window.resetsAt / 1000, nowMs);
      if (candidate && (!quota || candidate.usedPercent >= quota.usedPercent)) {
        quota = { ...candidate, labelKey: COMMAND_CODE_WINDOW_LABELS[window.id] };
      }
    }
    return quota;
  }
  if (source === 'opencode-go') {
    const weeklyWindow = opencodeGo?.windows.find(w => w.id === 'weekly');
    const rollingWindow = opencodeGo?.windows.find(w => w.id === 'rolling');
    const weekly = weeklyQuota(weeklyWindow?.usedPercent, weeklyWindow?.resetsAt ? weeklyWindow.resetsAt / 1000 : null, nowMs);
    return combineWeeklyWithShortWindow(
      weekly,
      rollingWindow?.usedPercent,
      rollingWindow?.resetsAt ? rollingWindow.resetsAt / 1000 : null,
      nowMs,
    );
  }
  if (source === 'codex') return codexWeeklyQuota(codex, nowMs);
  if (source === 'claude') {
    const weekly = weeklyQuota(claude?.sevenDay?.utilization, claude?.sevenDay?.resetsAt, nowMs);
    return combineWeeklyWithShortWindow(weekly, claude?.fiveHour?.utilization, claude?.fiveHour?.resetsAt, nowMs);
  }
  if (source === 'xai' && isXaiWeeklyUsageCurrent(xai, nowMs))
    return weeklyQuota(xai?.creditUsagePercent, xai?.resetsAt, nowMs);
  return null;
}
