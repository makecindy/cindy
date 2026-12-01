/**
 * 「现在怎么走」第三列用的账号：本机几个供应商(含插件引擎)各自账号池里的账号，以及每个账号此刻还剩多少额度。
 * 读的是供应商页、智能路由页账号那一行同一个只读接口(subscriptionAccounts.command 的 read)，不另开通道；
 * 只在打开页面、供应商列表变了或这个供应商的账号变了时读，不轮询。
 * 自己的另一台电脑上的账号走同一个接口(经 device-link，账号管理通道只对本机和同账号电脑开放，电脑组页已在用)，见
 * useRemoteProviderAccountPools。别人分享来的供应商读不到对方的账号是谁，只有对方开放时带过来的不记名额度
 * (useShareQuotaAccounts，与分享详情页同一个 insights 接口)。
 */
import { useEffect, useMemo, useState } from 'react';

import { useLiveQuotaForeground } from '@/hooks/useLiveQuotaForeground';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import type { TFunction } from 'i18next';

import { pluginEngineUsageAccount } from '@/components/status/pluginEngineUsageAccount';
import { buildSubscriptionAccountUsageCard, quotaWindowLabel, type UsageCardAccount } from '@/components/status/usageCardModel';
import { formatClaudeSubscriptionPlanLabel, formatCodexPlanLabel } from '@/lib/subscriptionPlanLabel';
import { createLogger } from '@/lib/logger';
import { tightestRemainingPercent } from '@/lib/quotaHeadline';
import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import { effectivePluginWindowMinutes, selectPluginWindowsForModel, type PluginQuotaModelRef } from '@cindy/maker-shared/plugin-engine-quota';
import { resetTimeLevel, strongerQuotaLevel, willLeaveQuotaUnused, type QuotaLevel } from '@cindy/maker-shared/quota-level';

import type { ProviderShareQuotaAccount } from '../../../shared/providerShareInsights';
import {
  SUBSCRIPTION_ACCOUNTS_CHANGED,
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  type SubscriptionAccountView,
  type SubscriptionPoolView,
} from '../../../shared/subscriptionAccounts';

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

/** 估计到重置时至少还剩这么多个百分点才提醒(用户说的是「有一定量的余额」)。 */
const RESET_SOON_MIN_UNUSED = 10;

/** 一个账号里「快重置了、照现在的速度用不完」的那份额度。 */
export interface AccountResetSoon {
  /** 一天内重置为 warn，六小时内为 crit(与各端共用的 resetTimeLevel)。 */
  level: Exclude<QuotaLevel, 'normal'>;
  /** 那个窗口还剩多少(%)。 */
  remaining: number;
  /** 那个窗口什么时候重置(epoch 秒)。 */
  resetsAt: number;
}

/**
 * 这个账号有没有快重置、照现在的速度到重置时还用不完的额度——混合余额的界面上唯一要用户自己留意的事(2026-11-30 用户裁决：
 * 哪个账号快用完由路由去换，用户不用关心；快重置了还没用完的才需要他加快用)。判断用各端共用的那一条(quota-level 的
 * willLeaveQuotaUnused / resetTimeLevel)：只看超过一天的窗口(周限)，5 小时窗口总在一天内重置，不算。几个窗口都是时取最急的。
 */
export function accountResetSoon(account: Pick<SubscriptionAccountView, 'usage'>, nowMs: number): AccountResetSoon | null {
  const usage = account.usage;
  const codex = usage?.codex ? matchCodexBucketForModel(usage.codex.buckets, undefined, nowMs) : null;
  const windows: { usedPercent: number | null | undefined; resetsAtMs: number | null | undefined; minutes: number | null | undefined }[] = [
    ...(usage?.claude?.sevenDay
      ? [{ usedPercent: usage.claude.sevenDay.utilization, resetsAtMs: (usage.claude.sevenDay.resetsAt ?? 0) * 1000, minutes: 10_080 }] : []),
    ...[codex?.primary, codex?.secondary].flatMap((window) => (window
      ? [{ usedPercent: window.usedPercent, resetsAtMs: (window.resetsAt ?? 0) * 1000, minutes: window.windowMinutes }] : [])),
    ...(usage?.plugin?.windows ?? []).map((window) => ({
      usedPercent: 100 - window.remainingPercent, resetsAtMs: window.resetsAt, minutes: effectivePluginWindowMinutes(window),
    })),
  ];
  let found: AccountResetSoon | null = null;
  for (const window of windows) {
    if (typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) continue;
    if (typeof window.resetsAtMs !== 'number' || !Number.isFinite(window.resetsAtMs) || !window.minutes) continue;
    const leftMs = window.resetsAtMs - nowMs;
    const windowMs = window.minutes * 60_000;
    // 「一定量」：照现在的速度用到重置，估计还会剩下不到 RESET_SOON_MIN_UNUSED 个百分点的不提醒——差不多正好用完，不值得打扰。
    const elapsedMs = windowMs - leftMs;
    const projectedUnused = elapsedMs > 0 ? 100 - window.usedPercent - (window.usedPercent / elapsedMs) * leftMs : 0;
    if (projectedUnused < RESET_SOON_MIN_UNUSED) continue;
    const level = resetTimeLevel(leftMs, willLeaveQuotaUnused({ usedPercent: window.usedPercent, windowMs, leftMs }));
    if (level === 'normal' || (found && strongerQuotaLevel(found.level, level) === found.level)) continue;
    found = { level, remaining: Math.round(Math.max(0, Math.min(100, 100 - window.usedPercent))), resetsAt: window.resetsAtMs / 1000 };
  }
  return found;
}

