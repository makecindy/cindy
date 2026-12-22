import type { DownloadProgress } from './downloadProgress';
import type { GhostManifest, InstalledGhost } from './ghost';
import type { GhostReadmeContent, PluginCatalogCounts, PluginDownloadStatistics, PluginIconMetadata, PluginUsageStatistics, PluginRatingStatistics, PluginInstallSource } from '@cindy/plugin-protocol';
import { hasUserVisibleText } from './visibleText.js';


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

export type PluginMarketItemSource = 'server' | 'git-market' | 'local-market';

export interface PluginMarketItem {
  ratingStatistics?: PluginRatingStatistics;
  reviewSource?: Pick<PluginReviewTarget, 'serverRoot' | 'ownerKey'>;
  usageStatistics?: PluginUsageStatistics;
  downloadStatistics?: PluginDownloadStatistics;
  sortValue?: number | string;
  pluginId: string;
  ghostId: string;
  namespace?: string | null;
  name: string;
  description: string | null;
  whenToUse?: string | null;
  author: string | null;
  marketCategory?: string;
  publisherKind?: 'official' | 'personal' | null;
  installedAuthor?: string | null;
  scope: PluginMarketScope;
  organizationId: string | null;
  defaultInstall: boolean;
  organizationAdopted?: true;
  releaseId: string;
  version: string;
  sizeBytes?: number;
  publishedAt: string;
  icon: PluginIconMetadata | null;
  customIconKey?: string;
  installState: PluginMarketInstallState;
  enabled: boolean | null;
  sourceType: PluginMarketItemSource;
  sourceMarketName: string | null;
  sourceIdentity?: PluginMarketSourceIdentity;
  installedSourceId?: string;
  installedOperationId?: string;
  installedOperationAttribution?: PluginMarketInstalledOperationAttribution;
  updateRequiresConsent?: true;
  automaticUpdateRequiresConsent?: true;
  automaticUpdateContentKey?: string;
  updateScheduled?: true;
}
export interface PluginMarketSnapshot {
  items: PluginMarketItem[];
  unavailableReason: string | null;
  customSourceNames: string[];
  unavailableCustomSourceNames: string[];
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
  const day = value.slice(0, 10);
  const utc = new Date(day);
  return Number.isFinite(utc.getTime()) && utc.toISOString().slice(0, 10) === day ? value : undefined;
}

export function parsePluginMarketSortFields(data: unknown): PluginMarketSortFields {
  if (!data || typeof data !== 'object') return {};
  const { sort, sorts } = data as { sort?: unknown; sorts?: unknown };
  if (!isPluginMarketSort(sort) || sort === DEFAULT_PLUGIN_MARKET_SORT) return {};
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
  counts?: boolean;
}
export interface PluginMarketCounts extends PluginCatalogCounts {
  custom: number;
}
export interface PluginMarketPage extends PluginMarketSnapshot, PluginMarketSortFields {
  customSourceCounts?: Array<{ name: string; count: number }>;
  nextCursor: string | null;
  counts: PluginMarketCounts | null;
}

