/**
 * macOS menu bar quota panel: settings and the view model main sends to the native helper.
 *
 * Main owns every product decision and sentence (it reads usage, applies the user's
 * order/visibility and localizes). The Swift helper only renders, animates and formats the
 * few values that change while the panel stays open (relative "updated" time, a running
 * task's clock, chart scrub readouts).
 */

export const MENUBAR_STATUS_TEXT_MODES = ['icon', 'lowest', 'today', 'task'] as const;
export type MenubarStatusTextMode = (typeof MENUBAR_STATUS_TEXT_MODES)[number];

export const MENUBAR_USAGE_SCOPES = ['local', 'all'] as const;
export type MenubarUsageScope = (typeof MENUBAR_USAGE_SCOPES)[number];

/** Effective menu bar settings. Persisted as overrides only; absent keys use the defaults. */
export interface MenubarSettings {
  enabled: boolean;
  /** Source ids in the user's order. Unknown ids are kept so a reconnect restores the slot. */
  order: string[];
  /** Source ids the user turned off. Pay-as-you-go connections start hidden. */
  hidden: string[];
  /** Source ids the user turned back on after being hidden by default. */
  shown: string[];
  statusText: MenubarStatusTextMode;
  lowAlert: boolean;
  privacy: boolean;
  scope: MenubarUsageScope;
  currency?: 'USD' | 'CNY' | 'auto';
  /** Quota scope the user last chose in the panel; absent follows `MenubarRouting.defaultScope`. */
  routingScope?: MenubarRoutingScopeId;
}

export const DEFAULT_MENUBAR_SETTINGS: MenubarSettings = {
  enabled: true,
  order: [],
  hidden: [],
  shown: [],
  statusText: 'icon',
  lowAlert: true,
  privacy: false,
  scope: 'all',
  currency: 'auto',
};

export type MenubarSettingsPatch = Partial<MenubarSettings>;

/** Semantic colors. The helper maps them to dynamic NSColors for Light and Dark. */
export type MenubarColor =
  | 'ink'
  | 'ink2'
  | 'ink3'
  | 'fill'
  | 'fill2'
  | 'fill3'
  | 'warn'
  | 'error'
  | 'claude'
  | 'claude2'
  | 'claude3'
  | 'codex'
  | 'codex2'
  | 'pi'
  | 'acp'
  /** Usage chart categories (`--usage-model-1` … `--usage-model-5`). */
  | 'model1'
  | 'model2'
  | 'model3'
  | 'model4'
  | 'model5';

export type MenubarLevel = 'normal' | 'warn' | 'error';

export type MenubarSourceKind = 'subscription' | 'balance' | 'payg';

export interface MenubarSourceCell {
  id: string;
  kind: MenubarSourceKind;
  /** Complete monochrome SVG, rendered as a template image. */
  logoSvg: string;
  /** Account or brand label under the tube (already masked in privacy mode). */
  name: string;
  /** Number above the tube; null shows `valueLabel` instead (credits, pay-as-you-go). */
  value: string | null;
  valueUnit: string | null;
  valueLabel: string | null;
  level: MenubarLevel;
  /** Liquid height 0...1 (immediately usable right now); null draws the dashed empty tube for pay-as-you-go. */
  fill: number | null;
  /** Optional upper recovery waterline 0...1: projected usable level right after `when` (`resetsAtMs`) — covers both 5h unlocks and cycle refills. */
  cycleFill?: number | null;
  /** Diagonal hatch: the window is used up but extra credits keep the account working. */
  reserve: boolean;
  /**
   * The source with the most room left. The Windows card outlines its tube; the Mac panel singles
   * none out (owner decision, 2026-12-05), so cells of the routing tree always carry `false`.
   */
  emphasized: boolean;
  /** A running task on this computer is drawing on this source; its liquid ripples. */
  active: boolean;
  when: string;
  whenLevel: MenubarLevel;
  /** Reset of the window the tube shows; consumers that outlive the build keep `when` current. */
  resetsAtMs?: number | null;
  /** The reading is the last one from a computer that cannot be reached now; `when` says its age. */
  stale?: boolean;
  /**
   * A long window will reset with quota unused at the current pace: that quota is free to use.
   * `whenLevel` is then 'warn' or 'error' (kept for older readers); every renderer paints the time
   * in the one "use freely" teal, never yellow or red (owner decision 2026-12-05).
   */
  unusedAtReset?: boolean;
  /** Colored and still counted on: read from a reachable computer, not kept working by credits or a balance. */
  low?: boolean;
  /** `MenubarSourceGroup.id` when the All models rows pool this account into its provider's row. */
  groupId?: string;
  /**
   * Pool-total expiring-unused percent (0–100, `summarizePoolExpiring`) for merged/route nodes,
   * or the account's own expiring remaining percent on individual leaf tubes; drawn as the small
   * teal pie beside the teal countdown time (matching the model picker).
   */
  expiringPercent?: number;
  /**
   * Number of unique measured subscription accounts behind this tube when greater than one; scales
   * tube width to convey quota volume and shows a subtle `×N` mark beside the logo.
   */
  accountCount?: number;
  accessibilityLabel: string;
}

