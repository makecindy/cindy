import {
  assertPluginListOrganizationNamespace,
  CINDY_CLIENT_VERSION_HEADER,
  parseGetPluginResponse,
  parseListPluginsResponse,
  parsePluginDownloadResponse,
  type GetPluginResponse,
  type ListPluginsResponse,
  type OrganizationPluginAccessError,
  type PluginRemovalNotice,
  type PluginDownloadResponse,
  parsePluginUsageAck,
  parsePluginUsageBucketAck,
  parsePluginUsageCapabilities,
  parsePluginUsageOperationsAck,
  parsePluginAuthorUsage,
  PLUGIN_USAGE_BUCKET_FORMAT,
  PLUGIN_USAGE_BUCKET_FORMAT_V2,
  PLUGIN_USAGE_KINDS,
  PLUGIN_INSTALL_SOURCES,
  PLUGIN_USAGE_OPERATIONS_FORMAT,
  PLUGIN_USAGE_SOURCES,
  type PluginUsageBucket,
  type PluginUsageBucketFormat,
  type PluginUsageBucketV2,
  type PluginUsageCapabilities,
  type PluginUsageEventInput,
  type PluginUsageOperationInput,
  type PluginUsageAck,
  parsePluginCatalogPage,
  PluginProtocolError,
  pluginCatalogPublisherGroup,
  parsePluginReadPage,
  parsePluginRecommendations,
  parsePluginSceneIndexPage,
  type PluginSceneIndexEntry,
  parsePluginResolveRequest,
  parsePluginResolveResponse,
  parseMyPluginReview,
  parsePluginReviewsPage,
  parsePutMyPluginReviewResponse,
  parsePutMyPluginReview,
  type PutMyPluginReview,
  type PluginCatalogPage,
  type PluginRecommendationPublishers,
  type PluginResolveResponse,
  type PluginResolveTarget,
  type PluginObjectUrlOptions,
  type PluginScope,
  type VisiblePluginSummary,
} from '@cindy/plugin-protocol';

import {
  parsePluginMarketSortFields, parsePluginMarketSortValue, type PluginMarketItem, type PluginMarketSortFields,
  type PluginMarketUpdate,
} from '../../shared/pluginMarket.js';
import { createLogger } from '../logger.js';
import type { ApiFetchOptions } from '../serverApiClient.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  extractPluginMarketRateLimitInfo,
  getActivePluginMarketRateLimitHooks,
  type PluginMarketRateLimitHooks,
} from './rateLimit.js';

export interface PluginReviewRequestContext { token: string | null; assertCurrent(): void }

const log = createLogger('plugin-market-api');
const PLUGIN_MARKET_API_TIMEOUT_MS = 15_000;

/** 固定业务码，不含插件身份，可以穿过市场请求的脱敏边界。 */
export const PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES = [
  'PLUGIN_NAMESPACE_CLIENT_REQUIRED',
  'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE',
  'PLUGIN_NAMESPACE_CONFIG_REQUIRED',
  'PLUGIN_LIST_CHANGED',
] as const;

export type PluginMarketPassthroughErrorCode =
  (typeof PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES)[number];

export function isPluginMarketPassthroughErrorCode(
  code: string,
): code is PluginMarketPassthroughErrorCode {
  return (PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES as readonly string[]).includes(code);
}

function isPluginListChangedError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'PLUGIN_LIST_CHANGED'
  );
}

/**
 * 当前服务端还没有 v7.5 按需读取接口（`catalog` / `defaults` / `resolve` / `recommendations`）。
 * 客户端可能先于 plugin-server 上线：旧服务端把 `GET /api/plugins/<name>` 当成插件 ID
 * 校验（400），且没有 `POST /api/plugins/resolve`（404）。调用方据此回退到旧的整份目录读取。
 */
export class PluginMarketEndpointUnsupportedError extends Error {
  readonly code = 'PLUGIN_MARKET_ENDPOINT_UNSUPPORTED';
  constructor() {
    super('Plugin market server does not support paged reads');
    this.name = 'PluginMarketEndpointUnsupportedError';
  }
}

/** 记住「服务端不支持」的时长；过期后重新探测，服务端部署后无需重启客户端。 */
const LEGACY_SERVER_MEMO_MS = 10 * 60_000;
const LEGACY_CURSOR_PREFIX = 'legacy:';
const SCENE_INDEX_MAX_PAGES = 128;