/** 这几个本机供应商各自的账号池；读不到或还没读回来的不在结果里。 */
export function useProviderAccountPools(providerIds: readonly string[], refreshKey: unknown = null): ReadonlyMap<string, SubscriptionPoolView> {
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
  }, [ids, refreshKey]);
  return pools;
}

/** 自己的另一台电脑上的一个供应商(那台电脑上的供应商 id)。 */
export interface RemoteAccountPoolTarget { deviceId: string; providerId: string }
export const remoteAccountPoolKey = (target: RemoteAccountPoolTarget): string => `${target.deviceId}\u0000${target.providerId}`;
/** 同一个目标两次读取至少隔这么久：那台电脑上任务起落、额度刷新时会连着发几次「账号变了」，合成一次读。 */
const REMOTE_POOL_MIN_GAP_MS = 15_000;
/** 一张图最多读这么多个(电脑 × 供应商)：每个是一次经中转的远程调用，不随路由里的来源无限增长。 */
const REMOTE_POOL_TARGET_LIMIT = 12;
/**
 * 几处界面(设置里的关系图、模型选择器、任务右下角的用量指示器)会同时要同一份远程读数：按「数据归属 + 目标」共用一次调用，
 * 两次真正的调用之间的最短间隔也按这一份算——开着几处，对那台电脑的调用次数仍和只开一处一样。
 * `dirty`：那边推来「变了」之后，手头这份不能再给新来的界面用，下一次读必须真的去读(仍受最短间隔约束)。
 */
interface SharedRead<T> { at: number; flight: Promise<T | null>; dirty: boolean }
const sharedRemotePoolReads = new Map<string, SharedRead<SubscriptionPoolView>>();
const sharedShareQuotaReads = new Map<string, SharedRead<ShareQuotaView>>();
/** 同一个分享两次读取至少隔这么久(回到前台、几处界面先后打开都算在内)。 */
const SHARE_QUOTA_MIN_GAP_MS = 30_000;
/** 记下一次读取，顺手丢掉早就过了间隔的旧记录(换过账号、去掉的目标不留着)。 */
function rememberSharedRead<T>(reads: Map<string, SharedRead<T>>, key: string, read: SharedRead<T>): void {
  for (const [known, value] of reads) if (read.at - value.at > 10 * 60_000) reads.delete(known);
  reads.set(key, read);
}
/** 测试之间清掉共用的读数。 */
export function resetSharedQuotaReadsForTest(): void {
  sharedRemotePoolReads.clear();
  sharedShareQuotaReads.clear();
}

/**
 * 自己的另外几台电脑上这几个供应商各自的账号池(键见 remoteAccountPoolKey)；读不到(离线、旧版本没有这个接口、不是账号池)
 * 或还没读回来的不在结果里，图上就只画到那台电脑。
 * 读取开销(engineering-conventions.md §8、server-channel-review.md)：每个目标打开页面时读一次(一次 device-link 调用，回包是
 * 那个供应商的几个账号)；那台电脑推来这个供应商的「账号变了」、或它从离线回到在线时再读，同一目标两次之间至少隔
 * REMOTE_POOL_MIN_GAP_MS，正在读时来的变化合成读完后的一次；不轮询、失败不重试。窗口隐藏时不读，回到前台读一次；
 * 卸载后停止，迟到的结果丢弃。几处界面同时在看时共用一次调用和同一个最短间隔(sharedRemotePoolReads)。
 */
