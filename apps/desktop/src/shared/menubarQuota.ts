export const MENUBAR_STATUS_TEXT_MODES = ['icon', 'lowest', 'today', 'task'] as const;
export type MenubarStatusTextMode = (typeof MENUBAR_STATUS_TEXT_MODES)[number];

export const MENUBAR_USAGE_SCOPES = ['local', 'all'] as const;
export type MenubarUsageScope = (typeof MENUBAR_USAGE_SCOPES)[number];

export interface MenubarSettings {
  enabled: boolean;
  order: string[];
  hidden: string[];
  shown: string[];
  statusText: MenubarStatusTextMode;
  lowAlert: boolean;
  privacy: boolean;
  scope: MenubarUsageScope;
  currency?: 'USD' | 'CNY' | 'auto';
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
  | 'model1'
  | 'model2'
  | 'model3'
  | 'model4'
  | 'model5';

export type MenubarLevel = 'normal' | 'warn' | 'error';

export type MenubarSourceKind = 'subscription' | 'balance' | 'payg';

export interface MenubarPairedWindow {
  label: string;
  value: string;
  fill: number;
  cycleFill?: number;
  level: MenubarLevel;
  when: string;
  whenLevel: MenubarLevel;
}

export interface MenubarWindowPair {
  short: MenubarPairedWindow;
  week: MenubarPairedWindow;
  accessibilityLabel: string;
}

export interface MenubarSourceCell {
  id: string;
  kind: MenubarSourceKind;
  logoSvg: string;
  name: string;
  value: string | null;
  valueUnit: string | null;
  valueLabel: string | null;
  level: MenubarLevel;
  fill: number | null;
  cycleFill?: number | null;
  shortFill?: number | null;
  weekFill?: number | null;
  reserve: boolean;
  emphasized: boolean;
  active: boolean;
  when: string;
  whenLevel: MenubarLevel;
  resetsAtMs?: number | null;
  stale?: boolean;
  unusedAtReset?: boolean;
  low?: boolean;
  groupId?: string;
  expiringPercent?: number;
  accountCount?: number;
  windowPair?: MenubarWindowPair;
  accessibilityLabel: string;
}

export interface MenubarQuotaAlert {
  level: Exclude<MenubarLevel, 'normal'>;
  badge: string;
  detail: string;
}

export interface MenubarQuotaVerdict {
  text: string;
  level: MenubarLevel;
  detail: string | null;
  count: string | null;
}

export interface MenubarSourceGroup {
  id: string;
  logoSvg: string;
  name: string;
  fill: number;
  cycleFill?: number;
  level: MenubarLevel;
  summary: { text: string; when: string; level: MenubarLevel } | null;
  accessibilityLabel: string;
}

export interface MenubarRing {
  fraction: number;
  color: MenubarColor;
}

export interface MenubarFact {
  label: string;
  value: string;
  sub: string;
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
  label: string;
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
  bigCompact: boolean;
  bigCaption: string;
  legend: { label: string; color: MenubarColor }[];
  sayPrimary: string;
  saySecondary: string | null;
  expiringPercent?: number;
  facts: MenubarFact[];
  groups?: MenubarDetailGroup[];
  defaultGroupId?: string;
  footnote?: string;
  actionLabel: string;
  action: MenubarDetailAction;
}

export interface MenubarTask {
  sessionId: string;
  title: string;
  harness: 'claude-code' | 'codex' | 'pi' | 'acp';
  logoSvg: string;
  value: number;
  tokens: number;
  running: boolean;
  startedAtMs: number | null;
  idleStatus: string;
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
export type MenubarUsageLens = 'models' | 'engines';

export interface MenubarUsageSlice {
  id: string;
  name: string;
  color: MenubarColor;
}

export interface MenubarUsageBreakdown {
  slices: MenubarUsageSlice[];
  tokens: number[][];
}

export interface MenubarDevice {
  id: string;
  name: string;
  kind: 'computer' | 'laptop' | 'phone' | 'tablet';
  icon?: string;
  system: string;
  online: boolean;
  busy: boolean;
  isSelf: boolean;
  controlling: boolean;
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
  monthLine?: string;
  monthSummary?: string[];
  daily: {
    money: [number, number, number];
    acpEstimate?: number;
    acpMissingPrice?: boolean;
    paid: number;
    tokens: [number, number, number, ...number[]];
  }[];
  models: { '7': MenubarModelUsage[]; '30': MenubarModelUsage[]; '90': MenubarModelUsage[] };
  breakdowns?: Record<MenubarUsageLens, Record<MenubarUsageWindow, MenubarUsageBreakdown>>;
  note: string;
  devicesNote?: string;
}

export interface MenubarPlanCapacity {
  id: string;
  sourceId: string;
  name: string;
  subtitle: string;
  logoSvg: string;
  color: MenubarColor;
  ready: boolean;
  fullValue: number;
  remainingValue: number;
  valueLabel: string;
  meta: string;
  remainingFraction: number;
}

export interface MenubarUsage {
  days: string[];
  scopes: Record<MenubarUsageScope, MenubarUsageScopeData>;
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

export type MenubarRoutingScopeId = 'merged' | 'routes' | 'accounts' | 'all';
export const MENUBAR_ROUTING_SCOPES: readonly MenubarRoutingScopeId[] = ['merged', 'routes', 'accounts', 'all'];

export interface MenubarExpiringItem {
  id: string;
  cell: MenubarSourceCell;
  title: string;
  subtitle?: string;
  detailId: string;
  detailGroupId?: string;
  resetsAtMs: number;
}

export interface MenubarRouteNode {
  id: string;
  cell: MenubarSourceCell;
  title: string;
  subtitle: string;
  headlinePrimary: string;
  headlineSecondary: string | null;
  headlineAlert: boolean;
  headlineExpiringPercent?: number;
  headlineExpiringBadge?: string;
  expiringItems?: MenubarExpiringItem[];
  quotaAlert?: MenubarQuotaAlert;
  childIds: string[];
  detailId?: string;
  detailGroupId?: string;
}

export interface MenubarRoutingScope {
  id: MenubarRoutingScopeId;
  label: string;
  headlinePrimary: string;
  headlineSecondary: string | null;
  headlineAlert: boolean;
  headlineExpiringPercent?: number;
  headlineExpiringBadge?: string;
  expiringItems?: MenubarExpiringItem[];
  quotaAlert?: MenubarQuotaAlert;
  nodeIds: string[];
}

export interface MenubarRouting {
  defaultScope: MenubarRoutingScopeId;
  scopes: MenubarRoutingScope[];
  nodes: Record<string, MenubarRouteNode>;
  allModels?: { label: string };
}

export interface MenubarStrings {
  [key: string]: string;
}

export interface MenubarView {
  presentation?: import('./quotaPanelDesign.js').QuotaPanelDesign;
  locale: string;
  moneySymbol: string;
  taskMoneySymbol?: string;
  strings: MenubarStrings;
  statusTextByMode: Record<MenubarStatusTextMode, string | null>;
  attentionCount?: number;
  activities?: MenubarActivity[];
  remotelyControlled?: boolean;
  devices?: MenubarDevice[];
  deviceIcons?: Record<string, string>;
  updatedAtMs: number | null;
  headlinePrimary: string;
  headlineSecondary: string | null;
  headlineAlert: boolean;
  providersLabel?: string;
  expiringLabel?: string;
  headlineExpiringPercent?: number;
  headlineExpiringBadge?: string;
  headlineExpiringDetail?: string;
  expiringItems?: MenubarExpiringItem[];
  quotaAlert?: MenubarQuotaAlert;
  sources: MenubarSourceCell[];
  quotaVerdict?: MenubarQuotaVerdict;
  sourceGroups?: MenubarSourceGroup[];
  routing?: MenubarRouting;
  details: Record<string, MenubarDetail>;
  taskSummary: string;
  tasks: MenubarTask[];
  usage: MenubarUsage;
  manage: MenubarManageRow[];
  settings: MenubarSettings;
  gate?: MenubarGate;
}

export type MenubarGate = 'sign-in';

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

export const MENUBAR_GET_STATE_CHANNEL = 'menubar:get-state';
export const MENUBAR_SET_ENABLED_CHANNEL = 'menubar:set-enabled';

export interface MenubarState {
  available: boolean;
  enabled: boolean;
}

export function isMenubarSupportedPlatform(platform: string, osRelease: string): boolean {
  if (platform !== 'darwin') return false;
  const major = Number.parseInt(osRelease.split('.')[0] ?? '', 10);
  return Number.isFinite(major) && major >= 23;
}