/** HTTP 状态来自 serverApiFetch 抛出的 ServerApiError；网络错误为 0，解析错误没有状态。 */
function httpStatus(error: unknown): number | null {
  const status = typeof error === 'object' && error !== null ? (error as { statusCode?: unknown }).statusCode : undefined;
  return typeof status === 'number' ? status : null;
}

export type Fetcher = <T>(
  apiPath: string,
  options: Omit<ApiFetchOptions, 'baseUrl'>,
) => Promise<T>;

interface UsageRequestContext {
  token: string;
  serverRoot: string;
  signal?: AbortSignal;
  assertCurrent(): void;
}

interface UsageCapabilityContext extends UsageRequestContext {
  ownerScope: string;
}

type PluginCatalogRead = Omit<PluginCatalogPage, 'plugins'> & PluginMarketSortFields & {
  plugins: Array<VisiblePluginSummary & Pick<PluginMarketItem, 'sortValue'>>;
  /** Main-only, request-scoped query results for legacy installed-count deduction. */
  legacyQueryPlugins?: VisiblePluginSummary[];
};

/** plugin-server 普通客户端 API；每个响应都经过共享 v2 parser fail-closed。 */
export class PluginMarketApi {
  /** 按市场地址记住旧服务端，值为到期时间。 */
  private readonly legacyServerUntil = new Map<string, number>();
  private sceneEndpointUnsupported: { baseUrl: string; until: number } | undefined;
  private usageProbe?: {
    key: string;
    expiresAt: number;
    pending: Promise<PluginUsageCapabilities | undefined>;
    /** 共享探针自己的取消信号：调用方各自退出，最后一个离开才中止物理请求。 */
    controller: AbortController;
    waiters: Set<symbol>;
    settled: boolean;
  };

  constructor(
    private readonly fetcher: Fetcher,
    private readonly getClientVersion: () => string = () => '0.0.0',
    private readonly getBaseUrl: () => string = () => '',
    private readonly now: () => number = Date.now,
    private readonly rateLimitHooks?: PluginMarketRateLimitHooks,
    /** Local Plugin object-URL policy of the hosting process (desktop dev HTTP origins only). */
    private readonly objectUrlOptions: () => PluginObjectUrlOptions | undefined = () => undefined,
  ) {}

  private activeRateLimitHooks(): PluginMarketRateLimitHooks | undefined {
    const scoped = getActivePluginMarketRateLimitHooks();
    if (!scoped) return this.rateLimitHooks;
    if (!this.rateLimitHooks) return scoped;
    const instance = this.rateLimitHooks;
    return {
      beforeHop: (baseUrl) => {
        instance.beforeHop?.(baseUrl);
        scoped.beforeHop?.(baseUrl);
      },
      onRateLimited: (info) => {
        instance.onRateLimited?.(info);
        scoped.onRateLimited?.(info);
      },
    };
  }

  private async fetchWithRateLimit<T>(
    apiPath: string,
    options: Omit<ApiFetchOptions, 'baseUrl'>,
  ): Promise<T> {
    const hooks = this.activeRateLimitHooks();
    if (!hooks) {
      return this.fetcher<T>(apiPath, options);
    }
    let lastHopBaseUrl: string | undefined;
    let observedRetryAt: number | undefined;
    let observedBaseUrl: string | undefined;
    const wrappedOptions: Omit<ApiFetchOptions, 'baseUrl'> = {
      ...options,
      beforeHop: (resolvedBaseUrl) => {
        lastHopBaseUrl = resolvedBaseUrl;
        options.beforeHop?.(resolvedBaseUrl);
        hooks.beforeHop?.(resolvedBaseUrl);
      },
      onRetryAfter: (retryAt, servedBaseUrl) => {
        observedRetryAt = retryAt;
        observedBaseUrl = servedBaseUrl;
        options.onRetryAfter?.(retryAt, servedBaseUrl);
        hooks.onRateLimited?.({ retryAt, servedBaseUrl });
      },
    };
    try {
      return await this.fetcher<T>(apiPath, wrappedOptions);
    } catch (error) {
      const info = extractPluginMarketRateLimitInfo(error);
      if (!info.suppressedByCooldown && (info.isRateLimited || observedRetryAt !== undefined)) {
        const servedBaseUrl = info.servedBaseUrl ?? observedBaseUrl ?? lastHopBaseUrl ?? this.getBaseUrl();
        const retryAt = info.retryAt ?? observedRetryAt;
        hooks.onRateLimited?.({
          ...(retryAt !== undefined ? { retryAt } : {}),
          servedBaseUrl,
        });
      }
      throw error;
    }
  }

