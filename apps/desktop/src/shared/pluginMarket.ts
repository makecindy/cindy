import type { DownloadProgress } from './downloadProgress';
import type { GhostManifest, InstalledGhost } from './ghost';
import type { GhostReadmeContent, PluginCatalogCounts, PluginDownloadStatistics, PluginIconMetadata, PluginUsageStatistics, PluginRatingStatistics } from '@cindy/plugin-protocol';
import { hasUserVisibleText } from './visibleText.js';


/** Resolved by Main only after the user opens reviews. No credential or path leaves Main. */
export type PluginReviewTargetRequest = { instanceId: string } | { pluginId: string };
export interface PluginReviewTarget {
  pluginId: string;
  serverRoot: string;
  ownerKey: string;
  installedVersion: string | null;
  canReadOwnReview?: boolean;
}

export type PluginMarketScope = 'public' | 'organization' | 'personal';
export type PluginMarketInstallState =
  | 'not-installed'
  | 'installed'
  | 'update-available'
  | 'conflict';

/** 市场项来源：服务端市场，或用户添加的 Git / 本地自定义市场。 */
export type PluginMarketItemSource = 'server' | 'git-market' | 'local-market';

/** Renderer-safe Plugin 市场列表项；所有字段都来自协议或本地安装事实。 */
export interface PluginMarketItem {
  ratingStatistics?: PluginRatingStatistics;
  reviewSource?: Pick<PluginReviewTarget, 'serverRoot' | 'ownerKey'>;
  usageStatistics?: PluginUsageStatistics;
  downloadStatistics?: PluginDownloadStatistics;
  /** Display value for the effective order of a server catalog page. */
  sortValue?: number | string;
  pluginId: string;
  ghostId: string;
  /** Host-verified namespace. Missing is legacy wire; null is root. */
  namespace?: string | null;
  name: string;
  description: string | null;
  author: string | null;
  /** Display identity from verified public publishing; never grants runtime trust. */
  publisherKind?: 'official' | 'personal' | null;
  /** Main verified a public installation's market origin; attribution spans versions. */
  installedAuthor?: string | null;
  scope: PluginMarketScope;
  organizationId: string | null;
  defaultInstall: boolean;
  releaseId: string;
  version: string;
  /** Published package size from the server release. Custom markets omit this. */
  sizeBytes?: number;
  publishedAt: string;
  icon: PluginIconMetadata | null;
  /**
   * 自定义市场图标的本地身份键。它是 Main 根据当前来源事实计算的本地投影身份，
   * 不包含本地路径或字节；读取失败或事实不确定时也可能携带该键并由 localIcons
   * 返回 missing/retryable。服务端市场与未声明 icon 的自定义插件不携带。
   */
  customIconKey?: string;
  installState: PluginMarketInstallState;
  enabled: boolean | null;
  /** 来源类型；服务端市场项为 'server'。 */
  sourceType: PluginMarketItemSource;
  /** 来源市场名（自定义市场项必填；服务端项为 null）。 */
  sourceMarketName: string | null;
  /**
   * 新版本比已装版本权限变多，后台更新已暂停、等待用户确认。只在 Main 按真实包
   * 判定过后出现；缺省表示未知或无需确认，不能据此推断可以静默更新。
   */
  updateRequiresConsent?: true;
}
/** 市场快照。服务不可用时 renderer 保留本地插件并只展示非阻断提示。 */
export interface PluginMarketSnapshot {
  items: PluginMarketItem[];
  unavailableReason: string | null;
  /** 已添加的自定义市场名（按添加顺序）；驱动"自定义"筛选 tab 的可见性。 */
  customSourceNames: string[];
  /** 本轮发现失败的自定义市场名；失败来源不影响其它来源和官方市场。 */
  unavailableCustomSourceNames: string[];
  /**
   * 企业目录单独不可用时的错误码，包含客户端尚未认识的新码。null 或缺失表示本轮没有这个状态；
   * 公开目录和已安装插件照常。
   */
  organizationAccessError?: string | null;
}

export const DEFAULT_PLUGIN_MARKET_SORT = 'default';
export interface PluginMarketMetric {
  kind: 'count' | 'date';
  label: string;
}
export interface PluginMarketSortOption {
  key: string;
  label: string;
  metric?: PluginMarketMetric;
}
export interface PluginMarketSortFields {
  sort?: string;
  sorts?: PluginMarketSortOption[];
}