/**
 * What needs the user among the tubes on screen, shown as a pill at the right of the quota header
 * beside the expiring pill (owner decision 2026-12-04, folding in the 2026-12-02 verdict line). Only
 * states that ask for action exist; when every tube has room there is no alert.
 */
export interface MenubarQuotaAlert {
  /** `error` when everything on screen or every subscription is used up. */
  level: Exclude<MenubarLevel, 'normal'>;
  /** Compact pill text ("余量都用完了", "订阅都用完了"). */
  badge: string;
  /** Full sentence for the tooltip and VoiceOver: when quota is back, or that balance still works. */
  detail: string;
}

/**
 * The one line above the All models rows (restored 2026-12-06 from the 2026-12-02 account-row
 * design): whether anything needs the user, before any numbers. Only that tab shows it.
 */
export interface MenubarQuotaVerdict {
  text: string;
  /** `normal` reads as a quiet all-clear; `warn` and `error` get the colored dot. */
  level: MenubarLevel;
  /** What still works or when quota is back, when subscriptions are used up. */
  detail: string | null;
  /** "11 accounts", beside a verdict that does not already say how many there are. */
  count: string | null;
}

/** A provider whose accounts share one row in the All models list once the list gets long. */
export interface MenubarSourceGroup {
  id: string;
  logoSvg: string;
  /** Brand: Claude, Codex. */
  name: string;
  /** The members' average level, for the one bar that stands in for a bar each past ten accounts. */
  fill: number;
  cycleFill?: number;
  level: MenubarLevel;
  /** Replaces the list of low accounts when too many are low to list each. */
  summary: { text: string; when: string; level: MenubarLevel } | null;
  accessibilityLabel: string;
}

export interface MenubarRing {
  /** 0...1 remaining. */
  fraction: number;
  color: MenubarColor;
}

export interface MenubarFact {
  label: string;
  value: string;
  sub: string;
  /** Optional click-to-expand provenance or calibration note. Older helpers omit/ignore it. */
  detail?: string;
}

export type MenubarDetailAction =
  | { kind: 'new-task'; providerId: string }
  | { kind: 'open-billing' }
  | { kind: 'open-settings' }
  | { kind: 'open-app' }
  | { kind: 'none' };

export interface MenubarDetailGroup {
  id: string;
  /** Short model-pool label shown on the segmented switcher (e.g. "Gemini", "Claude & GPT"). */
  label: string;
  /** Tightest remaining percentage shown beside the label (e.g. "92%"). */
  value: string;
  level: MenubarLevel;
  rings: MenubarRing[];
  bigValue: string;
  bigUnit: string | null;
  bigColor: MenubarColor | null;
  bigCompact: boolean;
  bigCaption: string;
  legend: { label: string; color: MenubarColor }[];
  sayPrimary: string;
  saySecondary: string | null;
  /**
   * Share of the long window left when it will reset with quota unused: the sentence is then the
   * use-freely invitation and leads with the same pie as the pill. Older helpers ignore it.
   */
  expiringPercent?: number;
  facts: MenubarFact[];
}