  private isKnownLegacyServer(): boolean {
    const key = this.getBaseUrl();
    const until = this.legacyServerUntil.get(key);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.legacyServerUntil.delete(key);
    return false;
  }

  private rememberLegacyServer(): void {
    log.warn('plugin server lacks paged read endpoints, falling back to full catalog reads');
    this.legacyServerUntil.set(this.getBaseUrl(), this.now() + LEGACY_SERVER_MEMO_MS);
  }

  /**
   * 只把「接口不存在」认定为旧服务端：404 / 405，或固定参数的 defaults 首页被旧路由当成
   * 插件 ID 拒绝（400）。网络、鉴权、5xx、组织变更等错误原样抛出。
   */
  private async readDefaultsPage(cursor: string | null) {
    const search = new URLSearchParams({ limit: '100', usage: 'none' });
    if (cursor) search.set('cursor', cursor);
    try {
      return parsePluginReadPage(await this.fetchWithRateLimit<unknown>(`/api/plugins/defaults?${search}`, this.requestOptions()), this.objectUrlOptions());
    } catch (error) {
      const status = httpStatus(error);
      if (status === 404 || status === 405 || (status === 400 && cursor === null)) {
        this.rememberLegacyServer();
        throw new PluginMarketEndpointUnsupportedError();
      }
      throw error;
    }
  }

  /** catalog / recommendations 的参数可能被新服务端合法地拒绝（400），用固定参数的 defaults 首页确认。 */
  private async confirmLegacyServer(error: unknown, allowBadRequest: boolean): Promise<boolean> {
    const status = httpStatus(error);
    if (status === 404 || status === 405) {
      this.rememberLegacyServer();
      return true;
    }
    if (status !== 400 || !allowBadRequest) return false;
    try {
      await this.readDefaultsPage(null);
      return false;
    } catch (probeError) {
      if (probeError instanceof PluginMarketEndpointUnsupportedError) return true;
      return false;
    }
  }

  private requestOptions(): Omit<ApiFetchOptions, 'baseUrl'> {
    return {
      cache: 'no-store',
      headers: { [CINDY_CLIENT_VERSION_HEADER]: this.getClientVersion(),
        'x-cindy-plugin-migrations': 'simulator-id-v1' },
      timeoutMs: PLUGIN_MARKET_API_TIMEOUT_MS,
    };
  }