export interface PluginRemovalUserNotice {
  count: number;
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

export interface PluginMarketDetail extends PluginMarketItem {
  manifest: GhostManifest;
  updates?: PluginMarketUpdate[];
  readme?: GhostReadmeContent | null;
}

export const PLUGIN_MARKET_CUSTOM_ICON_KEY_RE = /^[1-9a-f][a-f0-9]{63}$/;
export const PLUGIN_MARKET_CUSTOM_ICON_SOURCE_TOKEN_LENGTH = 16;
export const PLUGIN_MARKET_CUSTOM_ICON_PROJECTION_TOKEN_LENGTH = 16;

export function isPluginMarketCustomIconKey(value: string): boolean {
  return PLUGIN_MARKET_CUSTOM_ICON_KEY_RE.test(value);
}

export function pluginMarketCustomIconSourceToken(value: string): string | null {
  if (!isPluginMarketCustomIconKey(value)) return null;
  return value.slice(1, 1 + PLUGIN_MARKET_CUSTOM_ICON_SOURCE_TOKEN_LENGTH);
}

export function pluginMarketCustomIconProjectionToken(value: string): string | null {
  if (!isPluginMarketCustomIconKey(value)) return null;
  const start = 1 + PLUGIN_MARKET_CUSTOM_ICON_SOURCE_TOKEN_LENGTH;
  return value.slice(start, start + PLUGIN_MARKET_CUSTOM_ICON_PROJECTION_TOKEN_LENGTH);
}

export interface PluginMarketLocalIconRequest {
  pluginId: string;
  expectedIconKey: string;
}

export type PluginMarketLocalIconResult =
  | (PluginMarketLocalIconRequest & { status: 'loaded'; dataUrl: string })
  | (PluginMarketLocalIconRequest & { status: 'missing' | 'retryable' });

const PLUGIN_MARKET_INSTALL_ENTRIES = [
  'market_home_recommendation', 'market_list', 'market_search', 'market_detail_related',
  'market_detail', 'task_scene_recommendation', 'composer_plugin_suggestion', 'composer_skill_setup',
  'official_model_setup', 'gemini_subscription_setup', 'computer_use_guide', 'live_screen_guide',
  'schedule_recovery_guide', 'retired_feature_replacement', 'market_share',
] as const satisfies readonly PluginInstallSource[];

export type PluginMarketInstallEntry = (typeof PLUGIN_MARKET_INSTALL_ENTRIES)[number];

export function isPluginMarketInstallEntry(value: unknown): value is PluginMarketInstallEntry {
  return typeof value === 'string' && (PLUGIN_MARKET_INSTALL_ENTRIES as readonly string[]).includes(value);
}

export interface PluginMarketInstallOptions {
  expectedReleaseId: string;
  expectedManifest?: GhostManifest;
  expectedInstalledApproval?: string;
  allowSourceReplacement?: boolean;
  installSource?: PluginMarketInstallEntry;
}

export interface PluginMarketInstallResult {
  ghost: InstalledGhost;
  deferred?: true;
}

export interface PluginMarketInstallProgress {
  pluginId: string;
  download: DownloadProgress;
  awaitingConsent?: true;
  deferredFailurePluginName?: string;
}

export type MarketSource =
  | { type: 'git'; url: string; ref?: string; sparsePaths: string[] }
  | { type: 'local'; path: string };

export interface MarketSourceConfig {
  name: string;
  addedAt: string;
  lastSyncedAt: string | null;
  lastRevision: string | null;
  source: MarketSource;
}

export interface MarketSourceSummary extends MarketSourceConfig {
  pluginCount: number;
  skippedCount: number;
  unreadableCount: number;
  status: 'ok' | 'error';
  errorCode: string | null;
}

export type PluginMarketSourceIdentity =
  | { kind: 'git'; repository: string; ref?: string; sourceId: string }
  | { kind: 'local'; sourceId: string };

export const PLUGIN_MARKET_SOURCE_REPOSITORY_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}){2,4}$/;
export const PLUGIN_MARKET_OPERATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
export function isPluginMarketOperationId(value: unknown): value is string {
  return typeof value === 'string' && PLUGIN_MARKET_OPERATION_ID_PATTERN.test(value);
}
export type PluginMarketInstalledOperationAttribution = 'self' | 'unattributed';

export interface InstalledInstanceFacts {
  storagePart: string;
  approval: string;
  version: string;
}

