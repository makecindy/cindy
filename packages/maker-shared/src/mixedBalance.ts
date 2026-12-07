/**
 * 只放得下一个数字的地方怎么写订阅余额，以及由它拼出来的「混合余额」(2026-11-29、11-30 用户裁决，规则见
 * docs/product-rules/model-groups.md §3.5「别处的余额也写混合的」)。Desktop 的关系图、模型选择器、任务右下角的用量指示器，
 * 和 Mobile 的模型选择器、任务菜单用的是这一份，同一个账号、同一条路由在各端写的才是同一个数：
 *   - 一个账号：平时健康时直接取没过期的长窗（周限/月限）剩余百分比；仅当 5h 等短窗归零（<=0%）真正被限流卡住且长窗仍有余量时才切到 0%。
 *   - 几个成员合成的一格(几个账号的供应商、一台电脑、一条路由)：成员各自那个数的平均；没有订阅余额的成员
 *     (按量计费、读不到)不算。平均会盖住个别用完的成员，所以这种格子的明细要逐个列出成员。
 *   - 只提示一件事：有超过一天的窗口(周限)快重置了、照现在的速度还用不完——这部分可以尽情用
 *     (界面上叫「尽情用」，2026-12-05 用户裁决，取代「快过期」：是邀请，不是损失警告)。
 * 这里只有纯计算，不读数据、不带文案。
 */
import { matchCodexBucketForModel, type BucketSnapshotLike } from './codexUsageBuckets';
import { effectivePluginWindowMinutes, parsePluginQuotaWindowLabel, selectPluginWindowsForModel, type PluginQuotaModelRef, type PluginQuotaWindow } from './pluginEngineQuota';
import { isShortQuotaWindow, isSinglePluginQuotaPool, quotaWindowGroupKey } from './quotaPoolMath';
import {
  QUOTA_EXPIRING_MIN_UNUSED_PERCENT,
  QUOTA_RESET_CRIT_MS,
  QUOTA_RESET_MIN_WINDOW_MS,
  QUOTA_RESET_WARN_MS,
  resetTimeLevel,
  type QuotaLevel,
} from './quotaLevel';
import { claudeModelFamily, matchScopedWindowForModel, scopedWindowBelongsToFamily, type ClaudeScopedUsageWindow } from './subscriptionUsage';

const percent = (value: number): number => Math.round(Math.max(0, Math.min(100, value)));
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** 几个窗口各自的剩余百分比里最紧的那个；一个可用的读数都没有时为 null。调用方先去掉已过重置时刻的窗口。 */
export function tightestRemainingPercent(remaining: readonly (number | null | undefined)[]): number | null {
  const values = remaining.filter(finite);
  return values.length > 0 ? percent(Math.min(...values)) : null;
}

/** 几个成员各自余额的平均；读不到的成员不算，全都读不到时为 null。 */
export function averageRemainingPercent(members: readonly (number | null | undefined)[]): number | null {
  const values = members.filter(finite);
  return values.length > 0 ? percent(values.reduce((sum, value) => sum + value, 0) / values.length) : null;
}

/** Claude 的一个额度窗口：已用百分比，重置时刻(秒)。 */
interface ClaudeWindowLike { utilization?: number | null; resetsAt?: number | null }
/** Claude 按模型分的周窗口：带模型显示名 / modelId 时，指定了模型就可以只看管这个模型的那一份。 */
interface ClaudeScopedWindowLike extends ClaudeWindowLike {
  modelDisplayName?: string | null;
  modelId?: string | null;
}
/**
 * 一个订阅账号读回来的用量(账号池 `maker:subscription-accounts` 的 `accounts[].usage`)。只写这里要看的字段，
 * Desktop 的 SubscriptionAccountUsage 与 Mobile 从被控电脑读到的那一份都对得上。
 */
export interface BalanceAccountUsage {
  claude?: {
    fiveHour?: ClaudeWindowLike | null;
    sevenDay?: ClaudeWindowLike | null;
    scoped?: readonly (ClaudeScopedWindowLike | null | undefined)[] | null;
  } | null;
  codex?: {
    /** ChatGPT 按额度分的几组，每组两个窗口：已用百分比，重置时刻(秒)，窗口多长(分钟)。 */
    buckets: Record<string, BucketSnapshotLike>;
  } | null;
  /** 插件引擎的账号：插件自己报的窗口(重置时刻是毫秒)。 */
  plugin?: { windows?: readonly PluginQuotaWindow[] | null } | null;
}