  /** A fixed catalog read. No local match signal can be passed as a request parameter. */
  async sceneIndex(assertCurrent: () => void): Promise<PluginSceneIndexEntry[]> {
    const baseUrl = this.getBaseUrl();
    if (this.sceneEndpointUnsupported?.baseUrl === baseUrl && this.sceneEndpointUnsupported.until > this.now()) return [];
    const beforeHop = (actualBaseUrl: string) => {
      assertCurrent();
      if (baseUrl !== actualBaseUrl) throw new PluginMarketEndpointUnsupportedError();
    };
    const deadline = this.now() + PLUGIN_MARKET_API_TIMEOUT_MS;
    const rows: PluginSceneIndexEntry[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let pageNumber = 0; pageNumber < SCENE_INDEX_MAX_PAGES; pageNumber += 1) {
      const timeoutMs = deadline - this.now();
      if (timeoutMs <= 0) return [];
      const search = new URLSearchParams({ limit: '50' });
      if (cursor) search.set('cursor', cursor);
      let response: unknown;
      try {
        assertCurrent();
        response = await this.fetchWithRateLimit<unknown>(`/api/plugins/catalog/scene-index?${search}`, {
          ...this.requestOptions(), method: 'GET', beforeHop, timeoutMs,
          expectedErrors: [{ status: 404 }, { status: 405 }],
        });
      } catch (error) {
        if (pageNumber === 0 && (httpStatus(error) === 404 || httpStatus(error) === 405)) {
          this.sceneEndpointUnsupported = { baseUrl, until: this.now() + LEGACY_SERVER_MEMO_MS };
          return [];
        }
        throw error;
      }
      assertCurrent();
      const page = parsePluginSceneIndexPage(response);
      rows.push(...page.plugins);
      if (page.nextCursor === null) return rows;
      if (seen.has(page.nextCursor)) return [];
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    return [];
  }

  private async reviewRequest(pluginId: string, suffix: string, method: string, context: PluginReviewRequestContext, body?: PutMyPluginReview): Promise<unknown> {
    context.assertCurrent();
    const response = await this.fetcher<unknown>(`/api/plugins/${encodeURIComponent(pluginId)}/reviews${suffix}`, {
      ...this.requestOptions(), method, token: context.token, skipAutoRefresh: true, skipSessionInvalidation: true,
      bodyFactory: () => { context.assertCurrent(); return body; },
    });
    context.assertCurrent();
    return response;
  }

  async reviews(pluginId: string, cursor: string | null, context: PluginReviewRequestContext) {
    const query = new URLSearchParams({ limit: '20' });
    if (cursor) query.set('cursor', cursor);
    return parsePluginReviewsPage(await this.reviewRequest(pluginId, `?${query}`, 'GET', context));
  }
  async myReview(pluginId: string, context: PluginReviewRequestContext) {
    return parseMyPluginReview(await this.reviewRequest(pluginId, '/mine', 'GET', context));
  }
  async putMyReview(pluginId: string, input: PutMyPluginReview, context: PluginReviewRequestContext) {
    return parsePutMyPluginReviewResponse(await this.reviewRequest(pluginId, '/mine', 'PUT', context, parsePutMyPluginReview(input)));
  }
  async deleteMyReview(pluginId: string, context: PluginReviewRequestContext): Promise<void> {
    await this.reviewRequest(pluginId, '/mine', 'DELETE', context);
  }

  async catalog(options: { scope?: PluginScope | 'all'; query?: string; limit?: number;
    cursor?: string | null; counts?: boolean; sort?: string; filter?: PluginCatalogPage['filterApplied'] } = {}): Promise<PluginCatalogRead> {
    if (options.cursor?.startsWith(LEGACY_CURSOR_PREFIX) || this.isKnownLegacyServer()) return this.legacyCatalog(options);
    try {
      return await this.readCatalogPage(options);
    } catch (error) {
      if (await this.confirmLegacyServer(error, !options.cursor)) return this.legacyCatalog(options);
      throw error;
    }
  }

  private async readCatalogPage(options: { scope?: PluginScope | 'all'; query?: string; limit?: number;
    cursor?: string | null; counts?: boolean; sort?: string; filter?: PluginCatalogPage['filterApplied'] }): Promise<PluginCatalogRead> {
    const search = new URLSearchParams({ scope: options.scope ?? 'all', limit: String(options.limit ?? 12),
      counts: String(options.counts !== false), usage: 'none' });
    if (options.query?.trim()) search.set('query', options.query.trim());
    if (options.cursor) search.set('cursor', options.cursor);
    if (options.sort) search.set('sort', options.sort);
    if (options.filter) search.set('filter', options.filter);
    const response = await this.fetchWithRateLimit<unknown>(`/api/plugins/catalog?${search}`, {
      ...this.requestOptions(),
      ...((options.sort || options.filter) && options.cursor ? {
        allowedRedactedErrorCodes: [...PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES, 'INVALID_PARAMS'],
      } : {}),
    });
    const page = parsePluginCatalogPage(response, this.objectUrlOptions());
    if (page.filterApplied !== undefined && page.filterApplied !== options.filter)
      throw new PluginProtocolError('Catalog filter acknowledgement does not match the request');
    if (!options.sort) return page;
    const sortFields = parsePluginMarketSortFields(response);
    const metric = sortFields.sorts?.find(option => option.key === sortFields.sort)?.metric;
    if (!metric) return { ...page, ...sortFields };
    // The protocol parser validates each row in order and drops unknown fields.
    const { plugins: rawPlugins } = response as { plugins: Array<{ sortValue?: unknown }> };
    const plugins = page.plugins.map((plugin, index) => {
      const sortValue = parsePluginMarketSortValue(rawPlugins[index]?.sortValue, metric.kind);
      return sortValue === undefined ? plugin : { ...plugin, sortValue };
    });
    return { ...page, ...sortFields, plugins };
  }

  /** 旧服务端：读整份目录后在本地分页，游标是本地偏移量。 */
  private async legacyCatalog(options: { scope?: PluginScope | 'all'; query?: string; limit?: number;
    cursor?: string | null; counts?: boolean; filter?: PluginCatalogPage['filterApplied'] }): Promise<PluginCatalogRead> {
    const scope = options.scope ?? 'all';
    const limit = options.limit ?? 12;
    let offset = 0;
    if (options.cursor) {
      if (options.filter && !options.cursor.startsWith(LEGACY_CURSOR_PREFIX)) {
        throwIpcError('PLUGIN_LIST_CHANGED', 'Plugin catalog cursor changed');
      }
      const raw = options.cursor.startsWith(LEGACY_CURSOR_PREFIX) ? options.cursor.slice(LEGACY_CURSOR_PREFIX.length) : '';
      offset = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(offset)) throw new Error('Plugin 市场分页游标不合法');
    }
    const catalog = await this.listAll(options.query?.trim() || undefined);
    const visible = scope === 'all' ? catalog.plugins : catalog.plugins.filter(plugin => plugin.scope === scope);
    const plugins = visible.slice(offset, offset + limit);
    const next = offset + plugins.length;
    const counts = options.counts === false ? null : { all: catalog.plugins.length, public: 0, organization: 0, personal: 0, official: 0, community: 0 };
    if (counts) for (const plugin of catalog.plugins) {
      counts[plugin.scope]++;
      const group = pluginCatalogPublisherGroup(plugin.scope, plugin.publisherKind);
      if (group) counts[group]++;
    }
    return {
      schemaVersion: 2,
      plugins,
      nextCursor: next < visible.length ? `${LEGACY_CURSOR_PREFIX}${next}` : null,
      currentOrganization: catalog.currentOrganization,
      ...(catalog.organizationAccessError ? { organizationAccessError: catalog.organizationAccessError } : {}),
      counts,
      ...(counts ? { legacyQueryPlugins: catalog.plugins } : {}),
    };
  }

