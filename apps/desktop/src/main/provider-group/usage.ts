/** Subscription snapshots used for group eligibility and balancing, never credentials or token estimates. */
import {
  claudeModelFamily,
  matchScopedWindowForModel,
  type ClaudeScopedUsageWindow,
  type ClaudeSubscriptionUsageSnapshot,
  type ClaudeUsageWindow,
} from '@cindy/maker-shared/subscription-usage';

import {
  codexLimitBucketKey,
  GENERIC_BUCKET_KEYS,
  matchCodexBucketEntryForModel,
  resolveCodexBucketTable,
} from '@cindy/maker-shared/codex-usage-buckets';
import { accountUsageLimitFromWindows, claudeAccountUsageLimit } from '../../shared/accountUsageLimit.js';
import type { ProviderGroupMember, ProviderGroupMemberQuota } from '../../shared/providerGroup.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { parseProviderShareInsights } from '../../shared/providerShareInsights.js';

export const PROVIDER_GROUP_USAGE_MAX_AGE_MS = 10 * 60_000;
export const PROVIDER_GROUP_USAGE_READ_TIMEOUT_MS = 1_500;
const REMOTE_USAGE_CACHE_MS = 15_000;
const MAX_CACHED_ACCOUNTS = 512;
const WEEK_MS = 7 * 86_400_000;
export const FIVE_HOURS_MS = 5 * 3_600_000;

/**
 * 5 小时配额用到这么多以上算快满：离重置还早时先不分新任务，免得刚开始就撞上限、被迫换电脑丢上下文
 * (2026-10-21 用户裁决)。5 小时配额是限速，没用完不会少用周配额。
 */
export const PROVIDER_GROUP_FIVE_HOUR_TIGHT_PERCENT = 85;
/** 5 小时配额这么快就重置的，快满也照常分，把剩下的用掉(同日用户裁决)。 */
export const PROVIDER_GROUP_FIVE_HOUR_RESET_SOON_MS = 60 * 60_000;

/** 5 小时窗口快满、离重置还早或不知道何时重置。已过重置时刻的旧窗口不算(等新快照)。 */
function fiveHourTight(usedPercent: number | undefined, resetAtMs: number | null, now: number): boolean {
  if (usedPercent === undefined || usedPercent < PROVIDER_GROUP_FIVE_HOUR_TIGHT_PERCENT) return false;
  if (resetAtMs === null) return true;
  return resetAtMs > now && resetAtMs - now > PROVIDER_GROUP_FIVE_HOUR_RESET_SOON_MS;
}

/**
 * 5 小时窗口还剩多少配额(0–100)，供调度器按正在运行的任务平摊判快满(scheduler.ts 的 fiveHourTightFor)。
 * 与 fiveHourTight 同一条件：快重置(一小时内)、已过重置时刻或读不到为 null——快重置的照常分，把剩下的用掉。
 */
function fiveHourLeft(usedPercent: number | undefined, resetAtMs: number | null, now: number): number | null {
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) return null;
  if (resetAtMs !== null && (resetAtMs <= now || resetAtMs - now <= PROVIDER_GROUP_FIVE_HOUR_RESET_SOON_MS)) return null;
  return Math.max(0, Math.min(100, 100 - usedPercent));
}

/** 几个 5 小时窗口里剩得最少的那个；都没有为 null。 */
function tightestLeft(values: readonly (number | null)[]): number | null {
  const known = values.filter((value): value is number => value !== null);
  return known.length > 0 ? Math.min(...known) : null;
}

/** 窗口还剩多少时间(按窗口长度的百分比)；没开始计时为 100，已过重置时刻、用过却没有重置时刻为 null。 */
function timeLeftPercent(window: ProviderGroupMemberQuota, now: number): number | null {
  if (window.resetAtMs === null) return window.usedPercent > 0 ? null : 100;
  const left = window.resetAtMs - now;
  return left > 0 ? Math.min(100, (left / window.windowMs) * 100) : null;
}

/**
 * 配额有多急着用：剩下的配额 ÷ 剩下的时间(都按窗口的百分比)。1 = 正好按时间用完；快重置还剩很多的最急，
 * 刚重置的不急；重置时间相同时剩得多的更急，所以各账号的用量会被拉平(2026-10-21 用户裁决：快作废的最优先，
 * 其次平均)。没开始计时的窗口没有要作废的，按 1 算；读不到返回 null。
 */