export function isPluginMarketSort(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(value);
}

function marketSortLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const label = value.trim();
  if (label.length > 48 || [...label].length > 24 ||
    !hasUserVisibleText(label) || /[\p{Cc}\u2028\u2029]/u.test(label)) return undefined;
  return label;
}

function marketSortMetric(value: unknown): PluginMarketMetric | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { kind, label: rawLabel } = value as Record<string, unknown>;
  if (kind !== 'count' && kind !== 'date') return undefined;
  const label = marketSortLabel(rawLabel);
  return label ? { kind, label } : undefined;
}

const ISO_SORT_TIME = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export function parsePluginMarketSortValue(value: unknown, kind: PluginMarketMetric['kind']): PluginMarketItem['sortValue'] {
  if (kind === 'count') return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (kind !== 'date' || typeof value !== 'string' || value.length > 64 ||
    !ISO_SORT_TIME.test(value) || !Number.isFinite(Date.parse(value))) return undefined;
  // Reject calendar overflows such as February 30, which Date.parse can normalize.
  const day = value.slice(0, 10);
  const utc = new Date(day);
  return Number.isFinite(utc.getTime()) && utc.toISOString().slice(0, 10) === day ? value : undefined;
}

/** Optional catalog metadata must never prevent a usable catalog from loading. */
export function parsePluginMarketSortFields(data: unknown): PluginMarketSortFields {
  if (!data || typeof data !== 'object') return {};
  const { sort, sorts } = data as { sort?: unknown; sorts?: unknown };
  if (!isPluginMarketSort(sort) || sort === DEFAULT_PLUGIN_MARKET_SORT) return {};
  // The effective key still binds cursors when options are missing or malformed.
  if (!Array.isArray(sorts) || sorts.length < 1 || sorts.length > 20) return { sort };
  const options: PluginMarketSortOption[] = [];
  const keys = new Set<string>();
  for (const option of sorts) {
    if (!option || typeof option !== 'object' || !isPluginMarketSort(option.key) ||
      option.key === DEFAULT_PLUGIN_MARKET_SORT || keys.has(option.key)) return { sort };
    const label = marketSortLabel(option.label);
    if (!label) return { sort };
    const metric = marketSortMetric(option.metric);
    keys.add(option.key);
    options.push({ key: option.key, label, ...(metric ? { metric } : {}) });
  }
  return keys.has(sort) ? { sort, sorts: options } : { sort };
}

export interface PluginMarketQuery {
  sort?: string;
  query?: string;
  scope?: 'all' | PluginMarketScope | 'custom';
  cursor?: string | null;
  limit?: number;
  excludeInstalled?: boolean;
  /** Readers that only need items/cursors can omit the complete first-page count. */
  counts?: boolean;
}
export interface PluginMarketCounts extends PluginCatalogCounts {
  custom: number;
}
export interface PluginMarketPage extends PluginMarketSnapshot, PluginMarketSortFields {
  customSourceCounts?: Array<{ name: string; count: number }>;
  nextCursor: string | null;
  /** Complete query counts on the first page; subsequent pages reuse them. */
  counts: PluginMarketCounts | null;
}

/** 服务端清理的一次性汇总提示：按 owner 缓存，consume 前跨多轮对账累加，consume 后即清。 */
export interface PluginRemovalUserNotice {
  count: number;
  /** 累计单条且插件名经安全过滤后非空时为插件名；其余情况为 null，只展示数量。 */
  name: string | null;
}

export type OfficialModelPlugin = Pick<PluginMarketItem, 'pluginId' | 'ghostId' | 'namespace' | 'name' | 'description'>;
export interface OfficialModelPluginPage {
  incomplete?: boolean;
  officialIds: string[];
  totalOfficial: number | null;
  items: OfficialModelPlugin[];
  nextCursor: string | null;
}

export interface PluginMarketUpdate {
  version: string;
  publishedAt: string;
  releaseNotes: string;
}