export interface MenubarDetail {
  id: string;
  logoSvg: string;
  title: string;
  plan: string;
  rings: MenubarRing[];
  bigValue: string;
  bigUnit: string | null;
  bigColor: MenubarColor | null;
  /** Smaller numerals for multi-ring and balance details. */
  bigCompact: boolean;
  bigCaption: string;
  legend: { label: string; color: MenubarColor }[];
  sayPrimary: string;
  saySecondary: string | null;
  /**
   * Share of the long window left when it will reset with quota unused: the sentence is then the
   * use-freely invitation and leads with the same pie as the pill. Older helpers ignore it.
   */
  expiringPercent?: number;
  facts: MenubarFact[];
  /** Present when windows split into 2+ model pools; top-level fields mirror the default group. */
  groups?: MenubarDetailGroup[];
  /** Group selected initially (the tightest pool). */
  defaultGroupId?: string;
  /** Compact device / freshness line placed below the cards on grouped details. */
  footnote?: string;
  actionLabel: string;
  action: MenubarDetailAction;
}

export interface MenubarTask {
  sessionId: string;
  title: string;
  harness: 'claude-code' | 'codex' | 'pi' | 'acp';
  logoSvg: string;
  /** Estimated value today, in the ledger currency. */
  value: number;
  tokens: number;
  running: boolean;
  /** Present while running; the helper ticks the clock. */
  startedAtMs: number | null;
  /** Shown instead of the clock when not running ("5 分钟前"). */
  idleStatus: string;
  /** "GPT-6 Astra · 299M · 上下文 85%"; the helper prefixes the status. */
  meta: string;
}

export interface MenubarModelUsage {
  engineName?: string;
  name: string;
  harness: MenubarTask['harness'];
  money: number;
  tokens: number;
}

export type MenubarUsageWindow = '7' | '30' | '90';
/** The usage chart's two tabs: which models used the tokens, and which engines ran them. */
export type MenubarUsageLens = 'models' | 'engines';

/** One stacked layer of the usage chart and its legend entry. */
export interface MenubarUsageSlice {
  /** Stable within a scope: `model:<id>`, `engine:<providerId>`, a built-in harness, `acp`, `auxiliary` or `other`. */
  id: string;
  name: string;
  color: MenubarColor;
}

/** Tokens of one 7/30/90-day window, split into slices. */
export interface MenubarUsageBreakdown {
  /** Bottom to top in the chart; the legend lists them in the same order. */
  slices: MenubarUsageSlice[];
  /** One row per day of the window, oldest first; each row has one value per slice. */
  tokens: number[][];
}

/** Live task/companion projection, independent of today's local usage ranking. */
/** One of the account's devices, as the panel lists it. */
export interface MenubarDevice {
  id: string;
  /** Display name; under Hide personal information, a generic one ("Computer", "Phone"). */
  name: string;
  /** Picks the generic symbol drawn when the device has no `icon`. */
  kind: 'computer' | 'laptop' | 'phone' | 'tablet';
  /**
   * Key into `MenubarView.deviceIcons`: the icon Cindy shows for this device everywhere else (the
   * user's own choice, the Cindy mark for official cloud hosts, the recognised model or distribution,
   * else the system's mark). Absent when none is known; the panel draws the kind's symbol.
   */
  icon?: string;
  /** Operating system family shown beside the state ("macOS", "Windows"); empty when unknown. */
  system: string;
  online: boolean;
  busy: boolean;
  isSelf: boolean;
  /** Connected to this computer and controlling it now (the same set as the menu bar dot). */
  controlling: boolean;
  /** When the directory last saw it; the panel phrases it relative to now for offline devices. */
  lastSeenAtMs: number | null;
}

export interface MenubarActivity {
  sessionId: string;
  title: string;
  logoSvg: string;
  companion: boolean;
  attention: boolean;
  phase: 'running' | 'needs-interaction' | 'completed' | 'error';
  preview: string;
  status: string;
  startedAtMs: number | null;
  lastActivityAtMs: number;
}

