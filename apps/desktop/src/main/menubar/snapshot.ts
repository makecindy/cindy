import { usageEngineKey } from '../../shared/usagePluginEngine.js';
/**
 * Builds the menu bar view model from normalized usage inputs.
 *
 * Pure: no Electron, no I/O, no clock. `collect.ts` gathers the inputs and `service.ts`
 * sends the result to the native helper. Every product sentence is decided here so the
 * Swift side never reasons about accounts, only renders.
 *
 * Suggestions describe the data ("has the most left", "resets Wednesday"). Starting a
 * task selects a provider; its account pool still owns dispatch, so an account's detail
 * must not promise that the new task will use that particular account.
 */

import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import {
  selectPluginWindowsForModel,
  type PluginQuotaModelRef,
  type PluginQuotaWindow,
} from '@cindy/maker-shared/plugin-engine-quota';
import { ANTIGRAVITY_LOGO } from './logos.js';
import {
  QUOTA_CRIT_REMAINING_PERCENT,
  QUOTA_WARN_REMAINING_PERCENT,
  quotaLevelFromRemaining,
  resetTimeLevel,
  willLeaveQuotaUnused,
  type QuotaLevel,
} from '@cindy/maker-shared/quota-level';
import {
  capacityAmountInCurrency,
  capacityGroupPoolKey,
  formatCapacityMoney,
  formatCapacityTokens,
  type SubscriptionCapacityEstimate,
} from '@cindy/maker-shared/subscription-capacity';
import {
  type MenubarColor,
  type MenubarDetail,
  type MenubarDetailAction,
  type MenubarDetailGroup,
  type MenubarFact,
  type MenubarGate,
  type MenubarLevel,
  type MenubarManageRow,
  type MenubarModelUsage,
  type MenubarPlanCapacity,
  type MenubarQuotaVerdict,
  type MenubarSettings,
  type MenubarSourceCell,
  type MenubarSourceGroup,
  type MenubarStatusTextMode,
  type MenubarStrings,
  type MenubarTask,
  type MenubarUsage,
  type MenubarUsageBreakdown,
  type MenubarUsageLens,
  type MenubarUsageScope,
  type MenubarUsageScopeData,
  type MenubarUsageSlice,
  type MenubarUsageWindow,
  type MenubarView,
} from '../../shared/menubarQuota.js';

export type MenubarHarness = 'claude-code' | 'codex' | 'pi' | 'acp';
export type MenubarFamily = 'claude' | 'codex' | 'grok' | 'kimi' | 'opencode-go' | 'stepfun-plan' | 'bailian-personal' | 'zhipu' | 'plugin' | 'shared';

export interface MenubarWindowInput {
  kind: 'session' | 'week' | 'scoped' | 'period' | 'custom';
  /** Model name for scoped windows ("Fable"), or plugin-provided label for custom windows. */
  label?: string | null;
  /** Plugin-provided display text kept verbatim after period classification (#14509). */
  displayLabel?: string | null;
  /** Plugin model IDs: omitted for a shared window, empty when it applies to no model. */
  models?: readonly string[];
  /** 0...100 used. */
  usedPercent: number;
  resetsAtMs: number | null;
  windowMinutes: number;
}

export interface MenubarCurrencyBalance {
  currency: string;
  amount: number;
}

export interface MenubarSubscriptionInput {
  kind: 'subscription';
  id: string;
  providerId: string;
  family: MenubarFamily;
  logoSvg: string;
  /** Brand shown as the detail title: Claude, Codex, Grok. */
  brand: string;
  /** Optional custom display name for this subscription source (account label or single-account provider name). */
  label?: string | null;
  /** Optional custom display name of the owning provider, used for provider-scoped actions. */
  providerName?: string | null;
  /** Sharer display name, falling back to the provider label; never an account email or device name. */
  shared?: { label: string; note: string; ownerName?: string; highestWeekly?: boolean };
  /** Account email when the provider exposes one (Codex accounts). */
  account: string | null;
  plan: string | null;
  /** Empty while the first read is still pending. */
  windows: MenubarWindowInput[];
  /** Currency balances reported by a plugin engine (may accompany or replace percentage windows). */
  balances?: readonly MenubarCurrencyBalance[];
  /** Codex extra credits; null when the account reports none. */
  credits: number | null;
  creditsUnlimited: boolean;
  /** xAI prepaid balance in USD. */
  prepaidUsd: number | null;
  updatedAtMs: number | null;
  /** Identity keys used only to recognize one account read on two computers; never shown. */
  accountKeys?: readonly string[];
  /** Account-pool projection; routing still selects an account within providerId. */
  pooled?: boolean;
  /** A running task on this computer uses this account. */
  consuming?: boolean;
  /**
   * Plugin models the account has been spending on lately. When it meters several model groups
   * (Antigravity: Gemini vs Claude and GPT), the tube reads only the groups these models draw
   * from; the detail page still lists every window.
   */
  focusModels?: readonly PluginQuotaModelRef[];
  /** Set when the account is signed in on another of the user's computers. */
  device?: MenubarRemoteDevice | null;
  /** Codex rate-limit resets the user can redeem. */
  resetCredits?: MenubarResetCredits | null;
  /** Local API-equivalent weekly/pool capacity estimates for this local account. */
  capacity?: readonly SubscriptionCapacityEstimate[];
  /** Set when the other computer cannot be reached now: the reading is from this time. */
  lastSeenAtMs?: number | null;
}

export interface MenubarRemoteDevice {
  id: string;
  name: string;
}

export type QuotaRoutingPoolAccountStatus = 'ready' | 'limited' | 'signed-out' | 'unavailable';

/** Per-account routing/health projection for a subscription or plugin-engine pool (not rendered by menubar UI). */
export interface QuotaRoutingPoolAccount {
  id: string;
  paused: boolean;
  status: QuotaRoutingPoolAccountStatus;
  windows: MenubarWindowInput[];
  balances?: readonly MenubarCurrencyBalance[];
  /** Active cooldown expiry timestamps keyed by normalized cooling scope (`''` = account-wide). */
  coolingScopes?: Record<string, number>;
  /** OpenAI API key slot merged into a subscription pool. */
  payAsYouGo?: boolean;
}

export interface QuotaRoutingPoolSummary {
  /** Undefined for local pools; set for another computer of the same Cindy account. */
  deviceId?: string;
  providerId: string;
  accounts: QuotaRoutingPoolAccount[];
}

export interface QuotaRoutingSnapshot {
  /** All fresh subscription readings before menubar deduplication (local + fresh remote + received shares). */
  subscriptions: MenubarSubscriptionInput[];
  /** Complete per-account pool summaries (local + fresh remote) including paused/signed-out/unavailable/limited accounts. */
  pools: QuotaRoutingPoolSummary[];
}

export interface MenubarResetCredits {
  count: number;
  /** Soonest expiry among the available resets; null when none expires. */
  earliestExpiryMs: number | null;
}

export interface MenubarBalanceInput {
  kind: 'balance';
  id: string;
  logoSvg: string;
  /** Remaining balance in the billing currency. */
  available: number;
  /** What a full tube means: the sum of pool totals, or the largest balance seen. */
  fullAmount: number | null;
  /** Average daily decrease over the sampled days; null until there is enough history. */
  burnPerDay: number | null;
  observedAtMs: number | null;
  /** Billing currency, which can differ from the usage ledger currency. */
  currency: 'USD' | 'CNY';
  /** Set for a period quota (organization or gateway key) rather than a wallet. */
  quota: MenubarQuotaPeriod | null;
  /** What is left in each wallet pool; null when the server did not report them. */
  pools?: MenubarWalletPools | null;
  /** The promotional grant with money left that expires first. */
  promoExpiry?: { amount: number; expiresAtMs: number } | null;
  /** A running task on this computer is billed to the Cindy balance. */
  consuming?: boolean;
}

export interface MenubarWalletPools {
  plan: number;
  purchased: number;
  promotional: number;
}

/** A gateway budget that refills each period, unlike a wallet that only grows by top-ups. */
export interface MenubarQuotaPeriod {
  resetsAtMs: number | null;
  /** Spent today (UTC day) across every client; null when the gateway did not say. */
  todaySpend: number | null;
  /** Undefined preserves the legacy gateway's daily display. */
  dailyLimitEnabled?: boolean;
}

export interface MenubarPaygInput {
  kind: 'payg';
  id: string;
  providerId: string;
  logoSvg: string;
  name: string;
  /** api = billed per use; subscription = a plan Cindy cannot read the remaining amount of. */
  billing: 'api' | 'subscription';
  /** A running task on this computer uses this provider. */
  consuming?: boolean;
}

export type MenubarSourceInput = MenubarSubscriptionInput | MenubarBalanceInput | MenubarPaygInput;

export interface MenubarTaskInput {
  sessionId: string;
  title: string;
  harness: MenubarHarness;
  logoSvg?: string;
  engineName?: string;
  model: string;
  tokensToday: number;
  valueToday: number;
  contextPercent: number | null;
  running: boolean;
  startedAtMs: number | null;
  lastActiveAtMs: number;
  /** Provider the session sends to (null = the implicit default route); only used to mark
   * the source it is drawing on, together with the raw model and agent kind below. */
  providerId?: string | null;
  routeModel?: string | null;
  routeAgentKind?: string | null;
}

export interface MenubarUsageDeviceInput {
  name: string;
  isSelf: boolean;
  syncedAtMs: number | null;
}

export interface MenubarUsageScopeInput {
  monthAmounts?: { recorded: number; estimated: number };
  currency?: 'USD' | 'CNY';
  daily: MenubarUsageScopeData['daily'];
  models: MenubarUsageScopeData['models'];
  devices: MenubarUsageDeviceInput[];
  /** Daily value split by model for the iPhone widgets; not sent to the menu bar helper. */
  modelSeries?: MenubarModelSeries;
  /** The usage chart's tabs; slices without a name are named by the builder. */
  breakdowns?: Record<MenubarUsageLens, Record<MenubarUsageWindow, MenubarUsageBreakdownInput>>;
}

/** A built-in harness, `acp`, `auxiliary` or `other` slice leaves `name` to the builder's locale. */
export type MenubarUsageSliceInput = Omit<MenubarUsageSlice, 'name'> & { name?: string };

export interface MenubarUsageBreakdownInput {
  slices: MenubarUsageSliceInput[];
  tokens: number[][];
}

/** The models with the most tokens in the last 30 days; each day lists theirs, then everything else. */
export interface MenubarModelSeries {
  models: { name: string; harness: MenubarHarness | 'auxiliary' }[];
  /** Value per day, aligned with `MenubarUsageInput.days`; `models.length + 1` entries, the rest last. */
  daily: number[][];
  /** Tokens per day, same shape as `daily`. */
  tokens: number[][];
}

export interface MenubarUsageInput {
  days: string[];
  scopes: Record<MenubarUsageScope, MenubarUsageScopeInput>;
}

/** Looks up `menubar.<key>` and fills `{{name}}`; a numeric `count` picks `_one` / `_other`. */
export type MenubarTranslate = (key: string, vars?: Record<string, string | number>) => string;