export function useRemoteProviderAccountPools(targets: readonly RemoteAccountPoolTarget[]): ReadonlyMap<string, SubscriptionPoolView> {
  const key = [...new Set(targets.map(remoteAccountPoolKey))].sort().slice(0, REMOTE_POOL_TARGET_LIMIT).join('\n');
  const list = useMemo((): RemoteAccountPoolTarget[] => (key ? key.split('\n').map((item) => {
    const [deviceId, providerId] = item.split('\u0000');
    return { deviceId: deviceId!, providerId: providerId! };
  }) : []), [key]);
  const foreground = useLiveQuotaForeground(list.length > 0);
  const [pools, setPools] = useState<ReadonlyMap<string, SubscriptionPoolView>>(() => new Map());
  useEffect(() => {
    // 目标变了：不再需要的先去掉(换了账号、路由里去掉了那台电脑)。
    const wanted = new Set(list.map(remoteAccountPoolKey));
    setPools((previous) => ([...previous.keys()].every((id) => wanted.has(id)) ? previous : new Map([...previous].filter(([id]) => wanted.has(id)))));
  }, [list]);
  useEffect(() => {
    const link = window.electronAPI?.deviceLink;
    if (!link?.invoke || list.length === 0 || !foreground) return undefined;
    const owner = getDataOwnerGeneration();
    let cancelled = false;
    const state = new Map(list.map((target) => [remoteAccountPoolKey(target), { target, reading: false, again: false, timer: 0, online: null as boolean | null }]));
    const sharedKey = (target: RemoteAccountPoolTarget) => JSON.stringify([owner, target.deviceId, target.providerId]);
    /** changed：那边变了(推来「账号变了」、从离线回到在线)，手头共用的那份作废，必须重新读。 */
    const read = async (entry: NonNullable<ReturnType<typeof state.get>>, changed = false) => {
      if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
      const key = sharedKey(entry.target);
      let shared = sharedRemotePoolReads.get(key);
      if (shared && changed) shared.dirty = true;
      if (entry.reading) { entry.again = true; return; }
      const wait = (shared?.at ?? 0) + REMOTE_POOL_MIN_GAP_MS - Date.now();
      if (shared && wait > 0 && shared.dirty) {
        if (!entry.timer) entry.timer = window.setTimeout(() => { entry.timer = 0; void read(entry); }, wait);
        return;
      }
      if (!shared || wait <= 0) {
        const { deviceId, providerId } = entry.target;
        shared = {
          at: Date.now(),
          dirty: false,
          flight: (link.invoke(deviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [{ action: 'read', providerId }], { background: true }) as Promise<SubscriptionPoolView | null>)
            .then((result) => (result?.providerId === providerId && Array.isArray(result.accounts) ? result : null)),
        };
        rememberSharedRead(sharedRemotePoolReads, key, shared);
      }
      entry.reading = true;
      let next: SubscriptionPoolView | null = null;
      try {
        next = await shared.flight;
        entry.online = true;
      } catch (error) {
        // 离线、旧版本或那里不是账号池：只画到那台电脑，等它重新上线或账号变了再读。
        entry.online = false;
        log.warn('accounts on another computer unavailable for the routing map', error);
      } finally {
        entry.reading = false;
      }
      if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
      const id = remoteAccountPoolKey(entry.target);
      setPools((previous) => {
        const merged = new Map(previous);
        if (next) merged.set(id, next);
        else merged.delete(id);
        return merged;
      });
      if (entry.again) { entry.again = false; void read(entry); }
    };
    for (const entry of state.values()) void read(entry);
    const offPush = link.onRemotePush?.((push, stamp) => {
      if (push.channel !== SUBSCRIPTION_ACCOUNTS_CHANGED) return;
      const providerId = (push.payload as { providerId?: unknown } | null)?.providerId;
      const entry = typeof providerId === 'string' ? state.get(remoteAccountPoolKey({ deviceId: push.deviceId, providerId })) : undefined;
      if (entry && isDeviceLinkRemotePushCurrent(push, stamp)) {
        // All mounted surfaces receive the same push. Let each mark its read dirty
        // before any of them starts a new flight, so the second listener joins it.
        const shared = sharedRemotePoolReads.get(sharedKey(entry.target));
        if (shared) shared.dirty = true;
        if (!entry.timer) entry.timer = window.setTimeout(() => { entry.timer = 0; void read(entry); }, 0);
      }
    });
    const offPresence = link.onPresenceChanged?.((snapshot) => {
      for (const entry of state.values()) {
        if (entry.target.deviceId !== snapshot.deviceId) continue;
        // 只在它从读不到变回在线时补读；在线期间的忙闲、改名不触发。
        const was = entry.online;
        if (!snapshot.online) entry.online = false;
        else if (was === false) {
          const shared = sharedRemotePoolReads.get(sharedKey(entry.target));
          if (shared) shared.dirty = true;
          if (!entry.timer) entry.timer = window.setTimeout(() => { entry.timer = 0; void read(entry); }, 0);
        }
      }
    });
    return () => {
      cancelled = true;
      for (const entry of state.values()) if (entry.timer) window.clearTimeout(entry.timer);
      offPush?.();
      offPresence?.();
    };
  }, [list, foreground]);
  return pools;
}