function quotaUrgency(window: ProviderGroupMemberQuota, now: number): number | null {
  const left = timeLeftPercent(window, now);
  return left === null ? null : Math.max(0, 100 - window.usedPercent) / left;
}

/**
 * 加上账号攒着的 Codex 重置卡(2026-12-06 用户裁决：别的账号先重置几分钟，不能让攒着好几张卡的账号排在后面)。
 * 一张卡要先把额度用满才能兑出整张的价值，所以每张会过期的卡算作它过期前还要用掉的 100% 额度。按截止时刻依次
 * 累加：窗口重置前要用掉剩下的额度；第 i 张卡过期前要用掉剩下的额度再加 i 张卡。各档都按「要用掉的 ÷ 剩下的
 * 时间」(时间按窗口长度折算，远期的卡可超过 100%，不急)，取最急的一档。没有卡时与 quotaUrgency 相同。
 * `creditExpiries` 为毫秒、升序。
 */
function quotaUrgencyWithResetCredits(
  window: ProviderGroupMemberQuota,
  now: number,
  creditExpiries: readonly number[],
): number | null {
  const urgency = quotaUrgency(window, now);
  if (urgency === null || !(window.windowMs > 0)) return urgency;
  let due = Math.max(0, 100 - window.usedPercent);
  let most = urgency;
  for (const expiresAt of creditExpiries) {
    if (!(expiresAt > now)) continue;
    due += 100;
    most = Math.max(most, due / (((expiresAt - now) / window.windowMs) * 100));
  }
  return most;
}

/**
 * 任务进行中换号的门槛(2026-10-21 用户确认「明显不划算才提议」)：换过去，在它重置前比留在原处多用掉这么多个百分点的
 * 配额才提议。换号要把对话交接过去(只带最近几轮与摘要)，差得不多不打扰用户。
 */
export const PROVIDER_GROUP_REBALANCE_MIN_GAIN = 15;

/**
 * 任务进行中换号换去哪台(provider-groups.md §6.2「任务进行中换号」)：候选里挑最急的(与新任务同一把尺子，相同时按组里的
 * 顺序)，再看值不值得——它比当前急，且换过去在它重置前多用掉的配额 = (它的急迫度 − 当前的急迫度) × 它剩下的时间，
 * 至少 PROVIDER_GROUP_REBALANCE_MIN_GAIN 个百分点。重置时间相同时就是两边剩下的配额差 15 个百分点以上(用了 70%
 * 对 50%)；快作废的一台即使剩得不多也会被提议，刚重置的不会把任务从快作废的那台拉走。读不到返回 null。
 */
export function providerGroupRebalanceTarget(
  current: ProviderGroupMemberQuota,
  candidates: readonly { key: string; quota: ProviderGroupMemberQuota }[],
  now: number,
): string | null {
  const from = quotaUrgency(current, now);
  if (from === null) return null;
  let best: { key: string; urgency: number; quota: ProviderGroupMemberQuota } | null = null;
  for (const candidate of candidates) {
    const urgency = quotaUrgency(candidate.quota, now);
    if (urgency !== null && (!best || urgency > best.urgency)) best = { key: candidate.key, urgency, quota: candidate.quota };
  }
  if (!best || best.urgency <= from) return null;
  const left = timeLeftPercent(best.quota, now);
  return left !== null && (best.urgency - from) * left >= PROVIDER_GROUP_REBALANCE_MIN_GAIN ? best.key : null;
}

/**
 * 几个窗口取最不急的那个：一个窗口已经用得太快，就不再催这台。有一个读不到就整台读不到。
 */
function paceOf(
  windows: readonly ProviderGroupMemberQuota[],
  now: number,
  creditExpiries: readonly number[],
): { urgency: number; window: ProviderGroupMemberQuota } | null {
  let pace: { urgency: number; window: ProviderGroupMemberQuota } | null = null;
  for (const window of windows) {
    const urgency = quotaUrgencyWithResetCredits(window, now, creditExpiries);
    if (urgency === null) return null;
    if (!pace || urgency < pace.urgency) pace = { urgency, window };
  }
  return pace;
}

/** 排序用的急不急，加上算出它的那个窗口；读不到时两者都是 null。 */
function paceState(
  windows: readonly ProviderGroupMemberQuota[] | null,
  now: number,
  creditExpiries: readonly number[] = [],
) {
  const pace = windows ? paceOf(windows, now, creditExpiries) : null;
  return {
    urgency: pace?.urgency ?? null, quota: pace?.window ?? null,
    // 「余量最多的先用」：几个窗口取最紧的那个的剩余占比；读不到为 null。
    headroom: windows && windows.length > 0 ? Math.max(0, 100 - Math.max(...windows.map((w) => w.usedPercent))) : null,
  };
}