export interface MenubarBuildInput {
  nowMs: number;
  locale: string;
  moneySymbol: string;
  settings: MenubarSettings;
  sources: MenubarSourceInput[];
  tasks: MenubarTaskInput[];
  usage: MenubarUsageInput;
  updatedAtMs: number | null;
  harnessLogos: Record<MenubarHarness, string>;
  /** Raw templates the helper fills itself (relative times, clocks, page chrome). */
  uiStrings: MenubarStrings;
  t: MenubarTranslate;
  /** Shows the gate instead of data; callers pass empty sources, tasks and usage with it. */
  gate?: MenubarGate;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const SOON_MS = 12 * HOUR_MS;
const RESTORE_GROUP_MS = 6 * HOUR_MS;
const RESTORE_HORIZON_MS = 7 * DAY_MS;
const MIN_PACE_ELAPSED = 0.03;
/** Up to this many visible cells have room for the full "resets in …" phrase. */
const ROOMY_CELL_LIMIT = 4;
/** Above this many measured accounts the macOS panel pools a provider's accounts into one row. */
const POOL_ACCOUNT_LIMIT = 6;
/** A provider needs this many measured accounts to be worth a pooled row. */
const POOL_MIN_MEMBERS = 3;
/** A pooled row lists up to this many low accounts beneath it; more are summed up in one line. */
const POOL_LISTED_LOW = 2;
/** Settings' soft daily limit for a period quota: period total / 30 × 4.5 (a display hint, not a cap). */
const DAILY_SOFT_LIMIT_FACTOR = 4.5;
const FAMILY_ORDER: Record<MenubarFamily, number> = { claude: 0, codex: 1, grok: 2, kimi: 3, 'opencode-go': 4, 'stepfun-plan': 5, 'bailian-personal': 5, zhipu: 5, plugin: 6, shared: 7 };
const FAMILY_COLORS: Record<MenubarFamily, MenubarColor[]> = {
  claude: ['claude', 'claude2', 'claude3'],
  codex: ['codex', 'codex2'],
  grok: ['fill', 'fill2', 'fill3'],
  kimi: ['fill', 'fill2', 'fill3'],
  'opencode-go': ['fill', 'fill2', 'fill3'],
  'stepfun-plan': ['fill', 'fill2', 'fill3'],
  'bailian-personal': ['fill'],
  zhipu: ['fill', 'fill2', 'fill3'],
  plugin: ['fill', 'fill2', 'fill3'],
  shared: ['fill', 'fill2', 'fill3'],
};
const HARNESS_ORDER: MenubarHarness[] = ['claude-code', 'codex', 'pi'];

interface WindowState {
  window: MenubarWindowInput;
  remaining: number;
  leftMs: number;
  elapsed: number;
  expected: number;
  /** Positive = ahead of an even pace (spending fast), negative = in reserve. */
  pace: number | null;
  /** Time until empty at the current pace, when that comes before the reset. */
  etaMs: number | null;
}

interface SubscriptionState {
  windows: WindowState[];
  /** The window the tube and headline read: the weekly one, else the tightest (scoped windows excluded). */
  limit: WindowState | null;
  remaining: number | null;
  /** The tightest window that actually limits the account; the detail page reports on it. */
  tightest: WindowState | null;
}

function windowState(window: MenubarWindowInput, nowMs: number): WindowState {
  const span = Math.max(1, window.windowMinutes) * 60_000;
  const leftMs = window.resetsAtMs === null ? span : Math.max(0, window.resetsAtMs - nowMs);
  const elapsed = Math.min(1, Math.max(0, 1 - leftMs / span));
  const used = clamp(window.usedPercent, 0, 100);
  const remaining = 100 - used;
  const state: WindowState = {
    window,
    remaining,
    leftMs,
    elapsed,
    expected: elapsed * 100,
    pace: null,
    etaMs: null,
  };
  if (window.windowMinutes > 0 && elapsed >= MIN_PACE_ELAPSED && remaining > 0) {
    state.pace = used - state.expected;
    if (used > 0) {
      const etaMs = remaining / (used / (elapsed * span));
      if (etaMs < leftMs) state.etaMs = etaMs;
    }
  }
  return state;
}

/**
 * Every account reads on its weekly window, so the tubes compare like with like and a short
 * window that has not started (no reset time yet) never blanks the countdown. Accounts without
 * a weekly window fall back to their tightest one. A plugin account metering several model
 * groups reads the groups of the models it has been spending on, so an idle group's low
 * quota does not stand for the one in use.
 */
function subscriptionState(source: MenubarSubscriptionInput, nowMs: number): SubscriptionState {
  const windows = source.windows.map((window) => windowState(window, nowMs));
  const limits = windows.filter((state) => state.window.kind !== 'scoped');
  const focused = focusedPluginLimits(source, limits, nowMs);
  const weekly = focused.filter((state) => state.window.kind === 'week');
  const tightestOf = (candidates: WindowState[]) =>
    candidates.reduce<WindowState | null>(
      (tightest, state) => (!tightest || state.remaining < tightest.remaining ? state : tightest),
      null,
    );
  const tightest = tightestOf(limits);
  const limit = tightestOf(weekly.length > 0 ? weekly : focused);
  return { windows, limit, remaining: limit ? limit.remaining : null, tightest };
}

/** The windows governing `focusModels`, but only when every model maps to a quota group. */
function focusedPluginLimits(source: MenubarSubscriptionInput, limits: WindowState[], nowMs: number): WindowState[] {
  if (source.family !== 'plugin' || !source.focusModels?.length || limits.length < 2) return limits;
  const stateOf = new Map<PluginQuotaWindow, WindowState>();
  const rows = limits.map((state) => {
    const { window } = state;
    const row: PluginQuotaWindow = {
      label: window.label ?? '',
      remainingPercent: state.remaining,
      ...(window.resetsAtMs !== null ? { resetsAt: window.resetsAtMs } : {}),
      ...(window.windowMinutes > 0 ? { windowMinutes: window.windowMinutes } : {}),
      ...(window.models !== undefined ? { models: window.models } : {}),
    };
    stateOf.set(row, state);
    return row;
  });
  const picked = new Set<WindowState>();
  for (const model of source.focusModels) {
    const selected = selectPluginWindowsForModel(rows, model, nowMs, { strictModelMatch: true });
    if (!selected.matchedModel) return limits;
    for (const row of selected.windows) {
      const state = stateOf.get(row);
      if (state) picked.add(state);
    }
  }
  return picked.size > 0 ? limits.filter((state) => picked.has(state)) : limits;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** The shared quota rule (`@cindy/maker-shared/quota-level`) in the panel's level names. */
function levelOf(remaining: number): MenubarLevel {
  const level = quotaLevelFromRemaining(remaining);
  return level === 'crit' ? 'error' : level;
}

function panelLevel(level: QuotaLevel): MenubarLevel {
  return level === 'crit' ? 'error' : level;
}

/** Share of a balance left, judged like a subscription window; empty is always red. */
function balanceLevel(source: MenubarBalanceInput): MenubarLevel {
  if (!(source.available > 0)) return 'error';
  return source.fullAmount && source.fullAmount > 0 ? levelOf((source.available / source.fullAmount) * 100) : 'normal';
}

function levelColor(level: MenubarLevel): MenubarColor | null {
  if (level === 'error') return 'error';
  if (level === 'warn') return 'warn';
  return null;
}

interface GroupedWindowEntry {
  periodRaw: string;
  state: WindowState;
}

interface WindowPoolGroup {
  id: string;
  name: string;
  entries: GroupedWindowEntry[];
}

function splitCustomWindowLabel(label: string | null | undefined): { groupName: string; periodRaw: string } | null {
  const trimmed = label?.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(.+?)\s+[·•|]\s+(.+)$/);
  if (!match) return null;
  const groupName = match[1]!.trim();
  const periodRaw = match[2]!.trim();
  if (!groupName || !periodRaw) return null;
  return { groupName, periodRaw };
}

function compactPoolLabel(raw: string): string {
  const withoutSuffix = raw.replace(/\s+models$/i, '').trim() || raw.trim();
  return withoutSuffix.replace(/\s+and\s+/gi, ' & ');
}

function periodSortRank(periodRaw: string, window: MenubarWindowInput): number {
  if (window.kind === 'week') return 0;
  if (window.kind === 'session') return 1;
  const lower = periodRaw.trim().toLowerCase();
  if (/^(weekly|week|7d)$/.test(lower)) return 0;
  if (/^\d+\s*h(?:ours?)?$/.test(lower)) return 1;
  if (window.windowMinutes >= 7 * 24 * 60) return 0;
  if (window.windowMinutes > 0 && window.windowMinutes < 24 * 60) return 1;
  return 2;
}

/**
 * Splits multi-pool plugin windows ("Gemini Models · weekly", "Gemini Models · 5h",
 * "Claude and GPT models · weekly", …) into per-pool ring groups once 3+ windows exist.
 * Accepts classified plugin windows (`displayLabel` / `family === 'plugin'`) as well as
 * `custom` windows, while leaving built-in harnesses (Claude, Codex, Kimi, …) untouched.
 * Returns null unless every window carries a `<pool> · <period>` label and at least 2 pools appear.
 */
function groupPoolWindows(family: MenubarFamily, windows: WindowState[]): WindowPoolGroup[] | null {
  if (windows.length < 3) return null;
  const groups = new Map<string, WindowPoolGroup>();
  for (const state of windows) {
    const pluginLabeled = family === 'plugin' || state.window.kind === 'custom' || Boolean(state.window.displayLabel?.trim());
    if (!pluginLabeled) return null;
    const parts = splitCustomWindowLabel(state.window.displayLabel ?? state.window.label);
    if (!parts) return null;
    const id = parts.groupName.toLowerCase();
    let group = groups.get(id);
    if (!group) {
      group = { id, name: compactPoolLabel(parts.groupName), entries: [] };
      groups.set(id, group);
    }
    group.entries.push({ periodRaw: parts.periodRaw, state });
  }
  if (groups.size < 2) return null;
  return [...groups.values()].map((group) => ({
    ...group,
    entries: [...group.entries].sort(
      (a, b) => periodSortRank(a.periodRaw, a.state.window) - periodSortRank(b.periodRaw, b.state.window),
    ),
  }));
}

/** Ordered, visible sources. Pay-as-you-go connections start hidden until the user shows them. */
export function orderSources<T extends { id: string; kind: string }>(
  sources: readonly T[],
  settings: MenubarSettings,
): { ordered: T[]; isHidden: (source: T) => boolean } {
  const rank = new Map(settings.order.map((id, index) => [id, index]));
  const naturalRank = (source: T): number => (source.kind === 'balance' ? 0 : source.kind === 'subscription' ? 1 : 2);
  const ordered = sources
    .map((source, index) => ({ source, index }))
    .sort((a, b) => {
      const ra = rank.get(a.source.id);
      const rb = rank.get(b.source.id);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return naturalRank(a.source) - naturalRank(b.source) || a.index - b.index;
    })
    .map(({ source }) => source);
  const hidden = new Set(settings.hidden);
  const shown = new Set(settings.shown);
  const isHidden = (source: T): boolean =>
    hidden.has(source.id) || (source.kind === 'payg' && !shown.has(source.id));
  return { ordered, isHidden };
}

class Builder {
  private readonly states = new Map<string, SubscriptionState>();
  private readonly timeFormat: Intl.DateTimeFormat;
  private readonly weekdayFormat: Intl.DateTimeFormat;
  private readonly dateFormat: Intl.DateTimeFormat;
  private readonly visible: MenubarSourceInput[];
  private readonly ordered: MenubarSourceInput[];
  private readonly isHidden: (source: MenubarSourceInput) => boolean;

  constructor(private readonly input: MenubarBuildInput) {
    this.timeFormat = new Intl.DateTimeFormat(input.locale, { hour: '2-digit', minute: '2-digit' });
    this.weekdayFormat = new Intl.DateTimeFormat(input.locale, { weekday: 'short' });
    this.dateFormat = new Intl.DateTimeFormat(input.locale, { month: 'short', day: 'numeric' });
    const { ordered, isHidden } = orderSources(input.sources, input.settings);
    this.ordered = ordered;
    this.isHidden = isHidden;
    const visible = ordered.filter((source) => !isHidden(source));
    // Never render an empty menu: if every source is hidden, show them all.
    this.visible = visible.length > 0 ? visible : ordered;
    for (const source of input.sources) {
      if (source.kind === 'subscription') this.states.set(source.id, subscriptionState(source, input.nowMs));
    }
  }