/** 详情携带安装前展示给用户的 manifest；官方来自 release，自定义来自本地发现。 */
export interface PluginMarketDetail extends PluginMarketItem {
  manifest: GhostManifest;
  /** 新到旧。缺省表示未请求，空数组表示没有可展示的市场记录。 */
  updates?: PluginMarketUpdate[];
  /**
   * 详细介绍，只在详情页请求时提供：官方市场的图片是服务端签发的短期地址，自定义市场
   * 的图片是 data URL。`null` 表示没有介绍；字段缺省表示调用方没有请求。
   */
  readme?: GhostReadmeContent | null;
}

/** Main 生成并接受的自定义市场图标身份键形状；首位 0 为保留值。 */
export const PLUGIN_MARKET_CUSTOM_ICON_KEY_RE = /^[1-9a-f][a-f0-9]{63}$/;
export const PLUGIN_MARKET_CUSTOM_ICON_SOURCE_TOKEN_LENGTH = 16;
export const PLUGIN_MARKET_CUSTOM_ICON_PROJECTION_TOKEN_LENGTH = 16;

export function isPluginMarketCustomIconKey(value: string): boolean {
  return PLUGIN_MARKET_CUSTOM_ICON_KEY_RE.test(value);
}

/** Renderer 只用这个不透明 token 做同来源传输限流，不解析 Main 侧身份事实。 */
export function pluginMarketCustomIconSourceToken(value: string): string | null {
  if (!isPluginMarketCustomIconKey(value)) return null;
  return value.slice(1, 1 + PLUGIN_MARKET_CUSTOM_ICON_SOURCE_TOKEN_LENGTH);
}

/** Main 从图标键恢复快照投影代际，用于读取时重算并核对完整键。 */
export function pluginMarketCustomIconProjectionToken(value: string): string | null {
  if (!isPluginMarketCustomIconKey(value)) return null;
  const start = 1 + PLUGIN_MARKET_CUSTOM_ICON_SOURCE_TOKEN_LENGTH;
  return value.slice(start, start + PLUGIN_MARKET_CUSTOM_ICON_PROJECTION_TOKEN_LENGTH);
}

/** Renderer 请求 Main 按当前自定义市场事实读取一个本地图标。 */
export interface PluginMarketLocalIconRequest {
  pluginId: string;
  expectedIconKey: string;
}

/** Main 的批量图标读取结果；请求身份原样带回，供 Renderer 安全归并。 */
export type PluginMarketLocalIconResult =
  | (PluginMarketLocalIconRequest & { status: 'loaded'; dataUrl: string })
  | (PluginMarketLocalIconRequest & { status: 'missing' | 'retryable' });

export interface PluginMarketInstallOptions {
  /** 用户点击时看到的目标 release；Main 会在下载前重新核对。 */
  expectedReleaseId: string;
  /** 自定义来源详情读取时的完整清单；Main 会在打包前重新核对。 */
  expectedManifest?: GhostManifest;
  /**
   * receipt 模型的并发护栏：receipt 派生 token。读取与落位之间安装状态若变化即拒绝。
   */
  expectedInstalledApproval?: string;
  /** 仅详情页上用户明确点击“替换”时为 true；更新和批量更新不得切换来源。 */
  allowSourceReplacement?: boolean;
}

/** 市场安装成功后返回已落位插件。 */
export interface PluginMarketInstallResult {
  ghost: InstalledGhost;
}

/**
 * Pushed on `plugin-market:install-progress` to the window that started an install or update.
 * Display only: the install's outcome is still the `plugin-market:install` result. Local IPC,
 * not part of the device-link or plugin wire contracts.
 */
export interface PluginMarketInstallProgress {
  pluginId: string;
  download: DownloadProgress;
  /** The verified package is waiting for the user to confirm its permissions. */
  awaitingConsent?: true;
}

/* ------------------------------------------------------------------------ */
/* 自定义市场源（Git / 本地文件夹）                                           */
/* ------------------------------------------------------------------------ */

/** 用户添加的市场来源。Git 源支持可选引用与稀疏检出；本地源指向文件夹。 */
export type MarketSource =
  | { type: 'git'; url: string; ref?: string; sparsePaths: string[] }
  | { type: 'local'; path: string };

/** 持久化的市场来源配置（sources.v1.json）。 */
export interface MarketSourceConfig {
  /** 市场名，来自 marketplace.json 的 name；全局唯一，作为管理主键。 */
  name: string;
  addedAt: string;
  lastSyncedAt: string | null;
  /** 最近一次同步到的 Git commit SHA；本地源为 null。 */
  lastRevision: string | null;
  source: MarketSource;
}