export function projectInstalledOperationAttribution<T extends PluginMarketItem>(
  item: T,
  operationId: string | null | undefined,
): T {
  const copy = { ...item };
  delete copy.installedOperationId;
  delete copy.installedOperationAttribution;
  if (copy.installState !== 'installed' && copy.installState !== 'update-available') return copy;
  return isPluginMarketOperationId(operationId)
    ? { ...copy, installedOperationId: operationId, installedOperationAttribution: 'self' }
    : { ...copy, installedOperationAttribution: 'unattributed' };
}
export const PLUGIN_MARKET_SOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const SOURCE_IDENTITY_REF = /^(?!-)[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const SOURCE_IDENTITY_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const SOURCE_IDENTITY_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
// eslint-disable-next-line no-control-regex
const SOURCE_IDENTITY_UNSAFE_CHARS = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\\%]/;
const SOURCE_IDENTITY_URL_AMBIGUOUS = /[?#[\]]/;
const SOURCE_IDENTITY_URL =
  /^(https?|ssh|git):\/\/(?:([A-Za-z0-9._~!$&'()*+,;=:-]+)@)?([A-Za-z0-9.-]+)(?::([1-9][0-9]{0,4}))?((?:\/[A-Za-z0-9._~+-]+)+\/?)$/i;
const SOURCE_IDENTITY_PATH_DOT_SEGMENT = /(?:^|\/)\.{1,2}(?=\/|$)/;
const SOURCE_IDENTITY_DEFAULT_PORT: Record<string, string> = { http: '80', https: '443' };
const SOURCE_IDENTITY_SCP = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):([A-Za-z0-9._~+-]+(?:\/[A-Za-z0-9._~+-]+)*\/?)$/;
const SOURCE_IDENTITY_SSH_USER = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

export interface PluginMarketFetchAddress {
  identity: string;
  scheme: 'https' | 'http' | 'ssh' | 'git' | 'scp';
  user: string;
  host: string;
  port: string;
  path: string;
}

export function pluginMarketFetchAddress(value: unknown): PluginMarketFetchAddress | null {
  if (typeof value !== 'string') return null;
  const url = value;
  if (
    !url ||
    url.length > 2048 ||
    SOURCE_IDENTITY_UNSAFE_CHARS.test(url) ||
    SOURCE_IDENTITY_URL_AMBIGUOUS.test(url)
  ) {
    return null;
  }
  const parsed = SOURCE_IDENTITY_URL.exec(url);
  if (parsed) {
    const [, rawScheme, userinfo, rawHost, port = '', path] =
      parsed as unknown as [string, string, string | undefined, string, string | undefined, string];
    if (SOURCE_IDENTITY_PATH_DOT_SEGMENT.test(path) || Number(port || '0') > 65535) return null;
    const host = rawHost.toLowerCase();
    if (host.length > 253 || !SOURCE_IDENTITY_HOST.test(host)) return null;
    const protocol = rawScheme.toLowerCase() as PluginMarketFetchAddress['scheme'];
    if (protocol === 'ssh' && userinfo !== undefined && !SOURCE_IDENTITY_SSH_USER.test(userinfo)) return null;
    const user = protocol === 'ssh' ? userinfo ?? '' : '';
    let whatwg: URL;
    try {
      whatwg = new URL(url);
    } catch {
      return null;
    }
    const expectedPort = SOURCE_IDENTITY_DEFAULT_PORT[protocol] === port ? '' : port;
    if (
      whatwg.hostname.toLowerCase() !== host ||
      whatwg.port !== expectedPort ||
      whatwg.pathname !== path ||
      (protocol === 'ssh' && whatwg.username !== user)
    ) {
      return null;
    }
    const identity = protocol === 'ssh' || userinfo === undefined ? url : url.replace(`${userinfo}@`, '');
    return { identity, scheme: protocol, user, host, port, path };
  }
  if (url.includes('://')) return null;
  const scp = SOURCE_IDENTITY_SCP.exec(url);
  if (!scp) return null;
  const user = scp[1]!;
  const host = scp[2]!.toLowerCase();
  const path = scp[3]!;
  if (
    !SOURCE_IDENTITY_SSH_USER.test(user) ||
    host.length > 253 ||
    !SOURCE_IDENTITY_HOST.test(host) ||
    SOURCE_IDENTITY_PATH_DOT_SEGMENT.test(path)
  ) {
    return null;
  }
  return { identity: url, scheme: 'scp', user, host, port: '', path };
}

export function pluginMarketRepositoryFromUrl(value: unknown): string | null {
  const address = pluginMarketFetchAddress(value);
  if (!address) return null;
  const segments = address.path.replace(/^\//, '').replace(/\/$/, '').replace(/\.git$/, '').split('/');
  if (segments.length < 2 || segments.length > 4) return null;
  if (!segments.every((segment) => segment !== '.' && segment !== '..' && SOURCE_IDENTITY_SEGMENT.test(segment))) {
    return null;
  }
  const repository = `${address.host}/${segments.join('/')}`;
  return repository.length <= 256 && PLUGIN_MARKET_SOURCE_REPOSITORY_PATTERN.test(repository) ? repository : null;
}

export function pluginMarketSourceIdentity(
  source: MarketSource,
  facts: { sourceId: string | null; fetchedRepository: string | null },
): PluginMarketSourceIdentity | null {
  if (!source || typeof source !== 'object') return null;
  const { sourceId, fetchedRepository } = facts;
  if (typeof sourceId !== 'string' || !PLUGIN_MARKET_SOURCE_ID_PATTERN.test(sourceId)) return null;
  if (source.type === 'local') return { kind: 'local', sourceId };
  if (source.type !== 'git') return null;
  const rawRef: unknown = source.ref;
  let ref: string | undefined;
  if (rawRef !== undefined && rawRef !== null && rawRef !== '') {
    if (typeof rawRef !== 'string' || !SOURCE_IDENTITY_REF.test(rawRef)) return null;
    ref = rawRef;
  }
  if (
    typeof fetchedRepository !== 'string' ||
    fetchedRepository.length > 256 ||
    !PLUGIN_MARKET_SOURCE_REPOSITORY_PATTERN.test(fetchedRepository)
  ) {
    return null;
  }
  return { kind: 'git', repository: fetchedRepository, ...(ref !== undefined ? { ref } : {}), sourceId };
}

export function isPluginMarketSourceId(value: unknown): value is string {
  return typeof value === 'string' && PLUGIN_MARKET_SOURCE_ID_PATTERN.test(value);
}

export function isPluginMarketSourceIdentity(value: unknown): value is PluginMarketSourceIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!isPluginMarketSourceId(record.sourceId)) return false;
  if (record.kind === 'local') return keys.length === 2;
  return (
    record.kind === 'git' &&
    keys.every((key) => key === 'kind' || key === 'repository' || key === 'ref' || key === 'sourceId') &&
    typeof record.repository === 'string' &&
    record.repository.length <= 256 &&
    PLUGIN_MARKET_SOURCE_REPOSITORY_PATTERN.test(record.repository) &&
    (record.ref === undefined || (typeof record.ref === 'string' && SOURCE_IDENTITY_REF.test(record.ref)))
  );
}

export function marketSourceKey(source: MarketSource): string {
  return source.type === 'local'
    ? JSON.stringify(['local', source.path])
    : JSON.stringify(['git', source.url, source.ref ?? null, source.sparsePaths]);
}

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

export function customMarketReleaseId(marketName: string, ghostId: string, version: string): string {
  return `custom:${encodeURIComponent(marketName)}:${encodeURIComponent(ghostId)}:${encodeURIComponent(version)}`;
}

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