/** 按当前模型匹配 Claude 的分模型周窗口(与用量 chip 同一口径 matchScopedWindowForModel)；匹配不到返回 null。 */
function matchClaudeScopedForModel(
  scoped: readonly (ClaudeScopedWindowLike | null | undefined)[] | null | undefined,
  model: PluginQuotaModelRef,
): ClaudeScopedWindowLike | null {
  if (!Array.isArray(scoped) || scoped.length === 0) return null;
  const normalized: ClaudeScopedUsageWindow[] = [];
  for (const window of scoped) {
    if (!window || !finite(window.utilization)) continue;
    const displayName = typeof window.modelDisplayName === 'string' ? window.modelDisplayName.trim() : '';
    const modelId = typeof window.modelId === 'string' ? window.modelId.trim() : null;
    if (!displayName && !modelId) continue;
    normalized.push({
      utilization: window.utilization,
      resetsAt: window.resetsAt ?? null,
      modelDisplayName: displayName,
      modelId,
    });
  }
  if (normalized.length === 0) return null;
  return matchScopedWindowForModel(normalized, model.id)
    ?? (model.displayName ? matchScopedWindowForModel(normalized, model.displayName) : null);
}

/** 总览纳入全部分模型周限；指定模型时，余额与提醒共用同一个窗口范围。 */
function claudeScopedWindows(
  claude: BalanceAccountUsage['claude'], model?: PluginQuotaModelRef | null,
): readonly (ClaudeScopedWindowLike | null | undefined)[] {
  if (!model) return Array.isArray(claude?.scoped) ? claude.scoped : [];
  const matched = matchClaudeScopedForModel(claude?.scoped, model);
  return matched ? [matched] : [];
}