/** Renderer 管理视图使用的来源摘要。 */
export interface MarketSourceSummary extends MarketSourceConfig {
  /** 最近一次发现到的插件数；发现失败时为 0 并携带 status。 */
  pluginCount: number;
  /** 清单中因内容非法被跳过的插件条目数。 */
  skippedCount: number;
  /** 清单中因权限、文件锁或瞬时 I/O 暂时无法读取的插件条目数。 */
  unreadableCount: number;
  status: 'ok' | 'error';
  /** status === 'error' 时的 IPC 错误码（Renderer 按码本地化）。 */
  errorCode: string | null;
}

/**
 * 来源的规范化指纹。市场名是 marketplace.json 自报的、**可复用**——移除来源 A 后
 * 添加一个同名的来源 B,`customMarketPluginId` 完全相同;账本所有权若只锚在
 * pluginId 上,无关甚至恶意仓库就能借同名市场"更新"A 装出来的插件。所以自定义
 * 安装的账本记录同时记下这个指纹,所有权校验必须两者都对上。
 * 与 sources/store 的 sourcesEqual、sources/index 的 marketCloneSlug 同一套
 * 判定维度(type + 定位 + ref + 稀疏路径)。
 *
 * 序列化必须**无歧义**:用分隔符拼接(`join(',')`、`#ref:sparse`)会产生可构造的
 * 碰撞——`sparsePaths:['a,b','c']` 与 `['a','b,c']`、`ref:'x' + ['p']` 与
 * `ref:'x:p' + []` 都会得到同一 key,两个不同来源被判成同一个,所有权校验随之
 * 失效。JSON 数组序列化对每个元素定界,不存在拼接歧义。
 */
export function marketSourceKey(source: MarketSource): string {
  return source.type === 'local'
    ? JSON.stringify(['local', source.path])
    : JSON.stringify(['git', source.url, source.ref ?? null, source.sparsePaths]);
}

/**
 * 自定义市场插件的合成 pluginId。与服务端 CUID（^c[a-z0-9]{24}$）互不相交，
 * Main 在 detail/install/uninstall 入口据此分流，Renderer 无需感知差异。
 */
export const CUSTOM_MARKET_PLUGIN_ID_PREFIX = 'custom:';

export function customMarketPluginId(marketName: string, ghostId: string): string {
  return `${CUSTOM_MARKET_PLUGIN_ID_PREFIX}${encodeURIComponent(marketName)}/${encodeURIComponent(ghostId)}`;
}

export function parseCustomMarketPluginId(
  pluginId: string,
): { marketName: string; ghostId: string } | null {
  if (!pluginId.startsWith(CUSTOM_MARKET_PLUGIN_ID_PREFIX)) return null;
  const rest = pluginId.slice(CUSTOM_MARKET_PLUGIN_ID_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  try {
    return {
      marketName: decodeURIComponent(rest.slice(0, slash)),
      ghostId: decodeURIComponent(rest.slice(slash + 1)),
    };
  } catch {
    return null;
  }
}

/**
 * 自定义市场插件的合成 releaseId。版本变化即产生新 releaseId，
 * 从而复用服务端市场既有的 update-available / expectedReleaseId 机制。
 */
export function customMarketReleaseId(marketName: string, ghostId: string, version: string): string {
  return `custom:${encodeURIComponent(marketName)}:${encodeURIComponent(ghostId)}:${encodeURIComponent(version)}`;
}

/** A task or button may offer one installation only when all configured
 * sources resolve the requested identity to one available listing. */
export function uniquePluginInstallCandidate(
  market: PluginMarketSnapshot,
  target: { ghostId: string; namespace?: string | null; marketPluginId?: string },
): PluginMarketItem | undefined {
  if (market.unavailableReason || market.organizationAccessError || market.unavailableCustomSourceNames?.length) return;
  const matches = market.items.filter(item =>
    item.ghostId === target.ghostId &&
    (target.namespace === undefined || item.namespace === target.namespace) &&
    (!target.marketPluginId || item.pluginId === target.marketPluginId),
  );
  if (matches.length === 1 && matches[0].installState === 'not-installed') return matches[0];
}