  async recommendations(publishers: PluginRecommendationPublishers = 'official') {
    if (this.isKnownLegacyServer()) throw new PluginMarketEndpointUnsupportedError();
    try {
      const query = publishers === 'public' ? '?publishers=public&usage=none' : '?usage=none';
      const response = await this.fetchWithRateLimit<unknown>(`/api/plugins/recommendations${query}`, this.requestOptions());
      return parsePluginRecommendations(response, { ...this.objectUrlOptions(), publishers });
    } catch (error) {
      if (await this.confirmLegacyServer(error, true)) throw new PluginMarketEndpointUnsupportedError();
      throw error;
    }
  }

  async resolve(targets: PluginResolveTarget[], query?: string): Promise<PluginResolveResponse> {
    const body = parsePluginResolveRequest({ targets, ...(query?.trim() ? { query: query.trim() } : {}) });
    if (this.isKnownLegacyServer()) return this.legacyResolve(targets, query);
    try {
      return parsePluginResolveResponse(await this.fetchWithRateLimit<unknown>('/api/plugins/resolve?usage=none', {
        ...this.requestOptions(), method: 'POST', body,
      }), targets, this.objectUrlOptions());
    } catch (error) {
      // 旧服务端没有 POST 路由；请求体由客户端 parser 生成，400 不能当成接口缺失。
      const status = httpStatus(error);
      if (status !== 404 && status !== 405) throw error;
      this.rememberLegacyServer();
      return this.legacyResolve(targets, query);
    }
  }

  /** 旧服务端：在整份目录里按插件 ID 或 ghostId + namespace 核对目标。 */
  private async legacyResolve(targets: PluginResolveTarget[], query?: string): Promise<PluginResolveResponse> {
    const catalog = await this.listAll();
    const matching = query?.trim() ? new Set((await this.listAll(query.trim())).plugins.map(plugin => plugin.id)) : null;
    const orgSlug = catalog.currentOrganization?.orgSlug ?? null;
    // `undefined` = unknown organization namespace (old server sent neither): never match it to a public (`null`) target.
    const namespaceOf = (plugin: { scope: PluginScope; namespace?: string | null }): string | null | undefined =>
      plugin.namespace !== undefined ? plugin.namespace : plugin.scope === 'organization' ? (orgSlug ?? undefined) : null;
    const owns = (target: PluginResolveTarget, identity: { pluginId: string; ghostId: string; scope: PluginScope; namespace?: string | null }) =>
      target.pluginId ? target.pluginId === identity.pluginId
        : target.ghostId === identity.ghostId && namespaceOf(identity) !== undefined && target.namespace === namespaceOf(identity);
    const results: PluginResolveResponse['results'] = targets.map((target) => {
      const plugin: VisiblePluginSummary | undefined = catalog.plugins.find(item => owns(target, { ...item, pluginId: item.id }));
      return plugin
        ? { key: target.key, status: 'available', plugin: target.ghostId ? { ...plugin, namespace: target.namespace } : plugin,
          matchesQuery: matching ? matching.has(plugin.id) : true }
        : { key: target.key, status: 'unavailable' };
    });
    return {
      schemaVersion: 2,
      results,
      removals: catalog.removals.filter(notice => targets.some(target => owns(target, notice))),
      currentOrganization: catalog.currentOrganization,
      ...(catalog.organizationAccessError ? { organizationAccessError: catalog.organizationAccessError } : {}),
    };
  }