/**
 * 任意一组额度窗口的排序事实，供不经原始订阅快照的调用方(模型组)与供应商组用同一把尺子：用完的窗口算撞上限，
 * 5 小时及更短的窗口只判断快不快满，按更长的窗口(周额度)排；只有短窗口的套餐按它排。已过重置时刻的旧窗口不算。
 * 没有窗口时全部为未知，不当作没用过。
 */
export function quotaWindowsScheduleState(windows: readonly ProviderGroupMemberQuota[], now: number) {
  const live = windows.filter((w) => w.resetAtMs === null || w.resetAtMs > now);
  const full = live.filter((w) => w.usedPercent >= 100);
  const long = live.filter((w) => w.windowMs > FIVE_HOURS_MS);
  const paced = long.length > 0 ? long : live;
  return {
    limited: full.length > 0,
    resetAtMs: full.length > 0 && full.every((w) => w.resetAtMs !== null) ? Math.max(...full.map((w) => w.resetAtMs!)) : null,
    fiveHourTight: live.some((w) => w.windowMs <= FIVE_HOURS_MS && fiveHourTight(w.usedPercent, w.resetAtMs, now)),
    fiveHourLeft: tightestLeft(live.filter((w) => w.windowMs <= FIVE_HOURS_MS).map((w) => fiveHourLeft(w.usedPercent, w.resetAtMs, now))),
    ...paceState(paced.length > 0 ? paced : null, now),
  };
}

interface CodexUsageWindow {
  usedPercent?: number;
  windowMinutes: number | null;
  resetsAt: number | null;
}

interface CodexUsageBucket {
  planType?: string;
  limitId: string | null;
  limitName: string | null;
  updatedAt: number | null;
  primary: CodexUsageWindow | null;
  secondary: CodexUsageWindow | null;
}