/** Codex 按模型选桶时去掉 chatgpt/ 前缀(与 ModelSourceDetails、provider-group/usage 同一口径)。 */
const codexModelIdOf = (model: PluginQuotaModelRef | null | undefined): string | undefined =>
  model?.id ? model.id.replace(/^chatgpt\//, '') : undefined;

const BRAND_GROUP_TOKENS = new Set([
  'claude', 'gpt', 'codex', 'gemini', 'deepseek', 'qwen', 'glm', 'kimi', 'minimax', 'llama', 'mimo', 'step', 'grok',
]);
const BRAND_GROUP_FILLER_TOKENS = new Set([
  'model', 'models', 'week', 'weekly', '7d', '5h', 'session', 'quota', 'limit', 'and', 'or',
]);

function brandGroupTokensOf(label: string): string[] | null {
  const tokens = (parsePluginQuotaWindowLabel(label).groupName ?? label)
    .toLowerCase()
    .split(/[\s&/,·•|:+()-]+/)
    .filter((token) => token.length > 0 && !BRAND_GROUP_FILLER_TOKENS.has(token));
  if (tokens.length === 0) return null;
  return tokens.every((token) => BRAND_GROUP_TOKENS.has(token)) ? tokens : null;
}

const normalizeMatchText = (value: string): string => value.toLowerCase().replace(/[-_\s]+/g, ' ').trim();

/** 判断分享额度窗口的标签是否显式限定了某个模型/品牌分组(如 "Gemini Models · 5h" / "Claude and GPT models · weekly")。 */
export function labelHasModelScope(label: string | null | undefined): boolean {
  const trimmed = label?.trim();
  if (!trimmed) return false;
  return claudeModelFamily(trimmed) !== null || brandGroupTokensOf(trimmed) !== null;
}

/**
 * 判断一条只对某个模型/模型组生效的分享额度窗口(如 'Fable' / 'Opus' / 'Claude' / 'Claude and GPT models · weekly' / 'Gemini Models · 5h')是否管指定模型。
 * 与主进程选路(resolver.ts scopedWindowApplies)及用量 chip(scopedWindowBelongsToFamily)同一口径。
 */
export function scopedLabelAppliesToModel(
  label: string | null | undefined,
  model: PluginQuotaModelRef,
): boolean {
  const trimmed = label?.trim();
  if (!trimmed) return false;
  const modelFamily = claudeModelFamily(model.id) ?? claudeModelFamily(model.displayName);
  const labelFamily = claudeModelFamily(trimmed);
  if (labelFamily) {
    return modelFamily === labelFamily;
  }
  const brandTokens = brandGroupTokensOf(trimmed);
  if (brandTokens) {
    const haystack = `${model.id ?? ''} ${model.displayName ?? ''}`.toLowerCase();
    return brandTokens.some((token) => (token === 'claude' && modelFamily !== null) || haystack.includes(token));
  }
  if (modelFamily) {
    return scopedWindowBelongsToFamily(
      { utilization: 0, modelId: null, modelDisplayName: trimmed },
      modelFamily,
    );
  }
  const needle = normalizeMatchText(trimmed);
  return Boolean(
    (model.displayName && normalizeMatchText(model.displayName).includes(needle))
    || (model.id && normalizeMatchText(model.id).includes(needle)),
  );
}

const SHORT_WINDOW_MAX_MINUTES = 6 * 60;

/**
 * 同一组窗口（周期长窗 + 5h 短窗）对外显示的余量：
 * 平时健康时直接取最紧的长窗（周限/月限）；仅当短窗真正耗尽（<=0%）被限流卡住且长窗仍有余量时才切到 0%；
 * 没有长窗时取最紧短窗。
 */
function cycleOrBlockedShortRemaining(
  longValues: readonly (number | null | undefined)[],
  shortValues: readonly (number | null | undefined)[],
): number | null {
  const liveLong = longValues.filter(finite);
  const liveShort = shortValues.filter(finite);
  if (liveLong.length === 0) return liveShort.length > 0 ? percent(Math.min(...liveShort)) : null;
  const cycle = percent(Math.min(...liveLong));
  if (liveShort.length > 0 && Math.min(...liveShort) <= 0 && cycle > 0) return 0;
  return cycle;
}

/**
 * 通用窗口列表（分享账号等）对外显示的余量：与 `accountRemainingPercent` 同一口径——
 * 平时健康时取最紧长窗，仅当短窗（`kind === 'session'` 或 `<= 6h`）耗尽（<=0%）且长窗仍有余量时返回 0%。
 */
export function windowsRemainingPercent(
  windows: readonly {
    remainingPercent: number;
    windowMinutes?: number | null;
    kind?: string | null;
    label?: string | null;
    groupKey?: string | null;
  }[],
): number | null {
  const live = windows.filter((window) => finite(window.remainingPercent));
  const singlePool = isSinglePluginQuotaPool(live);
  const groups = new Map<string, { longs: number[]; shorts: number[] }>();
  for (const window of live) {
    const key = window.groupKey ?? (singlePool ? '' : quotaWindowGroupKey(window));
    const group = groups.get(key) ?? { longs: [], shorts: [] };
    if (isShortQuotaWindow({ kind: window.kind, windowMinutes: window.windowMinutes ?? 0 })) {
      group.shorts.push(window.remainingPercent);
    } else {
      group.longs.push(window.remainingPercent);
    }
    groups.set(key, group);
  }
  return tightestRemainingPercent([...groups.values()].map(({ longs, shorts }) => cycleOrBlockedShortRemaining(longs, shorts)));
}

/**
 * 一个账号此刻对外显示的额度(%)：平时健康时直接显示周限/长窗，仅当 5h 等短窗归零（0%）真正被限流卡住时切到 0%。读不到为 null。
 * 插件引擎的账号按插件报的剩余比例，只管某几个模型的窗口也算：有的引擎(Antigravity)每个窗口都按模型分，
 * 跳过它们这个账号就没有数可写。
 * `model`：问的是这个账号在某个具体模型上还剩多少(任务右下角、任务菜单、按模型排的来源)时，只看管这个模型的窗口：
 *   - 插件引擎：按模型挑那一组窗口(selectPluginWindowsForModel)——Gemini 不被 Claude 那一组拖低；
 *   - Claude：看 5 小时、总周限，加上**只属于这个模型**的分模型周限(matchScopedWindowForModel)——跑 Opus 不被
 *     Fable 用完拖到 0%，跑 Fable 也不被其它模型拖低；没给 model(供应商总览)时照旧看全部窗口；
 *   - ChatGPT：按这个模型匹配它的配额桶(matchCodexBucketForModel)，没给 model 时看通用那一组。
 */
export function accountRemainingPercent(
  usage: BalanceAccountUsage | null | undefined, nowMs: number, model?: PluginQuotaModelRef | null,
): number | null {
  const reported = usage?.plugin?.windows;
  const plugin = (model && reported?.length
    ? selectPluginWindowsForModel(reported, model, nowMs, { strictModelMatch: false, includeExpired: false }).windows
    : reported
  )?.filter((window) => window.resetsAt === undefined || window.resetsAt > nowMs);
  if (plugin?.length) {
    const rawKeyOf = (window: PluginQuotaWindow): string => {
      const modelsKey = window.models?.length ? [...new Set(window.models.map((id) => id.trim().toLowerCase()).filter(Boolean))].sort().join(',') : '';
      return modelsKey || (parsePluginQuotaWindowLabel(window.label).groupName?.toLowerCase() ?? '');
    };
    const nonEmptyKeys = new Set(plugin.map(rawKeyOf).filter(Boolean));
    const singlePool = Boolean(model) || nonEmptyKeys.size <= 1;
    const groups = new Map<string, PluginQuotaWindow[]>();
    for (const window of plugin) {
      const key = singlePool ? '' : rawKeyOf(window);
      const list = groups.get(key) ?? [];
      list.push(window);
      groups.set(key, list);
    }
    const perGroup = [...groups.values()].map((items) => {
      const longs: number[] = [];
      const shorts: number[] = [];
      for (const item of items) {
        const mins = effectivePluginWindowMinutes(item);
        if (mins !== null && mins > 0 && mins <= SHORT_WINDOW_MAX_MINUTES) shorts.push(item.remainingPercent);
        else longs.push(item.remainingPercent);
      }
      return cycleOrBlockedShortRemaining(longs, shorts);
    });
    return tightestRemainingPercent(perGroup);
  }
  const live = (used: number | null | undefined, resetsAt: number | null | undefined): number | null =>
    (finite(used) && !(resetsAt != null && resetsAt * 1000 <= nowMs) ? 100 - used : null);
  if (usage?.claude) {
    const claude = usage.claude;
    const longs = [claude.sevenDay, ...claudeScopedWindows(claude, model)]
      .map((window) => (window ? live(window.utilization, window.resetsAt) : null));
    const shorts = [claude.fiveHour ? live(claude.fiveHour.utilization, claude.fiveHour.resetsAt) : null];
    return cycleOrBlockedShortRemaining(longs, shorts);
  }
  if (!usage?.codex) return null;
  // 指定了模型时按模型选桶；没指定时用通用那一组代表这个账号(与设置里的余额卡同一个挑法)。
  const bucket = matchCodexBucketForModel(usage.codex.buckets, codexModelIdOf(model), nowMs);
  const longs: (number | null)[] = [];
  const shorts: (number | null)[] = [];
  for (const window of [bucket?.primary, bucket?.secondary]) {
    if (!window) continue;
    const value = live(window.usedPercent, window.resetsAt);
    if (value === null) continue;
    const mins = window.windowMinutes;
    if (typeof mins === 'number' && Number.isFinite(mins) && mins > 0 && mins <= SHORT_WINDOW_MAX_MINUTES) shorts.push(value);
    else longs.push(value);
  }
  return cycleOrBlockedShortRemaining(longs, shorts);
}

/** 一个账号「快重置了、照现在的速度还用不完」的那份额度：还剩多少、什么时候重置、多急。 */
export interface AccountResetSoon {
  /** 一天内重置是 warn，六小时内是 crit(resetTimeLevel)。 */
  level: Exclude<QuotaLevel, 'normal'>;
  /** 这份额度还剩多少(%)。 */
  remaining: number;
  /** 重置时刻(秒)。 */
  resetsAt: number;
}

/**
 * 这个账号有没有可以「尽情用」的额度：只看超过一天的窗口(周限)，5 小时窗口总在一天内重置，不算。24 小时内重置、
 * 按当前速度到重置时估计还剩 QUOTA_EXPIRING_MIN_UNUSED_PERCENT 个百分点以上才算(与 willLeaveQuotaUnused 同一条，这里解成「从哪一刻起算」
 * 好预约刷新)；几个窗口都是时取最急的。没有时为 null。
 * 给了 `model` 时只看管这个模型的窗口(含 Claude 对应模型的分模型周限、Codex 对应模型的桶、插件引擎对应模型的窗口)。
 */
export function accountResetSoon(
  usage: BalanceAccountUsage | null | undefined, nowMs: number, model?: PluginQuotaModelRef | null,
  onRefreshAt?: (atMs: number) => void,
): AccountResetSoon | null {
  const codex = usage?.codex ? matchCodexBucketForModel(usage.codex.buckets, codexModelIdOf(model), nowMs) : null;
  const claude = usage?.claude;
  const pluginWindows = usage?.plugin?.windows?.length
    ? (model
        ? selectPluginWindowsForModel(usage.plugin.windows, model, nowMs, { strictModelMatch: false, includeExpired: false }).windows
        : usage.plugin.windows)
    : [];
  const windows: { usedPercent: number | null | undefined; resetsAtMs: number | null | undefined; minutes: number | null | undefined }[] = [
    ...[claude?.sevenDay, ...claudeScopedWindows(claude, model)].flatMap((window) => (window
      ? [{ usedPercent: window.utilization, resetsAtMs: (window.resetsAt ?? 0) * 1000, minutes: 10_080 }] : [])),
    ...[codex?.primary, codex?.secondary].flatMap((window) => (window
      ? [{ usedPercent: window.usedPercent, resetsAtMs: (window.resetsAt ?? 0) * 1000, minutes: window.windowMinutes }] : [])),
    ...pluginWindows.map((window) => ({
      usedPercent: 100 - window.remainingPercent, resetsAtMs: window.resetsAt, minutes: effectivePluginWindowMinutes(window),
    })),
  ];
  let found: AccountResetSoon | null = null;
  for (const window of windows) {
    if (!finite(window.usedPercent)) continue;
    if (!finite(window.resetsAtMs) || !window.minutes) continue;
    const leftMs = window.resetsAtMs - nowMs;
    const windowMs = window.minutes * 60_000;
    if (leftMs <= 0 || windowMs <= QUOTA_RESET_MIN_WINDOW_MS) continue;
    // 剩余至少 10% 等价于：已用百分比 / 已经过的窗口比例 ≤ 90%。
    const paceAt = window.resetsAtMs - windowMs * (1 - Math.max(0, window.usedPercent) / (100 - QUOTA_EXPIRING_MIN_UNUSED_PERCENT));
    const warnAt = Math.ceil(Math.max(window.resetsAtMs - QUOTA_RESET_WARN_MS, paceAt));
    if (warnAt >= window.resetsAtMs) continue;
    if (nowMs < warnAt) {
      onRefreshAt?.(warnAt);
      continue;
    }
    const critAt = window.resetsAtMs - QUOTA_RESET_CRIT_MS;
    if (nowMs < critAt) onRefreshAt?.(critAt);
    const level = resetTimeLevel(leftMs, true);
    const resetsAt = window.resetsAtMs / 1000;
    if (level === 'normal' || (found && found.resetsAt <= resetsAt)) continue;
    found = { level, remaining: percent(100 - window.usedPercent), resetsAt };
  }
  return found;
}

/** 一份快过期、还没用完的额度：是谁的(成员或账号的名字)，连同 AccountResetSoon。`key` 让同一个账号经几条路连过来只算一次。 */
export interface ExpiringQuota extends AccountResetSoon {
  key: string;
  poolKey?: string;
  name: string;
}

/** 同一个账号有多个合格窗口时，只保留最早重置的一份。 */
export function earliestExpiringPerAccount<T extends { key: string; resetsAt: number }>(items: readonly T[]): T[] {
  const byAccount = new Map<string, T>();
  for (const item of items) {
    const current = byAccount.get(item.key);
    if (!current || item.resetsAt < current.resetsAt) byAccount.set(item.key, item);
  }
  return [...byAccount.values()];
}

/** 快过期的那一块最多逐个列几份；再多的折成一句「另有 N 份」。 */
export const EXPIRING_ROWS = 3;

/** 最急的排前面。 */
export function sortExpiring<T extends { resetsAt: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.resetsAt - b.resetsAt);
}

/** 这几份快过期的配额平均还剩多少(%)：外面那一个饼图画的就是它。一份都没有时为 null。 */
export function expiringLeft(items: readonly { remaining: number }[]): number | null {
  if (items.length === 0) return null;
  return Math.round(items.reduce((sum, item) => sum + item.remaining, 0) / items.length);
}