  /** 旧服务端抛 {@link PluginMarketEndpointUnsupportedError}，由调用方改读整份目录。 */
  async defaults(cursor: string | null = null) {
    if (this.isKnownLegacyServer()) throw new PluginMarketEndpointUnsupportedError();
    return this.readDefaultsPage(cursor);
  }

  async listAll(
    query?: string,
  ): Promise<
    Pick<ListPluginsResponse, 'plugins' | 'removals' | 'currentOrganization' | 'organizationAccessError'>
  > {
    try {
      return await this.collectList(query);
    } catch (error) {
      if (!isPluginListChangedError(error)) throw error;
      log.warn('plugin list cursor invalidated, retrying from the first page');
      return this.collectList(query);
    }
  }

  private async collectList(
    query?: string,
  ): Promise<
    Pick<ListPluginsResponse, 'plugins' | 'removals' | 'currentOrganization' | 'organizationAccessError'>
  > {
    const plugins: ListPluginsResponse['plugins'] = [];
    const removalsByPluginId = new Map<string, PluginRemovalNotice>();
    let currentOrganization: ListPluginsResponse['currentOrganization'] = null;
    let organizationAccessError: OrganizationPluginAccessError | undefined;
    let organizationAccessState: 'unknown' | 'present' | 'absent' = 'unknown';
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (let page = 0; page < 100; page += 1) {
      const search = new URLSearchParams({ scope: 'all', limit: '100', usage: 'none' });
      if (query?.trim()) search.set('query', query.trim());
      if (cursor) search.set('cursor', cursor);
      const response = parseListPluginsResponse(
        await this.fetchWithRateLimit<unknown>(
          `/api/plugins?${search.toString()}`,
          this.requestOptions(),
        ),
        this.objectUrlOptions(),
      );
      for (const plugin of response.plugins) {
        if (seen.has(plugin.id)) continue;
        seen.add(plugin.id);
        plugins.push(plugin);
      }
      for (const removal of response.removals) {
        if (!removalsByPluginId.has(removal.pluginId)) {
          removalsByPluginId.set(removal.pluginId, removal);
        }
      }
      // 取**第一个非 null** 的值，不要每页覆盖。服务端是否每页都重复下发
      // `currentOrganization` 并没有写进契约(PLAN §6 没有这一条),若它只在首页带，
      // 逐页覆盖会让第二页的 null 把身份事实抹掉——多页目录的组织就永远缓存不到前缀。
      // 两种服务端行为下这个写法都对，且结果确定。
      if (currentOrganization && response.currentOrganization &&
          (currentOrganization.organizationId !== response.currentOrganization.organizationId ||
            currentOrganization.orgSlug !== response.currentOrganization.orgSlug)) {
        throw new Error('Plugin 市场分页 currentOrganization 不一致');
      }
      currentOrganization ??= response.currentOrganization;
      const pageError = response.organizationAccessError;
      if (organizationAccessState === 'unknown') {
        organizationAccessState = pageError ? 'present' : 'absent';
        organizationAccessError = pageError;
      } else if (pageError) {
        if (organizationAccessState !== 'present') {
          throw new Error('Plugin 市场分页 organizationAccessError 不一致');
        }
        if (organizationAccessError?.code !== pageError.code) {
          log.warn('organization access error code changed across pages', {
            first: organizationAccessError?.code,
            next: pageError.code,
          });
        }
      } else if (organizationAccessState !== 'absent') {
        throw new Error('Plugin 市场分页 organizationAccessError 不一致');
      }
      if (!response.nextCursor) {
        // 在架优先(契约:通告与**任一页** plugins 有交集即作废)的作用域是
        // 未经 owner 过滤的完整目录,必须留在聚合层;挪到 service 的 owner
        // 视角之后,owner 不可见但在架的插件会被错误放行清理。
        const removals = [...removalsByPluginId.values()].filter((removal) => {
          if (!seen.has(removal.pluginId)) return true;
          log.warn('market removal ignored because plugin is active', {
            pluginId: removal.pluginId,
          });
          return false;
        });
        assertPluginListOrganizationNamespace(currentOrganization, plugins, removals);
        return {
          plugins,
          removals,
          currentOrganization,
          ...(organizationAccessError ? { organizationAccessError } : {}),
        };
      }
      if (response.nextCursor === cursor) throw new Error('Plugin 市场分页游标未前进');
      cursor = response.nextCursor;
    }
    throw new Error('Plugin 市场分页超过安全上限');
  }