export interface MenubarUsageScopeData {
  /** The two month amounts on one line, for the macOS panel's spend row. */
  monthLine?: string;
  monthSummary?: string[];
  /** One entry per day, oldest first, aligned with `MenubarUsage.days`. */
  daily: {
    /** Subscription-equivalent value by harness: claude-code, codex, pi. */
    money: [number, number, number];
    acpEstimate?: number;
    acpMissingPrice?: boolean;
    /** Actually paid (API) part of `money`, summed across harnesses. */
    paid: number;
    tokens: [number, number, number, ...number[]];
  }[];
  /**
   * Model totals for the last 7, 30 and 90 days, by engine. The usage page stopped listing them on
   * 2026-12-05 (the chart's Models tab shows models); kept so the helper's decoder stays compatible.
   */
  models: { '7': MenubarModelUsage[]; '30': MenubarModelUsage[]; '90': MenubarModelUsage[] };
  /** Chart split per tab and window. Absent from older main processes: renderers fall back to `daily` by harness. */
  breakdowns?: Record<MenubarUsageLens, Record<MenubarUsageWindow, MenubarUsageBreakdown>>;
  /** The value note under the usage page: one line saying what the total is, never a list. */
  note: string;
  /**
   * Which devices "All devices" covers and how fresh each one's data is. Only for the all-devices
   * scope with more than one device, and shown as the tooltip of the scope caption, not on the page
   * (owner decision, 2026-12-05).
   */
  devicesNote?: string;
}

export interface MenubarPlanCapacity {
  /** Stable key (`<sourceId>:<poolKey>`). */
  id: string;
  /** Source id in `MenubarView.details`, so selecting a row can open its detail page. */
  sourceId: string;
  /** Plan / pool display name (already privacy-masked). */
  name: string;
  /** Secondary plan or pool tag (e.g. "Max", "Pro", "Gemini"). */
  subtitle: string;
  logoSvg: string;
  color: MenubarColor;
  /** True when enough local delta samples exist; false while still warming up. */
  ready: boolean;
  /** Full window value in display currency (0 when warming), used for relative bar scaling. */
  fullValue: number;
  /** Remaining window value in display currency (0 when warming). */
  remainingValue: number;
  /** Formatted full-window value label (e.g. "~$220" or localized "Estimating"). */
  valueLabel: string;
  /** Secondary line (e.g. "~$110 left · ~42M tok · 50%" or warming progress). */
  meta: string;
  /** Remaining fraction 0...1 of the capacity window. */
  remainingFraction: number;
}

export interface MenubarUsage {
  /** ISO dates (YYYY-MM-DD), oldest first, ending today. */
  days: string[];
  scopes: Record<MenubarUsageScope, MenubarUsageScopeData>;
  /** Local subscription/pool weekly capacity rankings for the Plans tab. Older helpers ignore it. */
  plans?: MenubarPlanCapacity[];
}

export interface MenubarManageRow {
  id: string;
  logoSvg: string;
  title: string;
  subtitle: string;
  value: string;
  hidden: boolean;
}

/**
 * Smart-routing view of the quota area (owner request, 2026-12-03): merged providers and custom
 * routes drawn as a tree the panel walks one layer at a time. Main decides every number and
 * sentence; the helper only keeps which scope and path the user is looking at.
 */
export type MenubarRoutingScopeId = 'merged' | 'routes' | 'accounts' | 'all';
/** `all` is the All models tab: `MenubarView.sources` as account rows, not a scope of the tree. */
export const MENUBAR_ROUTING_SCOPES: readonly MenubarRoutingScopeId[] = ['merged', 'routes', 'accounts', 'all'];

