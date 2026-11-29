/**
 * 「现在怎么走」第三列用的账号：本机几个供应商(含插件引擎)各自账号池里的账号，以及每个账号此刻还剩多少额度。
 * 读的是供应商页、智能路由页账号那一行同一个只读接口(subscriptionAccounts.command 的 read)，不另开通道；
 * 只在打开页面、供应商列表变了或这个供应商的账号变了时读，不轮询。别的电脑与分享来的供应商读不到对方的账号，不在这里。
 */
import { useEffect, useMemo, useState } from 'react';
import type { TFunction } from 'i18next';

import { pluginEngineUsageAccount } from '@/components/status/pluginEngineUsageAccount';
import { buildSubscriptionAccountUsageCard, type UsageCardAccount } from '@/components/status/usageCardModel';
import { formatClaudeSubscriptionPlanLabel, formatCodexPlanLabel } from '@/lib/subscriptionPlanLabel';
import { createLogger } from '@/lib/logger';
import { tightestRemainingPercent } from '@/lib/quotaHeadline';
import { selectPluginWindowsForModel, type PluginQuotaModelRef } from '@cindy/maker-shared/plugin-engine-quota';

import type { SubscriptionAccountView, SubscriptionPoolView } from '../../../shared/subscriptionAccounts';

const log = createLogger('providerAccountPools');

/**
 * 关系图里鼠标停在某个账号格上时弹出的订阅余额卡（与状态栏和供应商页同一个 QuotaHoverCard 模型）。
 * 有额度快照时展示各窗口进度条、重置时间、速率趋势与余额明细；已暂停或异常状态补一条提示；
 * 尚未读到额度快照的订阅账号也返回带身份与套餐的空卡，避免退回浏览器原生 title。API key 账号不弹订阅卡。
 */
export function accountUsageCard(
  account: Pick<SubscriptionAccountView, 'usage' | 'identity' | 'plan' | 'planType' | 'planTier' | 'planDisplayName' | 'paused' | 'status' | 'apiKey'>,
  options: {
    providerName: string;
    label: string;
    t: TFunction;
    nowMs: number;
    locale?: string;
  },
): UsageCardAccount | null {
  const { providerName, label, t, nowMs, locale } = options;
  if (account.apiKey) return null;
  const identity = account.identity || label;
  const base: UsageCardAccount | null = account.usage?.plugin
    ? pluginEngineUsageAccount(account.usage.plugin, {
        title: providerName,
        now: nowMs,
        language: locale ?? 'en',
        t,
        identity,
        planLabel: account.plan ?? null,
      })
    : buildSubscriptionAccountUsageCard(account.usage, t, nowMs, locale);

  const fallbackPlan =
    account.usage?.claude || account.planTier || account.planDisplayName
      ? formatClaudeSubscriptionPlanLabel(account.plan, account.planTier, account.planDisplayName)
      : formatCodexPlanLabel(account.planType ?? account.plan) ?? account.plan ?? null;

  const notices: Array<{ text: string; tone: 'warn' | 'crit' }> = [...(base?.notices ?? [])];
  if (account.paused) {
    notices.push({ text: t('providerGroup.member.status.paused'), tone: 'warn' });
  } else if (account.status && account.status !== 'ready') {
    const key = `subscriptionAccounts.${account.status === 'signed-out' ? 'signedOut' : account.status}`;
    notices.push({ text: t(key), tone: account.status === 'limited' ? 'crit' : 'warn' });
  }

  if (base) {
    return {
      ...base,
      title: base.title || providerName,
      identity: base.identity ?? identity,
      planLabel: base.planLabel ?? fallbackPlan,
      ...(notices.length > 0 ? { notices } : {}),
    };
  }
  return {
    title: providerName,
    identity,
    ...(fallbackPlan ? { planLabel: fallbackPlan } : {}),
    windows: [],
    emptyText: t('quotaCard.noWindows'),
    ...(notices.length > 0 ? { notices } : {}),
  };
}