/** Only quota fields survive parsing; account identity and reset-credit offers stay out of the directory. */
export interface ProviderGroupCodexUsageSnapshot {
  /** These accounts are selected by the native pool for every engine, including ChatGPT bridges. */
  nativeAccountPool?: boolean;
  appServerBuckets: Record<string, CodexUsageBucket> | null;
  webSnapshot: CodexUsageBucket | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function currentSnapshot(updatedAt: unknown, now: number): boolean {
  return typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt > 0
    && now - updatedAt <= PROVIDER_GROUP_USAGE_MAX_AGE_MS && updatedAt - now <= 60_000;
}

function codexWindow(raw: unknown): CodexUsageWindow | null {
  if (raw === undefined || raw === null) return null;
  const value = record(raw);
  // Native account/rateLimits/read uses windowDurationMins; task events already
  // normalize it to windowMinutes. Both sources must retain the same quota pace.
  const minutes = value?.windowMinutes ?? value?.windowDurationMins;
  return {
    usedPercent: typeof value?.usedPercent === 'number' && Number.isFinite(value.usedPercent) && value.usedPercent >= 0
      ? Math.min(100, value.usedPercent) : undefined,
    windowMinutes: typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0
      ? minutes : null,
    resetsAt: typeof value?.resetsAt === 'number' && Number.isFinite(value.resetsAt) && value.resetsAt > 0 ? value.resetsAt : null,
  };
}

function codexBucket(raw: unknown): CodexUsageBucket | null {
  const value = record(raw);
  if (!value) return null;
  return {
    limitId: typeof value.limitId === 'string' ? value.limitId : null,
    ...(typeof value.planType === 'string' ? { planType: value.planType } : {}),
    limitName: typeof value.limitName === 'string' ? value.limitName : null,
    updatedAt: typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : null,
    primary: codexWindow(value.primary), secondary: codexWindow(value.secondary),
  };
}

export function providerGroupCodexUsageSnapshot(raw: unknown): ProviderGroupCodexUsageSnapshot | null {
  const value = record(raw);
  if (!value) return null;
  const table = resolveCodexBucketTable({ appServerBuckets: value.appServerBuckets });
  const fallback = value.source !== 'openai-web' && (value.primary || value.secondary) ? codexBucket(value) : null;
  const appServerBuckets = table
    ? Object.fromEntries(Object.entries(table).map(([key, bucket]) => [key, codexBucket(bucket)!]))
    : fallback ? { [codexLimitBucketKey(fallback)]: fallback } : null;
  const webSnapshot = codexBucket(value.webSnapshot ?? (value.source === 'openai-web' ? value : null));
  return appServerBuckets || webSnapshot ? {
    appServerBuckets, webSnapshot,
    ...(value.nativeAccountPool === true ? { nativeAccountPool: true } : {}),
  } : null;
}

/** A completed account/rateLimits/read is fresh; cached account payloads retain each bucket's own timestamp. */
export function providerGroupCodexUsageFromReads(account: unknown, rateLimits: unknown, now: number) {
  const cached = providerGroupCodexUsageSnapshot(account);
  const result = record(rateLimits);
  const latest = record(result?.rateLimits);
  if (!latest) return cached;
  const table = resolveCodexBucketTable({ byLimitId: result?.rateLimitsByLimitId })
    ?? { [codexLimitBucketKey(latest)]: latest };
  return providerGroupCodexUsageSnapshot({
    appServerBuckets: Object.fromEntries(Object.entries(table).map(([key, bucket]) => [key, {
      ...bucket, planType: bucket.planType ?? latest.planType, updatedAt: now,
    }])),
    webSnapshot: cached?.webSnapshot,
  });
}

/** Select a model's own bucket before checking age: fresh unrelated buckets cannot refresh it. */
function codexUsageState(
  snapshot: ProviderGroupCodexUsageSnapshot,
  model: string | null | undefined,
  now: number,
  agentKind?: string,
  resetCreditExpiries: readonly number[] = [],
) {
  const web = !snapshot.nativeAccountPool
    && ((agentKind !== undefined && agentKind !== 'codex') || model?.startsWith('chatgpt/') === true);
  const entry = web ? null : matchCodexBucketEntryForModel(snapshot.appServerBuckets,
    snapshot.nativeAccountPool ? model?.replace(/^chatgpt\//, '') : model, now);
  const bucket = web ? snapshot.webSnapshot : entry?.[1] ?? null;
  if (!bucket || !currentSnapshot(bucket.updatedAt, now)) return providerGroupUsageState(null, model, now);
  // 重置卡只重置普通 Codex 额度：模型专属的桶和 web 槽不算卡。
  const credits = entry && GENERIC_BUCKET_KEYS.has(entry[0]) ? resetCreditExpiries : [];
  const windows = [bucket.primary, bucket.secondary].filter((w): w is CodexUsageWindow => w !== null);
  const limit = accountUsageLimitFromWindows(windows.flatMap((w) => w.usedPercent === undefined
    ? [] : [{ usedPercent: w.usedPercent, resetsAtSec: w.resetsAt }]), now);
  const current = (w: CodexUsageWindow) => w.usedPercent !== undefined && (!w.resetsAt || w.resetsAt * 1000 > now);
  // 按长于 5 小时的窗口(周额度)排；只有 5 小时窗口的套餐按它排。
  const timed = windows.filter((w) => w.windowMinutes !== null);
  const long = timed.filter((w) => w.windowMinutes! * 60_000 > FIVE_HOURS_MS);
  const paced = long.length > 0 ? long : timed;
  const tight = timed.some((w) => w.windowMinutes! * 60_000 <= FIVE_HOURS_MS
    && fiveHourTight(w.usedPercent, w.resetsAt ? w.resetsAt * 1000 : null, now));
  return {
    // The executing native pool admits ChatGPT requests and remembers real rejections.
    // Its plan-only projection must not block credits before that admission can run.
    ...(snapshot.nativeAccountPool ? { limited: false, resetAtMs: null } : limit),
    // 套餐用完但还能花 credits：不排除，排在还有套餐余量的电脑后面(scheduler.ts，与本机账号池 #12279 一致)。
    ...(snapshot.nativeAccountPool && limit?.limited === true ? { quotaSpent: true as const } : {}),
    fiveHourTight: tight,
    fiveHourLeft: tightestLeft(timed.filter((w) => w.windowMinutes! * 60_000 <= FIVE_HOURS_MS)
      .map((w) => fiveHourLeft(w.usedPercent, w.resetsAt ? w.resetsAt * 1000 : null, now))),
    ...paceState(paced.length > 0 && paced.every(current)
      ? paced.map((w) => ({
        usedPercent: w.usedPercent!, resetAtMs: w.resetsAt ? w.resetsAt * 1000 : null, windowMs: w.windowMinutes! * 60_000,
      }))
      : null, now, credits),
  };
}

/**
 * 分享来的电脑经分享者授权(「允许查看剩余额度」)读到的账号共用额度(provider-groups.md §5「分享边界」，2026-11-19 用户裁决)。
 * 只留排序要用的窗口；不带账号身份、余额或用量历史。
 */
interface ProviderGroupShareQuotaAccount {
  updatedAt: number;
  windows: ProviderGroupMemberQuota[];
  scoped?: ClaudeScopedUsageWindow[];
}

export interface ProviderGroupShareQuotaSnapshot extends ProviderGroupShareQuotaAccount {
  otherAccounts?: ProviderGroupShareQuotaAccount[];
  /** Provider family hint so Claude stops at 100% plan quota without burning Extra Usage credits while ChatGPT keeps credits fallback. */
  providerKind?: 'claude' | 'openai' | 'other';
}

const SHARE_WINDOW_FALLBACK_MS = { session: FIVE_HOURS_MS, week: WEEK_MS } as const;

/**
 * 分享者授权的额度回包：默认取状态正常、未耗尽且周剩余最多的账号。Claude 保留各账号窗口，
 * 发往具体模型时再从能接单的账号里选，避免混用窗口或把一个账号的模型周限当成整个池的限制。
 */
export function providerGroupShareQuotaFromInsights(
  raw: unknown,
  now: number,
  options?: { providerKind?: 'claude' | 'openai' | 'other' },
): ProviderGroupShareQuotaSnapshot | null {
  const view = parseProviderShareInsights(raw);
  if (!view?.capabilities.quota || view.status.quota !== 'ready' || !view.quota) return null;
  const candidates: { exhausted: boolean; remaining: number; account: ProviderGroupShareQuotaAccount }[] = [];
  for (const account of view.quota.accounts) {
    if (account.state !== 'ready' || account.balance || account.updatedAt === null) continue;
    const week = account.windows.find((window) => window.kind === 'week');
    if (options?.providerKind !== 'claude' && (!week || (week.resetsAt !== null && week.resetsAt <= now))) continue;
    const exhausted = account.windows.some((window) =>
      window.kind !== 'scoped'
      && window.remainingPercent <= 0
      && (window.resetsAt === null || window.resetsAt > now));
    const scoped: ClaudeScopedUsageWindow[] = account.windows.flatMap((window) => {
      if (window.kind !== 'scoped' || typeof window.label !== 'string' || !window.label.trim()) return [];
      return [{
        modelDisplayName: window.label,
        utilization: Math.min(100, Math.max(0, 100 - window.remainingPercent)),
        resetsAt: window.resetsAt !== null && window.resetsAt > 0 ? window.resetsAt / 1000 : null,
      }];
    });
    const snapshot = shareQuotaAccountSnapshot({
      updatedAt: account.updatedAt,
      windows: account.windows.flatMap((window) => window.kind === 'scoped' ? [] : [{
        usedPercent: 100 - window.remainingPercent,
        resetAtMs: window.resetsAt,
        windowMs: window.windowMinutes && window.windowMinutes > 0
          ? window.windowMinutes * 60_000 : SHARE_WINDOW_FALLBACK_MS[window.kind],
      }]),
      scoped,
    }, now);
    if (snapshot) candidates.push({ exhausted, remaining: week?.remainingPercent ?? -1, account: snapshot });
  }
  candidates.sort((left, right) => Number(left.exhausted) - Number(right.exhausted) || right.remaining - left.remaining);
  const [best, ...rest] = candidates;
  return best ? {
    ...best.account,
    ...(options?.providerKind !== 'openai' && rest.length > 0 ? { otherAccounts: rest.map(candidate => candidate.account) } : {}),
    ...(options?.providerKind ? { providerKind: options.providerKind } : {}),
  } : null;
}

/** 缓存里的分享额度按读取时刻复核：快照过期或时间异常时按读不到处理；已过重置时刻的窗口由排序规则自己去掉。 */
export function providerGroupShareQuotaSnapshot(raw: unknown, now: number): ProviderGroupShareQuotaSnapshot | null {
  const value = record(raw);
  if (!value) return null;
  const accounts = [value, ...(Array.isArray(value.otherAccounts) ? value.otherAccounts : [])]
    .flatMap(rawAccount => shareQuotaAccountSnapshot(rawAccount, now) ?? []);
  const [best, ...rest] = accounts;
  if (!best) return null;
  const providerKind = value.providerKind === 'claude' || value.providerKind === 'openai' || value.providerKind === 'other'
    ? value.providerKind : undefined;
  return { ...best, ...(rest.length > 0 ? { otherAccounts: rest } : {}), ...(providerKind ? { providerKind } : {}) };
}

function shareQuotaAccountSnapshot(raw: unknown, now: number): ProviderGroupShareQuotaAccount | null {
  const value = record(raw);
  if (!value || !currentSnapshot(value.updatedAt, now) || !Array.isArray(value.windows)) return null;
  const windows = value.windows.flatMap((item): ProviderGroupMemberQuota[] => {
    const window = record(item);
    const used = window?.usedPercent;
    const reset = window?.resetAtMs;
    const length = window?.windowMs;
    return typeof used === 'number' && Number.isFinite(used) && used >= 0
      && (reset === null || (typeof reset === 'number' && Number.isFinite(reset) && reset > 0))
      && typeof length === 'number' && Number.isFinite(length) && length > 0
      ? [{ usedPercent: Math.min(100, used), resetAtMs: reset as number | null, windowMs: length }] : [];
  });
  const scoped = (Array.isArray(value.scoped) ? value.scoped : []).flatMap((rawWindow): ClaudeScopedUsageWindow[] => {
    const item = record(rawWindow);
    const window = windowOf(rawWindow);
    if (!window || typeof item?.modelDisplayName !== 'string') return [];
    return [{ ...window, modelDisplayName: item.modelDisplayName, modelId: typeof item.modelId === 'string' ? item.modelId : null }];
  });
  return windows.length > 0 || scoped.length > 0
    ? {
        updatedAt: value.updatedAt as number,
        windows,
        ...(scoped.length > 0 ? { scoped } : {}),
      }
    : null;
}

export function providerGroupMemberUsageState(
  member: {
    claudeUsage?: ClaudeSubscriptionUsageSnapshot | null;
    codexUsage?: ProviderGroupCodexUsageSnapshot | null;
    /** 本机订阅账号池才有：账号攒着的 Codex 重置卡的过期时刻(毫秒，升序)，只参与「快作废的先用」的排序。 */
    codexResetCreditExpiries?: readonly number[] | null;
    shareQuota?: ProviderGroupShareQuotaSnapshot | null;
  },
  model: string | null | undefined,
  now: number,
  agentKind?: string,
) {
  if (member.shareQuota) {
    const snapshot = providerGroupShareQuotaSnapshot(member.shareQuota, now);
    const state = quotaWindowsScheduleState(snapshot?.windows ?? [], now);
    // Claude 账号开启 Extra Usage / Usage credits 后，套餐窗口到 100% 不会返回 429 而是静默扣付费余额，
    // 因此 Claude 分享成员一旦所有可读账号的适用窗口归零即视为耗尽；ChatGPT 分享保留 credits 兜底规则。
    const isClaudeShare = snapshot?.providerKind === 'claude'
      || (snapshot?.providerKind !== 'openai' && (agentKind === 'claude-code' || claudeModelFamily(model) !== null));
    if (!isClaudeShare || !snapshot) return { ...state, limited: false, resetAtMs: null };
    let nextReset: number | null = null;
    for (const account of [snapshot, ...(snapshot.otherAccounts ?? [])]) {
      const scoped = matchScopedWindowForModel(account.scoped, model);
      const limit = accountUsageLimitFromWindows([
        ...account.windows.map(window => ({ usedPercent: window.usedPercent,
          resetsAtSec: window.resetAtMs === null ? null : window.resetAtMs / 1000 })),
        ...(scoped ? [{ usedPercent: scoped.utilization, resetsAtSec: scoped.resetsAt }] : []),
      ], now);
      if (!limit.limited) return { ...quotaWindowsScheduleState(account.windows, now), ...limit };
      if (limit.resetAtMs !== null) nextReset = Math.min(nextReset ?? limit.resetAtMs, limit.resetAtMs);
    }
    return { ...state, limited: true, resetAtMs: nextReset };
  }
  return member.codexUsage
    ? codexUsageState(member.codexUsage, model, now, agentKind, member.codexResetCreditExpiries ?? [])
    : providerGroupUsageState(member.claudeUsage, model, now);
}

function windowOf(raw: unknown): ClaudeUsageWindow | null {
  const value = record(raw);
  if (!value || typeof value.utilization !== 'number' || !Number.isFinite(value.utilization) || value.utilization < 0) return null;
  return {
    utilization: Math.min(100, value.utilization),
    resetsAt: typeof value.resetsAt === 'number' && Number.isFinite(value.resetsAt) && value.resetsAt > 0 ? value.resetsAt : null,
  };
}

/** Old/malformed snapshots are unknown, not a claim of zero usage or a permanent cooldown. */
export function providerGroupUsageSnapshot(raw: unknown, now: number): ClaudeSubscriptionUsageSnapshot | null {
  const value = record(raw);
  if (!value || !currentSnapshot(value.updatedAt, now)) return null;
  return {
    updatedAt: value.updatedAt as number,
    fiveHour: windowOf(value.fiveHour),
    sevenDay: windowOf(value.sevenDay),
    scoped: (Array.isArray(value.scoped) ? value.scoped : []).flatMap((rawWindow) => {
      const item = record(rawWindow);
      const window = windowOf(rawWindow);
      if (!window || typeof item?.modelDisplayName !== 'string') return [];
      return [{ ...window, modelDisplayName: item.modelDisplayName, modelId: typeof item.modelId === 'string' ? item.modelId : null }];
    }),
    rateLimitStatus: typeof value.rateLimitStatus === 'string' ? value.rateLimitStatus : null,
    representativeClaim: typeof value.representativeClaim === 'string' ? value.representativeClaim : null,
    ...(typeof value.usingOverage === 'boolean' ? { usingOverage: value.usingOverage } : {}),
  };
}

/**
 * Check exhaustion first. Ranking uses the weekly window plus the selected model's weekly window; the 5-hour
 * window excludes an exhausted account and marks a nearly full one that is not about to reset. Missing or stale
 * data stays unknown rather than looking unused.
 */
export function providerGroupUsageState(raw: unknown, model: string | null | undefined, now: number) {
  const snapshot = providerGroupUsageSnapshot(raw, now);
  const limit = claudeAccountUsageLimit(snapshot, model, now);
  const current = (w: ClaudeUsageWindow | null | undefined) =>
    w && (!w.resetsAt || w.resetsAt * 1000 > now) ? w : null;
  const sevenDay = current(snapshot?.sevenDay);
  const scoped = matchScopedWindowForModel(snapshot?.scoped, model);
  const scopedWeek = current(scoped);
  const fiveHour = snapshot?.fiveHour;
  return {
    limited: limit?.limited ?? false,
    resetAtMs: limit?.resetAtMs ?? null,
    fiveHourTight: fiveHour ? fiveHourTight(fiveHour.utilization, fiveHour.resetsAt ? fiveHour.resetsAt * 1000 : null, now) : false,
    fiveHourLeft: fiveHour ? fiveHourLeft(fiveHour.utilization, fiveHour.resetsAt ? fiveHour.resetsAt * 1000 : null, now) : null,
    ...paceState(sevenDay && (!scoped || scopedWeek)
      ? [sevenDay, ...(scopedWeek ? [scopedWeek] : [])].map((w) => ({
        usedPercent: w.utilization, resetAtMs: w.resetsAt ? w.resetsAt * 1000 : null, windowMs: WEEK_MS,
      }))
      : null, now),
  };
}

export interface ProviderGroupUsageReaderDeps<T> {
  readLocal(providerId: string): Promise<unknown>;
  readRemote(deviceId: string, providerId: string): Promise<unknown>;
  isCurrent(): boolean;
  now(): number;
  parseSnapshot(raw: unknown, now: number): T | null;
  cacheLocal?: boolean;
  /**
   * Received shares are read through readRemote with their share agent id. Only the share-quota reader
   * enables this: subscription channels must never be sent to a sharer's computer.
   */
  readShares?: boolean;
  /** Capture the existing target permission/link generation without allocating a new registry. */
  captureCurrent?(member: ProviderGroupMember): () => boolean;
}

export interface ProviderGroupUsageInvalidation {
  /** Empty string denotes this computer; absent denotes all computers. */
  agentDeviceId?: string;
  providerIds?: readonly string[];
  /** Usage/load notifications do not revoke the identity behind an in-flight read. */
  preservePending?: boolean;
}

export function providerGroupUsageMatches(key: string, scope?: ProviderGroupUsageInvalidation): boolean {
  const [deviceId, providerId] = JSON.parse(key) as [string | null, string];
  return (scope?.agentDeviceId === undefined || (deviceId ?? '') === scope.agentDeviceId)
    && (scope?.providerIds === undefined || scope.providerIds.includes(providerId));
}

/** Per-owner, bounded remote reads. A slow/old peer cannot stall routing or multiply in-flight requests. */
export function createProviderGroupUsageReader<T>(deps: ProviderGroupUsageReaderDeps<T>) {
  const cached = new Map<string, { at: number; snapshot: T | null; refresh: boolean; current: () => boolean }>();
  const pending = new Map<string, { result: Promise<T | null>; refresh: boolean; current: () => boolean }>();

  const readable = (member: ProviderGroupMember) => {
    const share = member.kind === 'share' || (!!member.agentDeviceId && isProviderShareAgentDeviceId(member.agentDeviceId));
    return deps.readShares ? member.kind === 'share' && isProviderShareAgentDeviceId(member.agentDeviceId) : !share;
  };

  async function bounded(promise: Promise<T | null>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([promise, new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PROVIDER_GROUP_USAGE_READ_TIMEOUT_MS);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    /** Completed sources remain usable when a caller's overall deadline precedes a sibling read's timeout. */
    peek(member: ProviderGroupMember): T | null {
      if (!deps.isCurrent() || !readable(member)
        || (member.kind === 'local' && !deps.cacheLocal)) return null;
      const previous = cached.get(JSON.stringify([member.agentDeviceId, member.providerId]));
      return previous?.current() && deps.now() - previous.at < REMOTE_USAGE_CACHE_MS
        ? deps.parseSnapshot(previous.snapshot, deps.now()) : null;
    },
    async read(member: ProviderGroupMember): Promise<T | null> {
      if (!deps.isCurrent() || !readable(member)) return null;
      const key = JSON.stringify([member.agentDeviceId, member.providerId]);
      const previous = cached.get(key);
      if ((member.kind !== 'local' || deps.cacheLocal) && previous?.current() && !previous.refresh
        && deps.now() - previous.at < REMOTE_USAGE_CACHE_MS) {
        return deps.parseSnapshot(previous.snapshot, deps.now());
      }
      let request = pending.get(key);
      if (request && !request.current()) { pending.delete(key); request = undefined; }
      if (!request) {
        if (pending.size >= MAX_CACHED_ACCOUNTS) return null;
        const current = deps.captureCurrent?.(member) ?? deps.isCurrent;
        const entry = { result: null! as Promise<T | null>, refresh: false, current };
        request = entry;
        entry.result = Promise.resolve().then(async () => {
          if (!deps.isCurrent() || !current()) return null;
          const raw = member.kind === 'local'
            ? await deps.readLocal(member.providerId)
            : await deps.readRemote(member.agentDeviceId!, member.providerId);
          return deps.isCurrent() && current() ? deps.parseSnapshot(raw, deps.now()) : null;
        }).catch(() => null).then((snapshot) => {
          if (pending.get(key) !== request) return null;
          pending.delete(key);
          if (deps.isCurrent() && current() && (member.kind !== 'local' || deps.cacheLocal)) {
            if (cached.size >= MAX_CACHED_ACCOUNTS) cached.delete(cached.keys().next().value!);
            cached.set(key, { at: deps.now(), snapshot, refresh: entry.refresh, current });
          }
          return snapshot;
        });
        pending.set(key, request);
      }
      const snapshot = await bounded(request.result);
      // A usage notification asks for a refresh, not an identity revocation. A
      // late valid reply must stay useful if the next refresh also exceeds the
      // wait budget; otherwise a busy slow peer can remain unknown forever.
      if (snapshot === null && previous?.current() && cached.get(key) === previous
        && deps.now() - previous.at < REMOTE_USAGE_CACHE_MS) {
        return deps.parseSnapshot(previous.snapshot, deps.now());
      }
      return deps.isCurrent() && request.current() ? deps.parseSnapshot(snapshot, deps.now()) : null;
    },
    invalidate(scope?: ProviderGroupUsageInvalidation) {
      for (const [key, entry] of cached) {
        if (!providerGroupUsageMatches(key, scope)) continue;
        if (scope?.preservePending) entry.refresh = true;
        else cached.delete(key);
      }
      if (!scope?.preservePending) {
        for (const key of pending.keys()) if (providerGroupUsageMatches(key, scope)) pending.delete(key);
      } else {
        for (const [key, entry] of pending) if (providerGroupUsageMatches(key, scope)) entry.refresh = true;
      }
    },
  };
}