export interface MenubarExpiringItem {
  /** Stable deduplicated key (account source id). */
  id: string;
  /** Leaf tube cell shown when inspecting expiring quotas (value, fill, level, yellow pie + countdown). */
  cell: MenubarSourceCell;
  /** Provider + account label ("Antigravity · sub1", "Codex · dash") so cross-provider items stay unmistakable. */
  title: string;
  /** Optional model/pool or plan context ("Claude & GPT", "Pro") shown in compact rows and tooltips. */
  subtitle?: string;
  /** Account detail page id (`MenubarView.details[detailId]`). */
  detailId: string;
  /** Optional model-pool id inside `MenubarDetail.groups` so opening the detail lands on the expiring pool. */
  detailGroupId?: string;
  /** Reset timestamp (ms) used to sort soonest-expiring first. */
  resetsAtMs: number;
}

export interface MenubarRouteNode {
  id: string;
  /** How the node draws: one tube, whatever it stands for; `cell.id` equals `id`. */
  cell: MenubarSourceCell;
  /** Name in the path above the tubes. */
  title: string;
  /** What the layer below holds ("3 个账号"); empty for a leaf. */
  subtitle: string;
  /** Headline while this node's children are on screen. */
  headlinePrimary: string;
  headlineSecondary: string | null;
  headlineAlert: boolean;
  /** Average remaining percent (0–100) of expiring-unused quota(s) for the headline pie mark. */
  headlineExpiringPercent?: number;
  /** Compact inline pill label ("1 份尽情用", "1 to use freely") for the top bar; absent when nothing is expiring. */
  headlineExpiringBadge?: string;
  /** Deduplicated expiring accounts inside this node, sorted soonest-expiring first. */
  expiringItems?: MenubarExpiringItem[];
  /** Judged on this node's children, the tubes on screen once it is opened. */
  quotaAlert?: MenubarQuotaAlert;
  /** Next layer, in display order; empty for a leaf. */
  childIds: string[];
  /** Leaf: the account detail to open (a key of `MenubarView.details`). */
  detailId?: string;
  detailGroupId?: string;
}

export interface MenubarRoutingScope {
  id: MenubarRoutingScopeId;
  label: string;
  headlinePrimary: string;
  headlineSecondary: string | null;
  headlineAlert: boolean;
  /** Average remaining percent (0–100) of expiring-unused quota(s) for the headline pie mark. */
  headlineExpiringPercent?: number;
  /** Compact inline pill label ("1 份尽情用", "1 to use freely") for the top bar; absent when nothing is expiring. */
  headlineExpiringBadge?: string;
  /** Deduplicated expiring accounts inside this scope, sorted soonest-expiring first. */
  expiringItems?: MenubarExpiringItem[];
  /** Judged on the scope's top tubes: a merged provider or a route as a whole, not one of its accounts. */
  quotaAlert?: MenubarQuotaAlert;
  /** Top layer, in display order. */
  nodeIds: string[];
}

export interface MenubarRouting {
  /** Scope a freshly opened panel shows: the first scope, or the tab the user last picked. */
  defaultScope: MenubarRoutingScopeId;
  /** One or two scopes; the switch appears only with two (or with `allModels`). */
  scopes: MenubarRoutingScope[];
  nodes: Record<string, MenubarRouteNode>;
  /**
   * The All models tab after the scopes (owner request, 2026-12-06): every account on its own row,
   * as `sources` with `quotaVerdict` and `sourceGroups`. Present only when the Providers scope does
   * not already show each account as its own tube with the same reading; otherwise one view is enough.
   */
  allModels?: { label: string };
}

export interface MenubarStrings {
  [key: string]: string;
}