  private get t(): MenubarTranslate {
    return this.input.t;
  }

  private state(source: MenubarSubscriptionInput): SubscriptionState {
    return this.states.get(source.id) ?? subscriptionState(source, this.input.nowMs);
  }

  // ── Formatting ────────────────────────────────────────────────────────────

  private money(value: number, symbol = this.input.moneySymbol): string {
    if (value >= 10_000) return `${symbol}${(value / 1000).toFixed(1)}k`;
    if (value >= 100) return `${symbol}${Math.round(value).toLocaleString('en-US')}`;
    return `${symbol}${value.toFixed(2)}`;
  }

  private balanceMoney(value: number, currency: 'USD' | 'CNY'): string {
    return this.money(value, currency === 'CNY' ? '¥' : '$');
  }

  /** Full amount to the cent, for the detail facts where the tube's rounding would hide spend. */
  private exactMoney(value: number, currency: 'USD' | 'CNY'): string {
    const amount = value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${currency === 'CNY' ? '¥' : '$'}${amount}`;
  }

  /** Format an arbitrary ISO-4217 currency balance from a plugin engine. */
  private currencyMoney(value: number, currency: string, exact = false): string {
    if (currency === 'USD' || currency === 'CNY') {
      return exact ? this.exactMoney(value, currency) : this.balanceMoney(value, currency);
    }
    try {
      return new Intl.NumberFormat(this.input.locale, {
        style: 'currency',
        currency,
        ...(exact
          ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
          : { maximumFractionDigits: value >= 100 ? 0 : 2 }),
      }).format(value);
    } catch {
      return `${currency} ${value.toFixed(2)}`;
    }
  }

  private validBalances(source: MenubarSubscriptionInput): MenubarCurrencyBalance[] {
    return (source.balances ?? []).filter((row) => typeof row.currency === 'string' && Number.isFinite(row.amount));
  }

  private primaryBalance(source: MenubarSubscriptionInput): MenubarCurrencyBalance | null {
    return this.validBalances(source)[0] ?? null;
  }

  private tokens(value: number): string {
    const safe = Math.max(0, Number.isFinite(value) ? value : 0);
    if (safe >= 999_500_000) return `${(safe / 1e9).toFixed(1)}B`;
    if (safe >= 99_950_000) return `${Math.round(safe / 1e6)}M`;
    if (safe >= 999_500) return `${(safe / 1e6).toFixed(1)}M`;
    if (safe >= 99_950) return `${Math.round(safe / 1e3)}K`;
    if (safe >= 999.5) return `${(safe / 1e3).toFixed(1)}K`;
    return String(Math.round(safe));
  }

  private grouped(value: number): string {
    return Math.round(value).toLocaleString('en-US');
  }

  private compact(value: number): string {
    return new Intl.NumberFormat(this.input.locale, {
      notation: 'compact',
      maximumFractionDigits: 1,
    }).format(value);
  }

  private dayOffset(ms: number): number {
    const day = new Date(ms);
    const now = new Date(this.input.nowMs);
    const startOfDay = (date: Date): number =>
      new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    return Math.round((startOfDay(day) - startOfDay(now)) / DAY_MS);
  }

  /** "今天 14:00" / "明天 14:00" / "周三 14:00" / "10月14日 14:00". */
  private at(ms: number): string {
    const time = this.timeFormat.format(ms);
    const offset = this.dayOffset(ms);
    if (offset === 0) return this.t('time.today', { time });
    if (offset === 1) return this.t('time.tomorrow', { time });
    if (offset > 1 && offset < 7) return this.t('time.weekday', { day: this.weekdayFormat.format(ms), time });
    return this.t('time.date', { date: this.dateFormat.format(ms), time });
  }

  /** "6天7时" / "4时46分" / "12分": the same two units, compact enough for under a tube. */
  private shortDuration(ms: number): string {
    const minutes = Math.max(1, Math.floor(ms / 60_000));
    const d = Math.floor(minutes / 1440);
    const h = Math.floor((minutes % 1440) / 60);
    const m = minutes % 60;
    if (d) return h ? this.t('durationShort.daysHours', { d, h }) : this.t('durationShort.days', { d });
    if (h) return m ? this.t('durationShort.hoursMinutes', { h, m }) : this.t('durationShort.hours', { h });
    return this.t('durationShort.minutes', { m });
  }

  /** "3 天 4 小时" / "2 小时 5 分" / "12 分钟". */
  private duration(ms: number): string {
    const seconds = Math.max(0, ms / 1000);
    const d = Math.floor(seconds / 86_400);
    const h = Math.floor((seconds % 86_400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (d) return h ? this.t('duration.daysHours', { d, h }) : this.t('duration.days', { count: d, d });
    if (h) return m ? this.t('duration.hoursMinutes', { h, m }) : this.t('duration.hours', { count: h, h });
    return this.t('duration.minutes', { count: Math.max(1, m), m: Math.max(1, m) });
  }

  private ago(ms: number): string {
    const minutes = Math.max(1, Math.round((this.input.nowMs - ms) / 60_000));
    if (minutes < 60) return this.t('time.minutesAgo', { count: minutes, n: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return this.t('time.hoursAgo', { count: hours, n: hours });
    const days = Math.floor(hours / 24);
    return this.t('time.daysAgo', { count: days, n: days });
  }

  private windowLabel(window: MenubarWindowInput): string {
    const pluginLabel = window.displayLabel?.trim();
    if (pluginLabel) return pluginLabel;
    if (window.kind === 'custom') return window.label?.trim() || this.t('window.week');
    if (window.kind === 'period') return this.t(window.label === 'limit_month_code' ? 'window.kimiMonthCode' : 'window.kimiMonthTotal');
    if (window.kind === 'session') return this.t('window.session', { hours: Math.round(window.windowMinutes / 60) });
    if (window.kind === 'scoped') return this.t('window.scoped', { model: window.label ?? '' });
    return this.t('window.week');
  }

  // ── Identity ──────────────────────────────────────────────────────────────

  private handle(source: MenubarSubscriptionInput): string | null {
    if (!source.account) return null;
    const [local] = source.account.split('@');
    if (!local) return null;
    if (!this.input.settings.privacy) return local;
    return `${local[0]}•••${local.length > 1 ? local[local.length - 1] : ''}`;
  }

  private email(source: MenubarSubscriptionInput): string {
    if (!source.account) return '';
    if (!this.input.settings.privacy) return source.account;
    const domain = source.account.split('@')[1];
    return domain ? `${this.handle(source)}@${domain}` : this.handle(source) ?? '';
  }

  /** Every shared identity surface uses the same privacy projection. */
  private sharedIdentity(source: MenubarSubscriptionInput): { label: string; ownerName?: string } | null {
    if (!source.shared) return null;
    return this.input.settings.privacy ? { label: source.brand } : source.shared;
  }

  private maskCustomText(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!this.input.settings.privacy || !trimmed.includes('@')) return trimmed;
    const [local, domain] = trimmed.split('@');
    if (!local) return trimmed;
    const masked = `${local[0]}•••${local.length > 1 ? local[local.length - 1] : ''}`;
    return domain ? `${masked}@${domain}` : masked;
  }

  private customLabel(source: MenubarSubscriptionInput): string | null {
    return source.label ? this.maskCustomText(source.label) : null;
  }

  private customProviderName(source: MenubarSubscriptionInput): string | null {
    return source.providerName ? this.maskCustomText(source.providerName) : null;
  }

  /**
   * Short name under a tube and in sentences: a chosen name, else the account handle, else the
   * brand. A source read from another computer keeps that name and appends the computer once,
   * so its tubes stay distinguishable without losing the name shown there.
   */
  private baseName(source: MenubarSourceInput): string {
    if (source.kind === 'subscription') {
      const shared = this.sharedIdentity(source)?.label;
      if (shared) return shared;
      const name = this.customLabel(source) ?? this.handle(source) ?? source.brand;
      if (!source.device) return name;
      const suffix = ` · ${source.device.name}`;
      return name.endsWith(suffix) ? name : `${name}${suffix}`;
    }
    if (source.kind === 'balance') return this.t('balance.short');
    return source.name;
  }

  private who(source: MenubarSourceInput): string {
    const name = this.baseName(source);
    if (source.kind !== 'subscription' || !source.pooled || source.shared) return name;
    const peers = this.input.sources.filter((candidate): candidate is MenubarSubscriptionInput =>
      candidate.kind === 'subscription' && !!candidate.pooled && !candidate.shared && this.baseName(candidate) === name);
    if (peers.length < 2) return name;
    const plan = source.plan?.trim() || '';
    const samePlan = peers.filter(candidate => (candidate.plan?.trim() || '') === plan);
    // Prefix the distinguishing part so narrow tubes do not truncate it away. Use
    // opaque source IDs only for stable ordering, never as user-facing identity.
    const ordinal = samePlan.length > 1
      ? String(samePlan.map(candidate => candidate.id).sort().indexOf(source.id) + 1)
      : '';
    const qualifier = [plan, ordinal].filter(Boolean).join(' ');
    return qualifier ? `${qualifier} · ${name}` : name;
  }

  private sourceTitle(source: MenubarSourceInput): string {
    if (source.kind === 'subscription') return this.who(source);
    if (source.kind === 'balance') return this.t(source.quota ? 'balance.quotaName' : 'balance.name');
    return source.name;
  }

  // ── Judgment ──────────────────────────────────────────────────────────────

  private visibleSubscriptions(): MenubarSubscriptionInput[] {
    return this.visible.filter((source): source is MenubarSubscriptionInput => source.kind === 'subscription');
  }

  private actionableSubscriptions(): MenubarSubscriptionInput[] {
    // This console account is independently authorized, not bound to the model key.
    return this.visibleSubscriptions().filter(source => source.family !== 'bailian-personal');
  }

  private remaining(source: MenubarSubscriptionInput): number | null {
    return this.state(source).remaining;
  }

  /** Remaining quota that can be used from here: an offline computer's last reading cannot. */
  private usableRemaining(source: MenubarSubscriptionInput): number | null {
    return source.lastSeenAtMs ? null : this.remaining(source);
  }

  /** An empty window whose reachable account still has a balance keeps working, as `recommended()` reads it. */
  private balanceBacked(source: MenubarSourceInput): boolean {
    if (source.kind !== 'subscription' || source.lastSeenAtMs) return false;
    const remaining = this.remaining(source);
    return remaining !== null && remaining <= 0 && (this.primaryBalance(source)?.amount ?? 0) > 0;
  }

  /** The subscription with the most room left, else a balance with money on it. */
  private recommended(): MenubarSourceInput | null {
    // An offline computer's account cannot be used from here until it is back.
    const subscriptions = this.actionableSubscriptions()
      .filter((source) => (this.usableRemaining(source) ?? 0) > 0)
      .sort(
        (a, b) =>
          (this.remaining(b) ?? 0) - (this.remaining(a) ?? 0)
          || FAMILY_ORDER[a.family] - FAMILY_ORDER[b.family],
      );
    if (subscriptions[0]) return subscriptions[0];
    const wallet = this.visible.find((source) => source.kind === 'balance' && source.available > 0);
    if (wallet) return wallet;
    return this.actionableSubscriptions().find((source) => !source.lastSeenAtMs && (this.primaryBalance(source)?.amount ?? 0) > 0) ?? null;
  }

  /** The subscription closest to empty that still has room. */
  private tightest(): MenubarSubscriptionInput | null {
    return (
      this.actionableSubscriptions()
        .filter((source) => (this.usableRemaining(source) ?? 0) > 0)
        .sort((a, b) => (this.remaining(a) ?? 0) - (this.remaining(b) ?? 0))[0] ?? null
    );
  }

  /**
   * When nearly-empty sources get their limiting window back, within a week, grouped when the
   * same family resets within 6 hours. Sources with plenty left are not worth a headline.
   * `usableOnly` leaves out what cannot be used from here when it resets: an unreachable
   * computer's account, and a reset time that has already passed.
   */
  private restores(usableOnly = false): { atMs: number; sources: MenubarSubscriptionInput[] }[] {
    const events: { atMs: number; source: MenubarSubscriptionInput }[] = [];
    for (const source of this.actionableSubscriptions()) {
      const { limit, remaining } = this.state(source);
      const atMs = limit?.window.resetsAtMs ?? null;
      if (remaining === null || remaining > QUOTA_WARN_REMAINING_PERCENT || atMs === null) continue;
      if (atMs - this.input.nowMs > RESTORE_HORIZON_MS) continue;
      if (usableOnly && (source.lastSeenAtMs || atMs <= this.input.nowMs)) continue;
      events.push({ atMs, source });
    }
    events.sort((a, b) => a.atMs - b.atMs);
    const groups: { atMs: number; sources: MenubarSubscriptionInput[] }[] = [];
    for (const event of events) {
      const last = groups[groups.length - 1];
      if (last && event.atMs - last.atMs < RESTORE_GROUP_MS && last.sources[0]?.family === event.source.family) {
        if (!last.sources.includes(event.source)) last.sources.push(event.source);
      } else {
        groups.push({ atMs: event.atMs, sources: [event.source] });
      }
    }
    return groups;
  }

  /** Why nothing is recommended: used up (`none`), not read yet, or nothing connected. */
  private unusable(): 'none' | 'unread' | 'empty' {
    // "Used up" is only true when something was actually measured empty.
    const measured =
      this.visible.some((source) => source.kind === 'balance')
      || this.actionableSubscriptions().some((source) => this.usableRemaining(source) !== null || (!source.lastSeenAtMs && this.primaryBalance(source) !== null));
    if (measured) return 'none';
    return this.actionableSubscriptions().length > 0 ? 'unread' : 'empty';
  }

  private headline(usableOnly = false): { primary: string; secondary: string | null; alert: boolean } {
    const recommended = this.recommended();
    const groups = this.restores(usableOnly);
    const soon = this.actionableSubscriptions()
      .filter((source) => !source.lastSeenAtMs)
      .map((source) => ({ source, eta: this.state(source).limit?.etaMs ?? null }))
      .filter((entry): entry is { source: MenubarSubscriptionInput; eta: number } => entry.eta !== null && entry.eta < SOON_MS)
      .sort((a, b) => a.eta - b.eta)[0];
    const big = groups.find((group) => group.sources.length > 1) ?? groups[0];
    const parts: string[] = [];
    if (big) {
      const first = big.sources[0]!;
      const name = big.sources.length > 1 ? first.brand : this.who(first);
      parts.push(this.t('headline.restore', { name, duration: this.duration(big.atMs - this.input.nowMs) }));
    }
    // A source already named for its reset does not also need "running low".
    if (soon && !big?.sources.includes(soon.source)) parts.push(this.t('headline.soon', { name: this.who(soon.source) }));
    const sentence = (items: string[]): string | null =>
      items.length ? this.t('headline.sentence', { text: items.join(this.t('headline.joiner')) }) : null;
    if (!recommended) {
      const state = this.unusable();
      if (state === 'empty') {
        const display = this.visibleSubscriptions().find(source => source.family === 'bailian-personal');
        if (display) return { primary: display.brand, secondary: null, alert: false };
      }
      if (state !== 'none') {
        return state === 'unread'
          ? { primary: this.t('headline.unread'), secondary: null, alert: false }
          : { primary: this.t('headline.empty'), secondary: this.t('headline.emptyHint'), alert: false };
      }
      return {
        primary: this.t('headline.none'),
        secondary: sentence(parts.length ? [parts[0]!] : [this.t('headline.waitReset')]),
        alert: true,
      };
    }
    if (recommended.kind === 'balance') {
      const primary = this.t(recommended.quota ? 'headline.quota' : 'headline.balance');
      return {
        primary,
        secondary: sentence([this.t('headline.subscriptionsUsed'), ...parts]),
        alert: true,
      };
    }
    return {
      primary: this.t('headline.recommend', { name: this.who(recommended) }),
      secondary: sentence(parts),
      alert: parts.length > 0,
    };
  }

  // ── Verdict and pooled rows (macOS panel) ─────────────────────────────────

  /**
   * Says whether anything needs the user before any number does. The colored states name
   * what the rows beneath show in color; the all-clear stays quiet.
   */
  private quotaVerdict(cells: MenubarSourceCell[]): MenubarQuotaVerdict {
    const displayIds = new Set(this.visibleSubscriptions().filter(source => source.family === 'bailian-personal').map(source => source.id));
    const measured = cells.filter((cell) => cell.fill !== null && !displayIds.has(cell.id));
    const count = measured.length > 1 ? this.t('verdict.count', { n: measured.length }) : null;
    // A reading from a computer that cannot be reached stays listed but says nothing about now.
    const reachable = measured.filter((cell) => !cell.stale);
    // A used-up window that credits or the account's own balance keep working is neither
    // "used up" nor "running low".
    const onCredits = reachable.some((cell) => cell.reserve) || this.visible.some((source) => this.balanceBacked(source));
    const recommended = this.recommended();
    if (!recommended && !onCredits) {
      const state = this.unusable();
      if (state === 'unread') return { text: this.t('verdict.unread'), level: 'normal', detail: null, count: null };
      if (state === 'empty' && displayIds.size) return { text: this.headline().primary, level: 'normal', detail: null, count: null };
      if (state === 'empty') return { text: this.t('verdict.empty'), level: 'normal', detail: this.t('headline.emptyHint'), count: null };
      // The headline's second line already says which reset comes first; here it names only a
      // reset that brings quota back to this computer.
      return { text: this.t('verdict.none'), level: 'error', detail: this.headline(true).secondary, count };
    }
    const subscriptionsMeasured = this.actionableSubscriptions().some((source) => this.usableRemaining(source) !== null);
    if (recommended?.kind === 'balance' && subscriptionsMeasured && !onCredits) {
      return {
        text: this.t('headline.subscriptionsUsed'),
        level: 'error',
        detail: this.t(recommended.quota ? 'headline.quota' : 'headline.balance'),
        count,
      };
    }
    const low = measured.filter((cell) => cell.low);
    if (low.length > 0) {
      const only = low.length === 1 ? low[0]! : null;
      // Empty accounts are past "running low": say so, and when a single one is back if known.
      const used = low.every((cell) => cell.fill === 0);
      const backAtMs = only && used ? only.resetsAtMs ?? null : null;
      return {
        text: !only
          ? this.t(used ? 'verdict.usedMany' : 'verdict.low', { n: low.length })
          : backAtMs !== null
            ? this.t('headline.restore', { name: only.name, duration: this.duration(backAtMs - this.input.nowMs) })
            : this.t(used ? 'verdict.usedOne' : 'headline.soon', { name: only.name }),
        level: low.some((cell) => cell.level === 'error') ? 'error' : 'warn',
        detail: null,
        count,
      };
    }
    const n = reachable.length;
    const text = n === 1
      ? this.t('verdict.fineOne', { name: reachable[0]!.name })
      : n === 2
        ? this.t('verdict.fineBoth')
        : this.t('verdict.fineAll', { n });
    return { text, level: 'normal', detail: null, count: null };
  }

  /**
   * Pools a provider's accounts into one row once the list is long. Marks the member cells
   * and returns the rows; a short list, or a provider with a couple of accounts, stays flat.
   */
  private pool(cells: MenubarSourceCell[]): MenubarSourceGroup[] {
    const byId = new Map(cells.map((cell) => [cell.id, cell]));
    const measured = cells.filter((cell) => cell.fill !== null);
    if (measured.length <= POOL_ACCOUNT_LIMIT) return [];
    const pools = new Map<string, { source: MenubarSubscriptionInput; members: MenubarSourceCell[] }>();
    for (const source of this.visibleSubscriptions()) {
      const cell = byId.get(source.id);
      // An unreachable computer's reading keeps its own row, where its age shows: a short bar
      // in the pooled row would pass an old level off as quota available now.
      if (!cell || cell.fill === null || cell.stale) continue;
      const id = `pool:${source.family}:${source.brand}`;
      const entry = pools.get(id) ?? { source, members: [] };
      entry.members.push(cell);
      pools.set(id, entry);
    }
    const groups: MenubarSourceGroup[] = [];
    for (const [id, { source, members }] of pools) {
      if (members.length < POOL_MIN_MEMBERS) continue;
      for (const cell of members) cell.groupId = id;
      const low = members.filter((cell) => cell.low);
      let summary: MenubarSourceGroup['summary'] = null;
      if (low.length > POOL_LISTED_LOW) {
        const resets = low.map((cell) => cell.resetsAtMs ?? null).filter((at): at is number => at !== null);
        const used = low.every((cell) => cell.fill === 0);
        const text = low.length === members.length
          ? this.t(used ? 'pool.usedAll' : 'pool.lowAll')
          : this.t(used ? 'pool.used' : 'pool.low', { n: low.length });
        summary = {
          text: resets.length ? `${text} · ${this.t('pool.nextReset')}` : text,
          when: resets.length ? this.shortDuration(Math.min(...resets) - this.input.nowMs) : '',
          level: low.some((cell) => cell.level === 'error') ? 'error' : 'warn',
        };
      }
      // Averaged in whole millionths of a percent: summing fractions leaves 15 accounts at 10%
      // a hair above 10, which would color the pool milder than every one of its members.
      const percent = Math.round(members.reduce((sum, cell) => sum + (cell.fill ?? 0), 0) / members.length * 1e8) / 1e6;
      const fill = percent / 100;
      groups.push({
        id,
        logoSvg: source.logoSvg,
        name: source.brand,
        fill,
        level: levelOf(percent),
        summary,
        accessibilityLabel: `${source.brand} · ${this.t('verdict.count', { n: members.length })}`,
      });
    }
    return groups;
  }

  // ── Cells ─────────────────────────────────────────────────────────────────

  private cells(): MenubarSourceCell[] {
    const recommended = this.recommended();
    const roomy = this.visible.length <= ROOMY_CELL_LIMIT;
    return this.visible.map((source) => {
      const cell = this.cell(source, source === recommended, roomy);
      // Low: colored, read from a computer that is reachable, and not kept working by credits or a balance.
      if (cell.fill !== null && cell.level !== 'normal' && !cell.reserve && !cell.stale && !this.balanceBacked(source)) cell.low = true;
      return cell;
    });
  }

  /** A quota counts down to its reset like a subscription; a wallet says how long it lasts. */
  private balanceWhen(source: MenubarBalanceInput, days: number | null, roomy: boolean): string {
    const resetsAtMs = source.quota?.resetsAtMs ?? null;
    if (resetsAtMs !== null) {
      // Just the duration under a tube, as on the iPhone widgets (owner decision 2026-10-31).
      return this.shortDuration(resetsAtMs - this.input.nowMs);
    }
    return days === null ? '' : this.t(roomy ? 'cell.lastsDays' : 'cell.lastsDaysShort', { n: days });
  }

  private cell(source: MenubarSourceInput, emphasized: boolean, roomy: boolean): MenubarSourceCell {
    const base = { id: source.id, kind: source.kind, logoSvg: source.logoSvg, emphasized, active: source.consuming === true && !(source.kind === 'subscription' && source.family === 'bailian-personal') };
    if (source.kind === 'payg') {
      const label = this.t(source.billing === 'api' ? 'cell.payg' : 'cell.plan');
      return {
        ...base,
        emphasized: false,
        name: source.name,
        value: null,
        valueUnit: null,
        valueLabel: label,
        level: 'normal',
        fill: null,
        reserve: false,
        when: this.t(source.billing === 'api' ? 'cell.noBalance' : 'cell.unknown'),
        whenLevel: 'normal',
        accessibilityLabel: this.t(source.billing === 'api' ? 'a11y.payg' : 'a11y.plan', { name: source.name }),
      };
    }
    if (source.kind === 'balance') {
      const days = source.burnPerDay && source.burnPerDay > 0 ? Math.floor(source.available / source.burnPerDay) : null;
      const fill = source.fullAmount && source.fullAmount > 0 ? clamp(source.available / source.fullAmount, 0, 1) : source.available > 0 ? 1 : 0;
      const amount = this.balanceMoney(source.available, source.currency);
      return {
        ...base,
        name: this.t('balance.short'),
        value: amount,
        valueUnit: null,
        valueLabel: null,
        level: balanceLevel(source),
        fill,
        reserve: false,
        when: this.balanceWhen(source, days, roomy),
        // A Cindy period quota is a budget, not a subscription to use up: no "use it" reminder.
        whenLevel: 'normal',
        resetsAtMs: source.quota?.resetsAtMs ?? null,
        accessibilityLabel: source.quota
          ? this.t('a11y.quota', { amount })
          : days === null
            ? this.t('a11y.balance', { amount })
            : this.t('a11y.balanceDays', { amount, n: days }),
      };
    }
    const state = this.state(source);
    const name = this.who(source);
    if (!state.limit || state.remaining === null) {
      const balance = this.primaryBalance(source);
      if (balance) {
        const seenAtMs = source.lastSeenAtMs ?? null;
        const formatted = this.currencyMoney(balance.amount, balance.currency);
        const level: MenubarLevel = balance.amount > 0 ? 'normal' : 'error';
        const labelName = source.brand === name ? name : `${source.brand} ${name}`;
        return {
          ...base,
          emphasized,
          name,
          value: formatted,
          valueUnit: null,
          valueLabel: null,
          level,
          fill: balance.amount > 0 ? 1 : 0,
          reserve: false,
          when: seenAtMs !== null ? this.ago(seenAtMs) : '',
          whenLevel: 'normal',
          resetsAtMs: null,
          ...(seenAtMs !== null ? { stale: true } : {}),
          accessibilityLabel: `${labelName} ${formatted}`,
        };
      }
      return {
        ...base,
        emphasized: false,
        name,
        value: null,
        valueUnit: null,
        valueLabel: '—',
        level: 'normal',
        fill: null,
        reserve: false,
        when: this.t('cell.noData'),
        whenLevel: 'normal',
        accessibilityLabel: this.t('a11y.noData', { name: `${source.brand} ${name}`.trim() }),
      };
    }
    const remaining = state.remaining;
    const level = levelOf(remaining);
    const reserve = remaining <= 0 && (source.creditsUnlimited || (source.credits ?? 0) > 0);
    // Keep the narrow tube header readable, including fractional and unlimited credits.
    const creditValue = source.creditsUnlimited ? '∞' : new Intl.NumberFormat(this.input.locale, {
      notation: 'compact', maximumSignificantDigits: 3,
    }).format(source.credits ?? 0);
    const limit = state.limit;
    // Read together with the percentage above: "90% · resets in 6d 7h", for the window shown.
    // An unreachable computer's reading says how old it is instead of a countdown.
    const seenAtMs = source.lastSeenAtMs ?? null;
    let when = '';
    if (seenAtMs !== null) {
      when = this.ago(seenAtMs);
    } else if (limit.window.resetsAtMs !== null) {
      when = this.shortDuration(limit.window.resetsAtMs - this.input.nowMs);
    }
    // The number keeps its ink (the liquid shows how much is left); the reset time colors only
    // when a long window will reset with quota still unused at the current pace (2026-10-31).
    const unusedAtReset = seenAtMs === null && limit.window.resetsAtMs !== null
      && willLeaveQuotaUnused({ usedPercent: 100 - remaining, windowMs: limit.window.windowMinutes * 60_000, leftMs: limit.leftMs });
    const whenLevel = panelLevel(resetTimeLevel(limit.leftMs, unusedAtReset));
    return {
      ...base,
      name,
      value: reserve ? creditValue : String(Math.round(remaining)),
      valueUnit: reserve ? this.t('cell.credits') : '%',
      valueLabel: null,
      level,
      fill: clamp(remaining / 100, 0, 1),
      reserve,
      when,
      whenLevel,
      resetsAtMs: seenAtMs !== null ? null : limit.window.resetsAtMs,
      ...(unusedAtReset ? { unusedAtReset: true } : {}),
      ...(seenAtMs !== null ? { stale: true } : {}),
      accessibilityLabel: reserve
        ? `${this.t('a11y.reserve', { name: `${source.brand} ${name}` })} · ${source.creditsUnlimited ? this.t('fact.unlimited') : source.credits?.toLocaleString(this.input.locale, { maximumSignificantDigits: 21 })} ${this.t('cell.credits')}`
        : this.t('a11y.remaining', { name: source.brand === name ? name : `${source.brand} ${name}`, n: Math.round(remaining) }),
    };
  }

  // ── Details ───────────────────────────────────────────────────────────────

  private details(): Record<string, MenubarDetail> {
    const details: Record<string, MenubarDetail> = {};
    for (const source of this.ordered) details[source.id] = this.detail(source);
    return details;
  }

  private detail(source: MenubarSourceInput): MenubarDetail {
    if (source.kind === 'balance') return this.balanceDetail(source);
    if (source.kind === 'payg') return this.paygDetail(source);
    return this.subscriptionDetail(source);
  }

  private balanceDetail(source: MenubarBalanceInput): MenubarDetail {
    const fraction = source.fullAmount && source.fullAmount > 0 ? clamp(source.available / source.fullAmount, 0, 1) : source.available > 0 ? 1 : 0;
    const burn = source.burnPerDay && source.burnPerDay > 0 ? source.burnPerDay : null;
    const days = burn ? source.available / burn : null;
    const quota = source.quota;
    const resetsAtMs = quota?.resetsAtMs ?? null;
    const updated = source.observedAtMs ? this.t('fact.updatedAgo', { ago: this.ago(source.observedAtMs) }) : '';
    const dailyUse: MenubarFact = {
      label: this.t('fact.dailyUse'),
      value: burn ? this.t('fact.about', { value: this.balanceMoney(burn, source.currency) }) : this.t('fact.estimating'),
      sub: burn ? this.t('fact.last7Days') : this.t('fact.estimatingSub'),
    };
    const runsOutAtMs = days !== null ? this.input.nowMs + days * DAY_MS : null;
    const runsOut: MenubarFact = {
      label: this.t('fact.runsOut'),
      value: runsOutAtMs !== null ? this.t('fact.aroundDate', { date: this.dateFormat.format(runsOutAtMs) }) : '—',
      sub: runsOutAtMs !== null ? this.t('fact.atThisPace') : this.t('fact.estimatingSub'),
    };
    const facts: MenubarFact[] = [];
    if (quota) {
      facts.push(
        { label: this.t('fact.quotaLeft'), value: this.exactMoney(source.available, source.currency), sub: updated },
        {
          label: this.t('fact.quotaTotal'),
          value: source.fullAmount !== null ? this.exactMoney(source.fullAmount, source.currency) : '—',
          sub: resetsAtMs !== null
            ? this.t('fact.timeLeft', { duration: this.duration(resetsAtMs - this.input.nowMs) })
            : this.t('fact.cindyModels'),
        },
      );
      if (quota.dailyLimitEnabled !== false && quota.todaySpend !== null) {
        const suggested = source.fullAmount ? (source.fullAmount / 30) * DAILY_SOFT_LIMIT_FACTOR : null;
        facts.push({
          label: this.t('fact.todaySpent'),
          value: this.exactMoney(quota.todaySpend, source.currency),
          sub: suggested ? this.t('fact.dailySuggested', { value: this.balanceMoney(suggested, source.currency) }) : '',
        });
      }
      facts.push(dailyUse);
      // A quota that refills before it would run out has no run-out date worth showing.
      if (runsOutAtMs !== null && (resetsAtMs === null || runsOutAtMs < resetsAtMs)) facts.push(runsOut);
    } else {
      facts.push({ label: this.t('fact.balance'), value: this.exactMoney(source.available, source.currency), sub: updated }, dailyUse, runsOut);
      const pools = source.pools ?? null;
      const promo = source.promoExpiry ?? null;
      const poolFacts: MenubarFact[] = [];
      if (pools && pools.plan > 0) {
        poolFacts.push({ label: this.t('fact.poolPlan'), value: this.exactMoney(pools.plan, source.currency), sub: this.t('fact.poolPlanSub') });
      }
      if (pools && pools.purchased > 0) {
        poolFacts.push({ label: this.t('fact.poolPurchased'), value: this.exactMoney(pools.purchased, source.currency), sub: this.t('fact.poolPurchasedSub') });
      }
      if ((pools && pools.promotional > 0) || promo) {
        poolFacts.push({
          label: this.t('fact.poolPromo'),
          value: pools ? this.exactMoney(pools.promotional, source.currency) : '—',
          // Name the amount only when just part of the gifts runs out first.
          sub: !promo
            ? this.t('fact.poolPromoSub')
            : pools && promo.amount < pools.promotional - 0.005
              ? this.t('fact.promoExpires', {
                  value: this.balanceMoney(promo.amount, source.currency),
                  date: this.dateFormat.format(promo.expiresAtMs),
                })
              : this.t('fact.promoExpiresAll', { date: this.dateFormat.format(promo.expiresAtMs) }),
        });
      }
      facts.push(...poolFacts);
      // The grid has two columns; the general note fills an odd row or stands in for the pools.
      if (facts.length % 2 === 1) facts.push({ label: this.t('fact.usedFor'), value: this.t('fact.cindyModels'), sub: this.t('fact.chargedPerUse') });
    }
    const lasts = days !== null
      ? this.t('say.balanceLasts', { count: Math.floor(days), n: Math.floor(days) })
      : this.t('say.balanceEstimating');
    return {
      id: source.id,
      logoSvg: source.logoSvg,
      title: this.t(quota ? 'balance.quotaName' : 'balance.name'),
      plan: '',
      rings: [{ fraction, color: 'ink' }],
      bigValue: this.balanceMoney(source.available, source.currency),
      bigUnit: null,
      bigColor: null,
      bigCompact: true,
      bigCaption: this.t(quota ? 'detail.quotaCaption' : 'detail.balanceCaption'),
      legend: [],
      sayPrimary: !quota
        ? this.t('say.balance')
        : resetsAtMs !== null
          ? this.t('say.quotaResets', { at: this.at(resetsAtMs) })
          : this.t('say.quota'),
      saySecondary: lasts,
      facts,
      // An organization quota is not topped up from here; its connection lives in Settings.
      actionLabel: this.t(quota ? 'action.manage' : 'action.topUp'),
      action: { kind: quota ? 'open-settings' : 'open-billing' },
    };
  }

  private paygDetail(source: MenubarPaygInput): MenubarDetail {
    const api = source.billing === 'api';
    const hidden = this.isHidden(source);
    return {
      id: source.id,
      logoSvg: source.logoSvg,
      title: source.name,
      plan: api ? this.t('detail.apiKey') : this.t('detail.subscription'),
      rings: [{ fraction: 0, color: 'ink3' }],
      bigValue: '—',
      bigUnit: null,
      bigColor: null,
      bigCompact: false,
      bigCaption: this.t(api ? 'detail.noBalance' : 'detail.unknownRemaining'),
      legend: [],
      sayPrimary: this.t(api ? 'say.payg' : 'say.plan', { name: source.name }),
      saySecondary: this.t(api ? 'say.paygSub' : 'say.planSub'),
      facts: [
        { label: this.t('fact.billing'), value: this.t(api ? 'fact.perUse' : 'fact.subscription'), sub: this.t('fact.connected') },
        { label: this.t('fact.balance'), value: '—', sub: this.t(api ? 'fact.notProvided' : 'fact.notReadable') },
        { label: this.t('fact.inMenu'), value: this.t(hidden ? 'fact.hidden' : 'fact.shown'), sub: this.t('fact.editHint') },
        { label: this.t('fact.usage'), value: this.t('fact.counted'), sub: this.t('fact.countedSub') },
      ],
      actionLabel: this.t('action.manage'),
      action: { kind: 'open-settings' },
    };
  }

  private subscriptionDetail(source: MenubarSubscriptionInput): MenubarDetail {
    const state = this.state(source);
    const ownerName = this.sharedIdentity(source)?.ownerName;
    const custom = this.customLabel(source);
    const providerName = this.customProviderName(source);
    const title = ownerName
      ? `${ownerName} · ${source.brand}`
      : source.device && !source.shared
        ? this.who(source)
        : (custom ?? providerName ?? source.brand);
    // The detail page is about what actually limits the account, not the tube's weekly view.
    const limit = state.tightest;
    const handle = this.handle(source);
    const resets = source.resetCredits?.count ?? 0;
    // An account on another computer runs there; this computer cannot start a task on it directly.
    let actionLabel = source.family === 'bailian-personal'
      ? this.t('action.manage')
      : source.device || source.shared
      ? this.t('action.openApp')
      : this.t('action.newTask', {
          name: source.pooled ? (providerName ?? source.brand) : (custom ?? handle ?? source.brand),
        });
    let action: MenubarDetailAction = source.family === 'bailian-personal'
      ? { kind: 'open-settings' }
      : source.device || source.shared
      ? { kind: 'open-app' }
      : { kind: 'new-task', providerId: source.providerId };
    if (!limit) {
      const balances = this.validBalances(source);
      if (balances.length > 0) {
        const primary = balances[0]!;
        const updated = source.updatedAtMs ? this.t('fact.updatedAgo', { ago: this.ago(source.updatedAtMs) }) : '';
        const balanceFacts: MenubarFact[] = balances.map((row, index) => ({
          label: this.t('fact.balance'),
          value: this.currencyMoney(row.amount, row.currency, true),
          sub: index === 0 ? updated : row.currency,
        }));
        return {
          id: source.id,
          logoSvg: source.logoSvg,
          title,
          plan: source.plan ?? '',
          rings: [{ fraction: primary.amount > 0 ? 1 : 0, color: primary.amount > 0 ? 'ink' : 'error' }],
          bigValue: this.currencyMoney(primary.amount, primary.currency),
          bigUnit: null,
          bigColor: null,
          bigCompact: true,
          bigCaption: this.t('detail.balanceCaption'),
          legend: [],
          sayPrimary: this.t('say.balance'),
          saySecondary: null,
          facts: [...balanceFacts, ...this.accountFacts(source)],
          actionLabel,
          action,
        };
      }
      return {
        id: source.id,
        logoSvg: source.logoSvg,
        title,
        plan: source.plan ?? '',
        rings: [{ fraction: 0, color: 'ink3' }],
        bigValue: '—',
        bigUnit: null,
        bigColor: null,
        bigCompact: false,
        bigCaption: this.t('detail.noData'),
        legend: [],
        sayPrimary: this.t('say.noData'),
        saySecondary: this.t('say.noDataSub'),
        facts: this.accountFacts(source),
        actionLabel,
        action,
      };
    }
    const colors = FAMILY_COLORS[source.family];
    const poolGroups = groupPoolWindows(source.family, state.windows);
    if (poolGroups) {
      return this.groupedSubscriptionDetail(source, title, poolGroups, colors, resets, actionLabel, action);
    }
    const remaining = limit.remaining;
    const level = levelOf(remaining);
    const multi = state.windows.length > 1;
    const ringColor = levelColor(level) ?? colors[0]!;
    const rings = multi
      ? state.windows.map((window, index) => ({
          fraction: clamp(window.remaining / 100, 0, 1),
          color: colors[index % colors.length]!,
        }))
      : [{ fraction: clamp(remaining / 100, 0, 1), color: ringColor }];
    const limits = state.windows.filter((window) => window.window.kind !== 'scoped');
    const refreshList = limits
      .filter((window) => window.window.resetsAtMs !== null)
      .map((window) => this.t('say.windowRefresh', { window: this.windowLabel(window.window), at: this.at(window.window.resetsAtMs!) }))
      .join(this.t('headline.joiner'));
    const credits = source.credits ?? 0;
    const say = this.subscriptionSay(source, limit, this.windowLabel(limit.window), refreshList, resets);
    if (say.useResetAction) {
      actionLabel = this.t('action.useReset');
      action = { kind: 'open-settings' };
    }
    const facts: MenubarFact[] = [];
    for (const window of limits) {
      if (window.window.resetsAtMs === null) continue;
      facts.push({
        label: window.remaining <= 0 ? this.t('fact.resetsFull') : this.t('fact.windowResets', { window: this.windowLabel(window.window) }),
        value: this.at(window.window.resetsAtMs),
        sub: this.t('fact.timeLeft', { duration: this.duration(window.leftMs) }),
      });
    }
    for (const window of state.windows.filter((entry) => entry.window.kind === 'scoped')) {
      facts.push({
        label: this.windowLabel(window.window),
        value: this.t('fact.remainingPercent', { n: Math.round(window.remaining) }),
        sub: this.t('fact.perModel'),
      });
    }
    if (limit.pace !== null) {
      facts.push({
        label: this.t('fact.pace'),
        value:
          Math.abs(limit.pace) < 3
            ? this.t('fact.paceNormal')
            : limit.pace > 0
              ? this.t('fact.paceAhead', { n: Math.round(limit.pace) })
              : this.t('fact.paceReserve', { n: Math.round(-limit.pace) }),
        sub: this.t('fact.paceSub', { n: Math.round(100 - limit.expected) }),
      });
    } else if (remaining <= 0) {
      facts.push({ label: this.t('fact.pace'), value: this.t('fact.paceUsedUp'), sub: this.t('fact.paceWaiting') });
    }
    if (source.family === 'codex') {
      facts.push({
        label: this.t('fact.extraCredits'),
        value: source.creditsUnlimited ? this.t('fact.unlimited') : this.grouped(credits),
        sub: source.creditsUnlimited || credits > 0 ? this.t('fact.creditsUsedAfter') : this.t('fact.noCredits'),
      });
    }
    for (const fact of this.ungroupedCapacityFacts(source)) facts.push(fact);
    facts.push(...this.subscriptionExtraFacts(source, resets), ...this.accountFacts(source));
    return {
      id: source.id,
      logoSvg: source.logoSvg,
      title,
      plan: source.plan ?? '',
      rings,
      bigValue: String(Math.round(remaining)),
      bigUnit: '%',
      bigColor: null,
      bigCompact: multi,
      bigCaption: this.t('detail.windowLeft', { window: this.windowLabel(limit.window) }),
      legend: multi
        ? state.windows.map((window, index) => ({
            label: `${this.windowLabel(window.window)} ${Math.round(window.remaining)}%`,
            color: rings[index]?.color ?? colors[index % colors.length]!,
          }))
        : [],
      sayPrimary: say.primary,
      saySecondary: source.shared?.note ?? say.secondary,
      facts,
      actionLabel,
      action,
    };
  }

  private subscriptionSay(
    source: MenubarSubscriptionInput,
    limit: WindowState,
    limitLabel: string,
    refreshList: string,
    resets: number,
  ): { primary: string; secondary: string | null; useResetAction: boolean } {
    const remaining = limit.remaining;
    const resetAt = limit.window.resetsAtMs !== null ? this.at(limit.window.resetsAtMs) : null;
    const credits = source.credits ?? 0;
    const creditsLabel = source.creditsUnlimited ? this.t('fact.unlimited') : this.grouped(credits);
    if (remaining <= 0) {
      const primary = this.t('say.usedUp', { window: limitLabel });
      if (source.creditsUnlimited || credits > 0) {
        return {
          primary,
          secondary: resetAt
            ? this.t('say.usedUpWithCredits', { at: resetAt, credits: creditsLabel })
            : this.t('say.creditsOnly', { credits: creditsLabel }),
          useResetAction: false,
        };
      }
      if (resets > 0 && !source.device) {
        // Resets are spent from Settings, next to the account.
        return {
          primary,
          secondary: this.t('say.usedUpWithResets', { count: resets, n: resets }),
          useResetAction: true,
        };
      }
      return { primary, secondary: resetAt ? this.t('say.resetsAt', { at: resetAt }) : null, useResetAction: false };
    }
    if (limit.etaMs !== null) {
      return {
        primary: this.t('say.emptyIn', { duration: this.duration(limit.etaMs) }),
        secondary: this.t('say.beforeReset', { duration: this.duration(limit.leftMs - limit.etaMs) }),
        useResetAction: false,
      };
    }
    const secondary = refreshList ? this.t('headline.sentence', { text: refreshList }) : null;
    if (remaining >= 99.5) return { primary: this.t('say.full'), secondary, useResetAction: false };
    if (limit.pace !== null && limit.pace < -3) return { primary: this.t('say.relaxed'), secondary, useResetAction: false };
    return { primary: this.t('say.onPace'), secondary, useResetAction: false };
  }

  private subscriptionExtraFacts(source: MenubarSubscriptionInput, resets: number): MenubarFact[] {
    const facts: MenubarFact[] = [];
    if (resets > 0) {
      const expiry = source.resetCredits?.earliestExpiryMs ?? null;
      facts.push({
        label: this.t('fact.resetCredits'),
        value: this.t('fact.resetCount', { count: resets, n: resets }),
        sub: expiry !== null
          ? this.t('fact.resetExpires', { date: this.dateFormat.format(expiry) })
          : this.t('fact.resetAtLimit'),
      });
    }
    if (source.prepaidUsd !== null) {
      facts.push({ label: this.t('fact.prepaid'), value: `$${source.prepaidUsd.toFixed(2)}`, sub: this.t('fact.xaiAccount') });
    }
    for (const row of this.validBalances(source)) {
      facts.push({
        label: this.t('fact.balance'),
        value: this.currencyMoney(row.amount, row.currency, true),
        sub: source.brand,
      });
    }
    return facts;
  }

  private periodLabel(periodRaw: string): string {
    const trimmed = periodRaw.trim();
    if (/^(weekly|week|7d)$/i.test(trimmed)) return this.t('window.week');
    const hours = trimmed.match(/^(\d+)\s*h(?:ours?)?$/i);
    if (hours) return this.t('window.session', { hours: Number(hours[1]) });
    return trimmed;
  }

  private groupedFootnote(source: MenubarSubscriptionInput): string | undefined {
    const updated = source.updatedAtMs ? this.t('fact.updatedAgo', { ago: this.ago(source.updatedAtMs) }) : '';
    const shared = this.sharedIdentity(source);
    const parts: string[] = [];
    if (shared) {
      parts.push(shared.ownerName ? this.t('shared.from', { name: shared.ownerName }) : shared.label);
    } else if (source.device) {
      parts.push(this.t('fact.fromDevice', { name: source.device.name }));
    } else if (source.account) {
      parts.push(this.email(source));
    }
    if (updated) parts.push(updated);
    return parts.length > 0 ? parts.join(' · ') : undefined;
  }

  private groupedSubscriptionDetail(
    source: MenubarSubscriptionInput,
    title: string,
    poolGroups: WindowPoolGroup[],
    colors: MenubarColor[],
    resets: number,
    actionLabel: string,
    action: MenubarDetailAction,
  ): MenubarDetail {
    const extraFacts = this.subscriptionExtraFacts(source, resets);
    const builtGroups = poolGroups.map((group) => {
      const entries = group.entries;
      const groupLimit = entries.reduce((tightest, entry) =>
        entry.state.remaining < tightest.state.remaining ? entry : tightest,
      );
      const remaining = groupLimit.state.remaining;
      const level = levelOf(remaining);
      const multi = entries.length > 1;
      const rings = entries.map((entry, index) => ({
        fraction: clamp(entry.state.remaining / 100, 0, 1),
        color: levelColor(levelOf(entry.state.remaining)) ?? colors[index % colors.length]!,
      }));
      const limitPeriod = this.periodLabel(groupLimit.periodRaw);
      const refreshList = entries
        .filter((entry) => entry.state.window.resetsAtMs !== null)
        .map((entry) => this.t('say.windowRefresh', {
          window: this.periodLabel(entry.periodRaw),
          at: this.at(entry.state.window.resetsAtMs!),
        }))
        .join(this.t('headline.joiner'));
      const say = this.subscriptionSay(source, groupLimit.state, limitPeriod, refreshList, resets);
      const facts: MenubarFact[] = [];
      for (const entry of entries) {
        const shortPeriod = this.periodLabel(entry.periodRaw);
        if (entry.state.window.resetsAtMs !== null) {
          facts.push({
            label: entry.state.remaining <= 0
              ? this.t('fact.resetsFull')
              : this.t('fact.windowResets', { window: shortPeriod }),
            value: this.at(entry.state.window.resetsAtMs),
            sub: this.t('fact.timeLeft', { duration: this.duration(entry.state.leftMs) }),
          });
        } else if (entry.state.remaining >= 99.5) {
          facts.push({
            label: this.t('fact.windowResets', { window: shortPeriod }),
            value: this.t('fact.full'),
            sub: this.t('fact.notStarted'),
          });
        }
      }
      const groupCapacity = this.groupCapacityEstimate(source, group.name);
      if (groupCapacity) facts.push(this.capacityFact(groupCapacity));
      facts.push(...extraFacts);
      const built: MenubarDetailGroup = {
        id: group.id,
        label: group.name,
        value: `${Math.round(remaining)}%`,
        level,
        rings,
        bigValue: String(Math.round(remaining)),
        bigUnit: '%',
        bigColor: levelColor(level),
        bigCompact: multi,
        bigCaption: this.t('detail.windowLeft', { window: limitPeriod }),
        legend: multi
          ? entries.map((entry, index) => ({
              label: `${this.periodLabel(entry.periodRaw)} ${Math.round(entry.state.remaining)}%`,
              color: rings[index]!.color,
            }))
          : [],
        sayPrimary: say.primary,
        saySecondary: source.shared?.note ?? say.secondary,
        facts,
      };
      return { built, remaining, useResetAction: say.useResetAction };
    });

    const groups = builtGroups.map((item) => item.built);
    const defaultItem = builtGroups.reduce((tightest, item) =>
      item.remaining < tightest.remaining ? item : tightest,
    );
    const selected = defaultItem.built;
    const useReset = defaultItem.useResetAction;
    const footnote = this.groupedFootnote(source);
    return {
      id: source.id,
      logoSvg: source.logoSvg,
      title,
      plan: source.plan ?? '',
      rings: selected.rings,
      bigValue: selected.bigValue,
      bigUnit: selected.bigUnit,
      bigColor: selected.bigColor,
      bigCompact: selected.bigCompact,
      bigCaption: selected.bigCaption,
      legend: selected.legend,
      sayPrimary: selected.sayPrimary,
      saySecondary: selected.saySecondary,
      facts: selected.facts,
      groups,
      defaultGroupId: selected.id,
      ...(footnote ? { footnote } : {}),
      actionLabel: useReset ? this.t('action.useReset') : actionLabel,
      action: useReset ? { kind: 'open-settings' } : action,
    };
  }

  private accountFacts(source: MenubarSubscriptionInput): MenubarFact[] {
    const updated = source.updatedAtMs ? this.t('fact.updatedAgo', { ago: this.ago(source.updatedAtMs) }) : '';
    const facts: MenubarFact[] = [];
    const shared = this.sharedIdentity(source);
    if (shared) facts.push({ label: shared.ownerName
      ? this.t('shared.from', { name: shared.ownerName }) : shared.label, value: updated, sub: '' });
    if (source.device) facts.push({ label: this.t('fact.device'), value: source.device.name, sub: this.t('fact.deviceSub') });
    if (source.account) facts.push({ label: this.t('fact.account'), value: this.email(source), sub: updated });
    else if (source.device) facts[0] = { ...facts[0]!, sub: updated || this.t('fact.deviceSub') };
    return facts;
  }

  // ── Tasks ─────────────────────────────────────────────────────────────────

  private tasks(): { summary: string; tasks: MenubarTask[] } {
    const sorted = [...this.input.tasks].sort((a, b) => b.tokensToday - a.tokensToday || b.valueToday - a.valueToday);
    const running = sorted.filter((task) => task.running).length;
    const count = sorted.length;
    const base = this.t('tasks.today', { count, n: count });
    const summary = running ? this.t('tasks.withRunning', { base, count: running, n: running }) : base;
    return {
      summary: count ? summary : '',
      tasks: sorted.map((task) => {
        const metaParts = [task.harness === 'acp' ? this.harnessName(task.harness, task.engineName) : '', task.model];
        if (task.contextPercent !== null) metaParts.push(this.t('tasks.context', { n: Math.round(task.contextPercent) }));
        return {
          sessionId: task.sessionId,
          title: this.input.settings.privacy ? this.t('tasks.private', { harness: this.harnessName(task.harness, task.engineName) }) : task.title,
          harness: task.harness,
          logoSvg: task.logoSvg ?? (isAntigravityProviderId(task.providerId) ? ANTIGRAVITY_LOGO : this.input.harnessLogos[task.harness]),
          value: task.valueToday,
          tokens: task.tokensToday,
          running: task.running,
          startedAtMs: task.running ? task.startedAtMs ?? task.lastActiveAtMs : null,
          idleStatus: this.ago(task.lastActiveAtMs),
          meta: metaParts.filter(Boolean).join(' · '),
        };
      }),
    };
  }

  private harnessName(harness: MenubarHarness, engineName?: string): string {
    if (harness === 'acp') {
      return engineName || this.t('harness.acp');
    }
    return this.t(`harness.${harness}`);
  }

  private displayCurrency(): 'USD' | 'CNY' {
    return this.input.usage.scopes.local.currency ?? (this.input.moneySymbol === '¥' ? 'CNY' : 'USD');
  }

  private ungroupedCapacityFacts(source: MenubarSubscriptionInput): MenubarFact[] {
    if (source.device || source.shared || !source.capacity?.length) return [];
    if (source.capacity.length >= 2) {
      return source.capacity.map((estimate) => this.capacityFact(estimate, estimate.poolLabel));
    }
    const primary = source.capacity.find((item) => item.poolKey === 'weekly') ?? source.capacity[0];
    return primary ? [this.capacityFact(primary)] : [];
  }

  private groupCapacityEstimate(source: MenubarSubscriptionInput, groupName: string): SubscriptionCapacityEstimate | null {
    if (source.device || source.shared || !source.capacity?.length) return null;
    const expectedKey = capacityGroupPoolKey(groupName);
    const lowerName = groupName.trim().toLowerCase();
    return (
      source.capacity.find((item) => item.poolKey === expectedKey) ??
      source.capacity.find((item) => item.poolLabel?.trim().toLowerCase() === lowerName) ??
      null
    );
  }

  private capacityFactLabelKey(windowMinutes: number): string {
    if (windowMinutes >= 28 * 1440) return 'fact.monthlyCapacity';
    if (windowMinutes >= 6 * 1440 && windowMinutes <= 8 * 1440) return 'fact.weeklyCapacity';
    return 'fact.windowCapacity';
  }

  private capacityFact(estimate: SubscriptionCapacityEstimate, poolPrefix?: string): MenubarFact {
    const baseLabel = this.t(this.capacityFactLabelKey(estimate.windowMinutes));
    const label = poolPrefix?.trim() ? `${poolPrefix.trim()} · ${baseLabel}` : baseLabel;
    const currency = this.displayCurrency();
    if (estimate.status === 'ready' && estimate.fullUsd !== null) {
      const fullText = formatCapacityMoney(estimate.fullUsd, currency, this.input.locale);
      const remainingText =
        estimate.remainingUsd !== null
          ? formatCapacityMoney(estimate.remainingUsd, currency, this.input.locale)
          : null;
      const tokensText =
        estimate.fullTokens !== null ? formatCapacityTokens(estimate.fullTokens) : null;
      const sub =
        remainingText && tokensText
          ? this.t('fact.capacitySub', { remaining: remainingText, tokens: tokensText })
          : tokensText
            ? this.t('fact.capacityTokensOnly', { tokens: tokensText })
            : remainingText
              ? this.t('fact.capacityLeftOnly', { remaining: remainingText })
              : this.t('fact.capacityLocalOnly');
      const detail =
        estimate.cacheReadRatio !== null
          ? this.t('fact.capacityDetailCache', {
              samples: estimate.sampleCount,
              delta: Math.round(estimate.observedDeltaPercent),
              cache: Math.round(estimate.cacheReadRatio * 100),
            })
          : this.t('fact.capacityDetail', {
              samples: estimate.sampleCount,
              delta: Math.round(estimate.observedDeltaPercent),
            });
      return { label, value: fullText, sub, detail };
    }
    const current = Math.round(estimate.observedDeltaPercent);
    return {
      label,
      value: this.t('fact.estimating'),
      sub:
        current > 0
          ? this.t('fact.capacityWarmingProgress', { current, target: estimate.requiredDeltaPercent })
          : this.t('fact.capacityWarmingEmpty'),
      detail: this.t('fact.capacityWarmingDetail', { target: estimate.requiredDeltaPercent }),
    };
  }

  private planCapacities(): MenubarPlanCapacity[] {
    const currency = this.displayCurrency();
    const localSubs = this.visible.filter(
      (source): source is MenubarSubscriptionInput =>
        source.kind === 'subscription' && !source.device && !source.shared && !!source.capacity?.length,
    );
    const titleFor = (source: MenubarSubscriptionInput): string =>
      this.customLabel(source) ?? this.customProviderName(source) ?? source.brand;
    const titleCounts = new Map<string, number>();
    for (const source of localSubs) {
      const title = titleFor(source);
      titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
    }
    const rows: Array<{ row: MenubarPlanCapacity; observedDelta: number }> = [];
    for (const source of localSubs) {
      const multi = source.capacity!.length >= 2;
      const baseTitle = titleFor(source);
      const duplicateTitle = (titleCounts.get(baseTitle) ?? 0) > 1;
      const accountHandle = duplicateTitle ? this.handle(source) : null;
      const color = FAMILY_COLORS[source.family][0] ?? 'fill';
      for (const est of source.capacity!) {
        const name = multi && est.poolLabel ? `${baseTitle} · ${est.poolLabel}` : baseTitle;
        const subtitleParts = [
          source.plan?.trim() || null,
          accountHandle,
          !multi && !source.plan?.trim() ? (est.poolLabel?.trim() || null) : null,
        ].filter((part): part is string => Boolean(part));
        const subtitle = subtitleParts.join(' · ');
        const remainingPct = est.remainingPercent ?? this.remaining(source) ?? 0;
        const remainingFraction = clamp(remainingPct / 100, 0, 1);
        if (est.status === 'ready' && est.fullUsd !== null) {
          const fullValue = capacityAmountInCurrency(est.fullUsd, currency);
          const remainingValue =
            est.remainingUsd !== null
              ? capacityAmountInCurrency(est.remainingUsd, currency)
              : fullValue * remainingFraction;
          const remainingText = formatCapacityMoney(
            est.remainingUsd ?? est.fullUsd * remainingFraction,
            currency,
            this.input.locale,
          );
          const tokensText = est.fullTokens !== null ? formatCapacityTokens(est.fullTokens) : null;
          const meta = tokensText
            ? this.t('plans.meta', {
                remaining: remainingText,
                tokens: tokensText,
                percent: Math.round(remainingPct),
              })
            : this.t('plans.metaNoTokens', {
                remaining: remainingText,
                percent: Math.round(remainingPct),
              });
          rows.push({
            observedDelta: est.observedDeltaPercent,
            row: {
              id: `${source.id}:${est.poolKey}`,
              sourceId: source.id,
              name,
              subtitle,
              logoSvg: source.logoSvg,
              color,
              ready: true,
              fullValue,
              remainingValue,
              valueLabel: formatCapacityMoney(est.fullUsd, currency, this.input.locale),
              meta,
              remainingFraction,
            },
          });
        } else {
          const current = Math.round(est.observedDeltaPercent);
          rows.push({
            observedDelta: est.observedDeltaPercent,
            row: {
              id: `${source.id}:${est.poolKey}`,
              sourceId: source.id,
              name,
              subtitle,
              logoSvg: source.logoSvg,
              color,
              ready: false,
              fullValue: 0,
              remainingValue: 0,
              valueLabel: this.t('fact.estimating'),
              meta:
                current > 0
                  ? this.t('fact.capacityWarmingProgress', { current, target: est.requiredDeltaPercent })
                  : this.t('fact.capacityWarmingEmpty'),
              remainingFraction,
            },
          });
        }
      }
    }
    rows.sort((a, b) => {
      if (a.row.ready !== b.row.ready) return a.row.ready ? -1 : 1;
      if (a.row.ready && b.row.ready) return b.row.fullValue - a.row.fullValue;
      return b.observedDelta - a.observedDelta;
    });
    return rows.map((entry) => entry.row);
  }

  // ── Usage ─────────────────────────────────────────────────────────────────

  private usage(): MenubarUsage {
    const scopes = {} as Record<MenubarUsageScope, MenubarUsageScopeData>;
    const tokenUnit = this.input.uiStrings.tokenUnit || 'tokens';
    const dailyAverage = this.input.uiStrings.dailyAverage || 'Daily avg';
    for (const scope of ['local', 'all'] as const) {
      const data = this.input.usage.scopes[scope];
      const amount = (value: number | undefined) => value === undefined ? '—'
        : this.exactMoney(value, data.currency ?? (this.input.moneySymbol === '¥' ? 'CNY' : 'USD'));
      const monthDays = data.daily.slice(-30);
      const monthTokens = monthDays.reduce((sum, day) => sum + day.tokens.reduce((a, b) => a + b, 0), 0);
      const summary = [`${this.tokens(monthTokens)} ${tokenUnit}`];
      if (data.monthAmounts && data.monthAmounts.recorded > 0) {
        summary.push(this.t('usage.recordedSpend', { amount: amount(data.monthAmounts.recorded) }));
      } else if (monthTokens > 0) {
        summary.push(`${dailyAverage} ${this.tokens(monthTokens / Math.max(1, monthDays.length))} ${tokenUnit}`);
      }
      scopes[scope] = {
        daily: data.daily, models: data.models, note: this.usageNote(scope, data.devices),
        ...(data.breakdowns ? { breakdowns: this.usageBreakdowns(data.breakdowns) } : {}),
        monthSummary: summary,
        monthLine: summary.join(' · '),
      };
    }
    const plans = this.planCapacities();
    return {
      days: this.input.usage.days,
      scopes,
      ...(plans.length > 0 ? { plans } : {}),
    };
  }

  private usageBreakdowns(input: NonNullable<MenubarUsageScopeInput['breakdowns']>): NonNullable<MenubarUsageScopeData['breakdowns']> {
    const name = (id: string): string => {
      if (id === 'other') return this.t('ui.other');
      if (id === 'auxiliary') return this.input.uiStrings['harness.auxiliary'] || this.t('ui.other');
      if (id === 'claude-code' || id === 'codex' || id === 'pi') return this.harnessName(id);
      // A plugin engine whose name neither its usage nor this computer knows.
      return this.harnessName('acp');
    };
    const map = (windows: Record<MenubarUsageWindow, MenubarUsageBreakdownInput>) => Object.fromEntries(
      Object.entries(windows).map(([window, breakdown]) => [window, {
        slices: breakdown.slices.map((slice) => ({ ...slice, name: slice.name || name(slice.id) })),
        tokens: breakdown.tokens,
      }]),
    ) as Record<MenubarUsageWindow, MenubarUsageBreakdown>;
    return { models: map(input.models), engines: map(input.engines) };
  }

  private usageNote(scope: MenubarUsageScope, devices: MenubarUsageDeviceInput[]): string {
    const lines: string[] = [];
    if (scope === 'all' && devices.length > 1) {
      const list = devices
        .map((device) =>
          device.isSelf
            ? this.t('usage.deviceSelf', { name: device.name })
            : device.syncedAtMs
              ? this.t('usage.deviceSynced', { name: device.name, date: this.dateFormat.format(device.syncedAtMs) })
              : this.t('usage.deviceNotSynced', { name: device.name }),
        )
        .join(this.t('usage.deviceJoiner'));
      lines.push(this.t('usage.allDevices', { list }));
    }
    return lines.join('\n');
  }

  // ── Manage & status ───────────────────────────────────────────────────────

  private manage(): MenubarManageRow[] {
    return this.ordered.map((source) => ({
      id: source.id,
      logoSvg: source.logoSvg,
      title: this.sourceTitle(source),
      subtitle: this.manageSubtitle(source),
      value: this.manageValue(source),
      hidden: this.isHidden(source),
    }));
  }

  private manageSubtitle(source: MenubarSourceInput): string {
    if (source.kind === 'balance') return this.t(source.quota ? 'manage.quota' : 'manage.balance');
    if (source.kind === 'payg') return this.t(source.billing === 'api' ? 'manage.payg' : 'manage.plan');
    const plan = source.plan ? ` · ${source.plan}` : '';
    const windows = source.windows
      .filter((window) => window.kind !== 'scoped')
      .map((window) => this.windowLabel(window))
      .join(' + ');
    const subtitle = source.family === 'codex'
      ? `Codex${plan}`
      : !windows && this.primaryBalance(source)
        ? this.t('manage.balance')
        : this.t('manage.subscription', { plan: source.plan ?? source.brand, windows: windows || '—' });
    return source.device ? this.t('manage.onDevice', { name: source.device.name, subtitle }) : subtitle;
  }

  private manageValue(source: MenubarSourceInput): string {
    if (source.kind === 'balance') return this.balanceMoney(source.available, source.currency);
    if (source.kind === 'payg') return '—';
    const remaining = this.remaining(source);
    if (remaining === null) {
      const balance = this.primaryBalance(source);
      return balance ? this.currencyMoney(balance.amount, balance.currency) : '—';
    }
    if (remaining <= 0 && (source.creditsUnlimited || (source.credits ?? 0) > 0)) return this.t('cell.credits');
    return `${Math.round(remaining)}%`;
  }

  private taskMoneySymbol(): string {
    const currency = this.input.usage.scopes.local.currency;
    return currency ? (currency === 'CNY' ? '¥' : '$') : this.input.moneySymbol;
  }

  private statusTexts(): Record<MenubarStatusTextMode, string | null> {
    const tightest = this.tightest();
    const hasSubscriptions = this.actionableSubscriptions().some((source) => this.usableRemaining(source) !== null);
    const scope = this.input.usage.scopes[this.input.settings.scope];
    const today = scope.daily[scope.daily.length - 1];
    const running = this.input.tasks.filter((task) => task.running);
    return {
      icon: null,
      lowest: tightest ? `${Math.round(this.remaining(tightest) ?? 0)}%` : hasSubscriptions ? '0%' : null,
      today: today ? this.tokens(today.tokens.reduce((sum, value) => sum + value, 0)) : null,
      task: running.length ? this.tokens(running.reduce((sum, task) => sum + task.tokensToday, 0)) : null,
    };
  }

  build(): MenubarView {
    const headline = this.headline();
    const tasks = this.tasks();
    const sources = this.cells();
    const sourceGroups = this.pool(sources);
    return {
      locale: this.input.locale,
      moneySymbol: this.input.moneySymbol,
      taskMoneySymbol: this.taskMoneySymbol(),
      strings: this.input.uiStrings,
      statusTextByMode: this.input.gate ? { icon: null, lowest: null, today: null, task: null } : this.statusTexts(),
      updatedAtMs: this.input.updatedAtMs,
      headlinePrimary: headline.primary,
      headlineSecondary: headline.secondary,
      headlineAlert: headline.alert,
      sources,
      ...(this.input.gate ? {} : { quotaVerdict: this.quotaVerdict(sources) }),
      ...(sourceGroups.length ? { sourceGroups } : {}),
      details: this.details(),
      taskSummary: tasks.summary,
      tasks: tasks.tasks,
      usage: this.usage(),
      manage: this.manage(),
      settings: this.input.settings,
      ...(this.input.gate ? { gate: this.input.gate } : {}),
    };
  }

  /** Every visible source that can still be used is near empty (or already used up). */
  lowOnEverything(): boolean {
    const counted = this.visible.filter((source) => source.kind !== 'payg');
    if (counted.length === 0) return false;
    let known = 0;
    for (const source of counted) {
      if (source.kind === 'balance') {
        known += 1;
        const days = source.burnPerDay && source.burnPerDay > 0 ? source.available / source.burnPerDay : null;
        if (source.available > 0 && (days === null || days > 1)) return false;
        continue;
      }
      if (source.kind !== 'subscription' || source.family === 'bailian-personal') continue;
      const remaining = this.usableRemaining(source);
      if (remaining === null) {
        if (!source.lastSeenAtMs) {
          const balance = this.primaryBalance(source);
          if (balance) {
            known += 1;
            if (balance.amount > 0) return false;
          }
        }
        continue;
      }
      known += 1;
      if (remaining > QUOTA_CRIT_REMAINING_PERCENT) return false;
    }
    return known > 0;
  }
}

export function buildMenubarView(input: MenubarBuildInput): MenubarView {
  return new Builder(input).build();
}

/** Whether to raise the "running low everywhere" notification for this snapshot. */
export function isLowOnEverything(input: MenubarBuildInput): boolean {
  return new Builder(input).lowOnEverything();
}

/**
 * Merges per-harness model rows into the menu's top models list: token leaders first, then
 * money leaders, so token-first views show the busiest models while retaining money-only items.
 */
export interface MenubarModelUsageInput extends MenubarModelUsage {
  modelKey?: string;
  providerId?: string;
}

export function topModels(rows: readonly MenubarModelUsageInput[], limit = 8): MenubarModelUsage[] {
  const merged = new Map<string, MenubarModelUsage>();
  for (const row of rows) {
    const key = JSON.stringify([usageEngineKey(row.harness, row.providerId), row.modelKey ?? row.name]);
    const existing = merged.get(key);
    if (existing) {
      existing.money += row.money;
      existing.tokens += row.tokens;
    } else {
      const { modelKey: _modelKey, providerId: _providerId, ...display } = row;
      merged.set(key, display);
    }
  }
  const used = [...merged.values()].filter((row) => row.money > 0 || row.tokens > 0);
  const byTokens = [...used].sort((a, b) => b.tokens - a.tokens || b.money - a.money).slice(0, limit);
  const byMoney = [...used].sort((a, b) => b.money - a.money || b.tokens - a.tokens).slice(0, limit);
  return [...byTokens, ...byMoney.filter((row) => !byTokens.includes(row))];
}

export { HARNESS_ORDER as MENUBAR_HARNESS_ORDER };