/** 别人分享来的一个供应商带过来的额度：一个账号一份，不带账号名；`group` = 对方那边是几台电脑合成的组。 */
export interface ShareQuotaView { group: boolean; accounts: ProviderShareQuotaAccount[] }
const SHARE_QUOTA_LIMIT = 12;

/**
 * 这几个收到的分享各自带过来的额度(键 = 分享 id)。对方没开放查看额度、离线、版本较旧或读不到的不在结果里。
 * 读的是分享详情页同一个只读接口(providerShare 的 insights，不要用量明细)；每个分享打开页面时读一次，窗口回到前台时
 * 再读一次，不轮询、失败不重试，一张图最多读 SHARE_QUOTA_LIMIT 个；卸载后停止，迟到的结果丢弃。同一个分享两次读取至少隔
 * SHARE_QUOTA_MIN_GAP_MS，几处界面同时在看时共用一次调用。
 */
export function useShareQuotaAccounts(shareIds: readonly string[]): ReadonlyMap<string, ShareQuotaView> {
  const key = [...new Set(shareIds)].sort().slice(0, SHARE_QUOTA_LIMIT).join('\n');
  const ids = useMemo(() => (key ? key.split('\n') : []), [key]);
  const foreground = useLiveQuotaForeground(ids.length > 0);
  const [quota, setQuota] = useState<ReadonlyMap<string, ShareQuotaView>>(() => new Map());
  useEffect(() => {
    setQuota((previous) => ([...previous.keys()].every((id) => ids.includes(id)) ? previous : new Map([...previous].filter(([id]) => ids.includes(id)))));
  }, [ids]);
  useEffect(() => {
    const api = window.electronAPI?.providerShare;
    if (!api?.command || ids.length === 0 || !foreground) return undefined;
    const owner = getDataOwnerGeneration();
    let cancelled = false;
    for (const shareId of ids) {
      const key = JSON.stringify([owner, shareId]);
      let shared = sharedShareQuotaReads.get(key);
      if (!shared || Date.now() - shared.at >= SHARE_QUOTA_MIN_GAP_MS) {
        shared = {
          at: Date.now(),
          dirty: false,
          flight: api.command({ action: 'insights', shareId, includeUsage: false })
            .then((view): ShareQuotaView | null => (view?.status?.quota === 'ready' && view.quota && Array.isArray(view.quota.accounts)
              ? { group: view.quota.group === true, accounts: view.quota.accounts } : null)),
        };
        rememberSharedRead(sharedShareQuotaReads, key, shared);
      }
      void shared.flight
        .catch((error: unknown) => {
          // 对方没开放、离线或版本较旧：图上照旧只写选路时读到的那一个数。
          log.warn('share quota unavailable for the routing map', error);
          return null;
        })
        .then((next) => {
          if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
          setQuota((previous) => {
            const merged = new Map(previous);
            if (next) merged.set(shareId, next);
            else merged.delete(shareId);
            return merged;
          });
        });
    }
    return () => { cancelled = true; };
  }, [ids, foreground]);
  return quota;
}

/** 分享带过来的一个不记名账号还剩多少：没过期的窗口里最紧的那个；没有可读的窗口(未开放、不限量、读不到)时为 null。 */
export function shareAccountLeftPercent(account: ProviderShareQuotaAccount, nowMs: number): number | null {
  if (account.state !== 'ready') return null;
  return tightestRemainingPercent(account.windows
    .filter((window) => !(window.resetsAt != null && window.resetsAt <= nowMs))
    .map((window) => window.remainingPercent));
}

/** 这个不记名账号的余额卡：各窗口剩多少、多久后重置；写法与分享详情页一致，不含任何账号身份。 */
export function shareAccountUsageCard(account: ProviderShareQuotaAccount, options: { title: string; t: TFunction }): UsageCardAccount {
  const { title, t } = options;
  const windows = account.state === 'ready' ? account.windows : [];
  return {
    title,
    windows: windows.map((window, index) => ({
      key: String(index),
      title: window.label || (window.windowMinutes ? quotaWindowLabel(window.windowMinutes, t) : t(`providerShare.insights.${window.kind}`)),
      showRemaining: true,
      window: { utilization: 100 - window.remainingPercent, resetsAt: window.resetsAt === null ? null : window.resetsAt / 1000 },
    })),
    ...(windows.length === 0 ? { emptyText: t(`providerShare.insights.${account.state === 'ready' ? 'unavailable' : account.state}`) } : {}),
  };
}