export interface MenubarView {
  /** Optional for old helper fixtures; current presenters receive the shared design. */
  presentation?: import('./quotaPanelDesign.js').QuotaPanelDesign;
  /** BCP 47 locale for dates and numbers. */
  locale: string;
  /** Symbol of the selected native usage currency. */
  moneySymbol: string;
  taskMoneySymbol?: string;
  strings: MenubarStrings;
  /** Text after the menu bar icon for each mode; the active one is `settings.statusText`. */
  statusTextByMode: Record<MenubarStatusTextMode, string | null>;
  /** Same attention count as Agent Island, shown before the optional usage text. */
  attentionCount?: number;
  activities?: MenubarActivity[];
  /** Same active-controller predicate as the in-app connection indicator. */
  remotelyControlled?: boolean;
  /**
   * The account's devices for the header chip and the devices page: this computer first, then the ones
   * controlling it, the other online ones and the offline ones. Absent or empty hides the chip.
   */
  devices?: MenubarDevice[];
  /**
   * The devices' icons by `MenubarDevice.icon`, each sent once however many devices share it: a
   * monochrome SVG document drawn as a template, `cindy:mark` for the built-in Cindy mark, or the
   * user's 48×48 PNG as a data URL, drawn as is.
   */
  deviceIcons?: Record<string, string>;
  updatedAtMs: number | null;
  headlinePrimary: string;
  headlineSecondary: string | null;
  /** The second line is about sources running low or resetting, so it carries the warning mark. */
  headlineAlert: boolean;
  /** Section heading for the compact flat header ("Providers" / "供应商"), matching the routing view. */
  providersLabel?: string;
  /** Short breadcrumb title for the expiring focus layer ("Use freely" / "尽情用"). */
  expiringLabel?: string;
  /** Average remaining percent (0–100) of expiring-unused flat quotas for the inline expiring pill. */
  headlineExpiringPercent?: number;
  /** Compact inline pill label ("1 份尽情用", "1 to use freely") for flat view; absent when nothing is expiring. */
  headlineExpiringBadge?: string;
  /** Full localized expiring-quota sentence for tooltip and accessibility on the flat expiring pill. */
  headlineExpiringDetail?: string;
  /** Deduplicated expiring accounts for the flat view, sorted soonest-expiring first. */
  expiringItems?: MenubarExpiringItem[];
  /** Alert for the flat row of `sources` (macOS panel); the Windows tray and the status item keep reading the headline. */
  quotaAlert?: MenubarQuotaAlert;
  sources: MenubarSourceCell[];
  /** The All models tab's verdict line over `sources`; sent with `routing.allModels`. */
  quotaVerdict?: MenubarQuotaVerdict;
  /** Providers pooled into one row on the All models tab; a cell joins through `groupId`. */
  sourceGroups?: MenubarSourceGroup[];
  /**
   * Present when the user has a merged provider or a custom route. `sources` and the headline
   * above stay the flat account view, which older helpers and the widgets keep reading.
   */
  routing?: MenubarRouting;
  details: Record<string, MenubarDetail>;
  taskSummary: string;
  tasks: MenubarTask[];
  usage: MenubarUsage;
  manage: MenubarManageRow[];
  settings: MenubarSettings;
  /**
   * Set while nothing may be read yet: "sign-in" until the user signs in or skips sign-in.
   * The panel then shows only the prompt and the icon carries no text.
   */
  gate?: MenubarGate;
}

export type MenubarGate = 'sign-in';

/** Messages the helper sends to main. */
export type MenubarHelperMessage =
  | { type: 'ready' }
  | { type: 'error'; message: string }
  | { type: 'panel'; open: boolean }
  | { type: 'refresh' }
  | { type: 'open-app' }
  | { type: 'open-session'; sessionId: string }
  | { type: 'detail-action'; sourceId: string }
  | { type: 'open-provider-settings' }
  | { type: 'open-device-management' }
  | { type: 'settings'; patch: MenubarSettingsPatch };

/** Settings → Window behavior toggle; only the local app renderer may call these. */
export const MENUBAR_GET_STATE_CHANNEL = 'menubar:get-state';
export const MENUBAR_SET_ENABLED_CHANNEL = 'menubar:set-enabled';

export interface MenubarState {
  /** macOS 14 or later; the helper relies on SwiftUI APIs introduced in Sonoma. */
  available: boolean;
  enabled: boolean;
}

/** Darwin 23 is macOS 14 Sonoma. */
export function isMenubarSupportedPlatform(platform: string, osRelease: string): boolean {
  if (platform !== 'darwin') return false;
  const major = Number.parseInt(osRelease.split('.')[0] ?? '', 10);
  return Number.isFinite(major) && major >= 23;
}