  /** `readmeLocale` 让服务端按该语言选详细介绍；旧服务端忽略这个参数。 */
  async detail(
    pluginId: string,
    options?: { readmeLocale?: string; includeUpdates?: boolean; usage?: 'none' | 'week' },
  ): Promise<GetPluginResponse['plugin'] & { updates?: PluginMarketUpdate[] }> {
    const search = new URLSearchParams({ usage: options?.usage ?? 'none' });
    if (options?.readmeLocale) search.set('readmeLocale', options.readmeLocale);
    if (options?.includeUpdates) search.set('includeUpdates', 'true');
    const response = await this.fetchWithRateLimit<unknown>(
      `/api/plugins/${encodeURIComponent(pluginId)}${search.size ? `?${search}` : ''}`,
      this.requestOptions(),
    );
    const { plugin } = parseGetPluginResponse(response, this.objectUrlOptions());
    if (!options?.includeUpdates) return plugin;
    const { updates } = response as { updates?: unknown };
    return { ...plugin, updates: parsePluginUpdates(updates) };
  }

  async download(
    pluginId: string,
    releaseId: string,
  ): Promise<PluginDownloadResponse> {
    return parsePluginDownloadResponse(
      await this.fetchWithRateLimit<unknown>(
        `/api/plugins/${encodeURIComponent(pluginId)}/releases/${encodeURIComponent(releaseId)}/download`,
        this.requestOptions(),
      ),
      this.objectUrlOptions(),
    );
  }

  private usageRequestOptions(context: UsageRequestContext): Omit<ApiFetchOptions, 'baseUrl'> {
    return {
      ...this.requestOptions(),
      token: context.token,
      signal: context.signal,
      timeoutMs: 5_000,
      skipAutoRefresh: true,
      skipSessionInvalidation: true,
      redirect: 'error',
      beforeHop: baseUrl => {
        if (baseUrl.replace(/\/+$/, '') !== context.serverRoot)
          throw new Error('Plugin usage endpoint changed');
        context.assertCurrent();
      },
    };
  }

  async usageCapabilities(context: UsageCapabilityContext, refresh = false): Promise<PluginUsageCapabilities | undefined> {
    context.assertCurrent();
    const key = JSON.stringify([context.ownerScope, context.serverRoot]);
    let probe = this.usageProbe;
    if (probe?.key !== key || probe.expiresAt <= this.now() || (refresh && probe.expiresAt !== Infinity)) {
      const controller = new AbortController();
      const entry: NonNullable<PluginMarketApi['usageProbe']> = {
        key, expiresAt: Infinity, controller, waiters: new Set(), settled: false,
        pending: this.fetchWithRateLimit<unknown>(
          '/api/plugins/usage/capabilities', { ...this.usageRequestOptions(context), signal: controller.signal },
        ).then(parsePluginUsageCapabilities).catch(error => {
          if (httpStatus(error) === 404) return undefined;
          if (this.usageProbe === entry) this.usageProbe = undefined;
          throw error;
        }).finally(() => {
          entry.settled = true;
          entry.expiresAt = this.now() + LEGACY_SERVER_MEMO_MS;
        }),
      };
      // 每个等待者都可能先取消；共享探针的失败不能变成未处理的拒绝。
      void entry.pending.catch(() => {});
      probe = this.usageProbe = entry;
    }
    const result = await this.awaitUsageProbe(probe, context.signal);
    context.assertCurrent();
    return result;
  }