/**
 * 一个账号此刻还剩多少额度(%)：没过期的窗口里最紧的那个(lib/quotaHeadline.ts，全应用同一条规则)。读不到为 null。
 * 插件引擎的账号按插件报的剩余比例，只管某几个模型的窗口也算：有的引擎(Antigravity)每个窗口都按模型分，
 * 跳过它们这个账号就没有数可写(2026-11-29 dash 发现关系图上它的账号是空的)。
 * `model`：问的是这个账号在某个模型上还剩多少(指定了模型的来源)时，只看管这个模型的那一组窗口，
 * 与任务右下角的用量指示器同一个挑法(selectPluginWindowsForModel)——Gemini 的来源不被 Claude 那一组的额度拖低。
 */
export function accountLeftPercent(
  account: Pick<SubscriptionAccountView, 'usage'>, t: TFunction, nowMs: number, model?: PluginQuotaModelRef | null,
): number | null {
  const reported = account.usage?.plugin?.windows;
  const plugin = (model && reported?.length
    ? selectPluginWindowsForModel(reported, model, nowMs, { strictModelMatch: false, includeExpired: false }).windows
    : reported
  )?.filter((window) => window.resetsAt === undefined || window.resetsAt > nowMs);
  if (plugin?.length) return tightestRemainingPercent(plugin.map((window) => window.remainingPercent));
  const card = buildSubscriptionAccountUsageCard(account.usage, t, nowMs);
  return tightestRemainingPercent((card?.windows ?? [])
    .filter(({ window }) => Number.isFinite(window.utilization) && !(window.resetsAt != null && window.resetsAt * 1000 <= nowMs))
    .map(({ window }) => 100 - window.utilization));
}

/** 这几个本机供应商各自的账号池；读不到或还没读回来的不在结果里。 */
export function useProviderAccountPools(providerIds: readonly string[]): ReadonlyMap<string, SubscriptionPoolView> {
  const key = [...new Set(providerIds)].sort().join('\n');
  const ids = useMemo(() => (key ? key.split('\n') : []), [key]);
  const [pools, setPools] = useState<ReadonlyMap<string, SubscriptionPoolView>>(() => new Map());
  useEffect(() => {
    const api = window.electronAPI?.subscriptionAccounts;
    if (!api || ids.length === 0) {
      setPools(new Map());
      return;
    }
    let cancelled = false;
    // 正在读时又来的变化合成读完后补读一次：额度刷新时账号池会连发几次变化，不堆起并发读取。
    const reading = new Map<string, { again: boolean }>();
    const read = async (providerId: string) => {
      const current = reading.get(providerId);
      if (current) {
        current.again = true;
        return;
      }
      const state = { again: false };
      reading.set(providerId, state);
      try {
        do {
          state.again = false;
          let next: SubscriptionPoolView | null = null;
          try {
            next = await api.command({ action: 'read', providerId });
          } catch (error) {
            // 读不到就只画到供应商这一级；供应商页里仍能看到账号和原因。
            log.warn('provider accounts unavailable for the routing map', error);
          }
          if (cancelled) return;
          setPools((previous) => {
            const merged = new Map(previous);
            if (next && Array.isArray(next.accounts)) merged.set(providerId, next);
            else merged.delete(providerId);
            return merged;
          });
        } while (state.again && !cancelled);
      } finally {
        reading.delete(providerId);
      }
    };
    // 供应商列表变了：不再需要的先去掉，再读一遍现在这几个。
    setPools((previous) => new Map([...previous].filter(([id]) => ids.includes(id))));
    for (const providerId of ids) void read(providerId);
    const off = api.onChanged((event) => { if (ids.includes(event.providerId)) void read(event.providerId); });
    return () => {
      cancelled = true;
      off();
    };
  }, [ids]);
  return pools;
}