  /**
   * 等待共享的 capabilities 探针，同时让每个调用方独立放弃自己的请求。
   * 取消不会互相传染：只有最后一个等待者离开时才中止物理请求。
   */
  private async awaitUsageProbe(
    entry: NonNullable<PluginMarketApi['usageProbe']>,
    signal?: AbortSignal,
  ): Promise<PluginUsageCapabilities | undefined> {
    const waiter = Symbol('usage-probe-waiter');
    entry.waiters.add(waiter);
    let onAbort: (() => void) | undefined;
    const leave = () => {
      const wasWaiting = entry.waiters.delete(waiter);
      if (onAbort) {
        signal?.removeEventListener('abort', onAbort);
        onAbort = undefined;
      }
      if (wasWaiting && entry.waiters.size === 0 && !entry.settled) {
        entry.controller.abort();
        if (this.usageProbe === entry) this.usageProbe = undefined;
      }
    };
    try {
      if (signal?.aborted) throw signal.reason;
      if (!signal) return await entry.pending;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => { leave(); reject(signal.reason); };
        signal.addEventListener('abort', onAbort, { once: true });
      });
      return await Promise.race([entry.pending, aborted]);
    } finally {
      leave();
    }
  }

  async authorUsage(pluginId: string, context: UsageCapabilityContext) {
    if (!(await this.usageCapabilities(context))?.authorUsageSchemaVersion) return null;
    try {
      const response = await this.fetchWithRateLimit<unknown>(
        `/api/plugins/${encodeURIComponent(pluginId)}/author-usage`, this.usageRequestOptions(context),
      );
      context.assertCurrent();
      return parsePluginAuthorUsage(response);
    } catch (error) {
      context.assertCurrent();
      if ([401, 403, 404].includes(httpStatus(error) ?? 0)) return null;
      throw error;
    }
  }

  async reportUsageBuckets(
    pluginId: string,
    buckets: PluginUsageBucket[],
    context: UsageRequestContext,
    format: PluginUsageBucketFormat = PLUGIN_USAGE_BUCKET_FORMAT,
  ) {
    const payload = buckets.map(bucket => {
      const { eventId, releaseId, bucketStart, count } = bucket;
      const base = { eventId, releaseId, bucketStart, count };
      if (format === PLUGIN_USAGE_BUCKET_FORMAT) return base;
      const { kind, source, failedCount } = bucket as PluginUsageBucketV2;
      if (!PLUGIN_USAGE_KINDS.includes(kind) || !PLUGIN_USAGE_SOURCES.includes(source))
        throw new Error('Invalid plugin usage bucket dimensions');
      if (failedCount !== undefined && (
        (kind !== 'tool' && kind !== 'execution') ||
        !Number.isSafeInteger(failedCount) || failedCount < 0 || failedCount > count
      )) throw new Error('Invalid plugin usage failure count');
      return { ...base, kind, source, ...(failedCount !== undefined ? { failedCount } : {}) };
    });
    const response = await this.fetcher<unknown>(
      `/api/plugins/${encodeURIComponent(pluginId)}/usage-buckets`,
      {
        ...this.usageRequestOptions(context),
        method: 'POST',
        bodyFactory: () => {
          context.assertCurrent();
          return { format, buckets: payload };
        },
      },
    );
    context.assertCurrent();
    return parsePluginUsageBucketAck(response, buckets, format);
  }

  async reportUsageOperations(events: PluginUsageOperationInput[], context: UsageRequestContext) {
    const payload = events.map(({ eventId, pluginId, releaseId, day, kind, installSource }) => {
      const identity = { eventId, pluginId, releaseId, day };
      if (kind !== 'install') return { ...identity, kind };
      if (!PLUGIN_INSTALL_SOURCES.includes(installSource))
        throw new Error('Invalid plugin install source');
      return { ...identity, kind, installSource };
    });
    const response = await this.fetcher<unknown>('/api/plugins/usage/operations', {
      ...this.usageRequestOptions(context),
      method: 'POST',
      bodyFactory: () => {
        context.assertCurrent();
        return { format: PLUGIN_USAGE_OPERATIONS_FORMAT, events: payload };
      },
    });
    context.assertCurrent();
    return parsePluginUsageOperationsAck(response, events);
  }

  async reportUsage(
    pluginId: string,
    events: PluginUsageEventInput[],
    context: { token: string | null; assertCurrent(): void },
  ): Promise<PluginUsageAck> {
    context.assertCurrent();
    const response = await this.fetcher<unknown>(
      `/api/plugins/${encodeURIComponent(pluginId)}/usage-events`,
      {
        ...this.requestOptions(),
        method: 'POST',
        token: context.token,
        timeoutMs: 5_000,
        skipAutoRefresh: true,
        skipSessionInvalidation: true,
        bodyFactory: () => {
          context.assertCurrent();
          return { events };
        },
      },
    );
    context.assertCurrent();
    return parsePluginUsageAck(response, events.map(event => event.eventId));
  }
}

function parsePluginUpdates(value: unknown): PluginMarketUpdate[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).flatMap((entry): PluginMarketUpdate[] => {
    if (!entry || typeof entry !== 'object') return [];
    const { version, publishedAt, releaseNotes } = entry as Record<string, unknown>;
    if (typeof version !== 'string' || version.length > 64 || !version.trim() || [...version.trim()].length > 32 ||
      typeof publishedAt !== 'string' || publishedAt.length > 64 || !Number.isFinite(Date.parse(publishedAt)) ||
      typeof releaseNotes !== 'string' || releaseNotes.length > 16_384 || !releaseNotes.trim()) return [];
    return [{ version: version.trim(), publishedAt, releaseNotes: releaseNotes.trim() }];
  });
}
