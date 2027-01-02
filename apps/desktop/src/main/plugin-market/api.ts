import { marketOperation, marketRequestOptions, refreshMarketCredential } from './stage5MarketCatalogCore.js';
import {
  assertPluginListOrganizationNamespace,
  CINDY_CLIENT_VERSION_HEADER,
  GHOST_MANIFEST_SUMMARY_MAX_CHARS,
  parseGetPluginResponse,
  parseListPluginsResponse,
  parsePluginDownloadResponse,
  type GetPluginResponse,
  type ListPluginsResponse,
  type OrganizationPluginAccessError,
  type PluginRemovalNotice,
  type PluginDownloadResponse,
  parsePluginUsageAck,
  parsePluginUsageBatchAck,
  type PluginUsageBatch,
  parsePluginUsageBucketAck,
  parsePluginUsageCapabilities,
  parsePluginUsageOperationsAck,
  parsePluginAuthorUsage,
  PLUGIN_USAGE_BUCKET_FORMAT,
  PLUGIN_USAGE_BUCKET_FORMAT_V2,
  PLUGIN_USAGE_BUCKET_FORMAT_V3,
  PLUGIN_USAGE_KINDS,
  PLUGIN_INSTALL_SOURCES,
  PLUGIN_USAGE_OPERATIONS_FORMAT,
  PLUGIN_USAGE_SOURCES,
  type PluginUsageBucket,
  type PluginUsageBucketFormat,
  type PluginUsageBucketV3,
  type PluginUsageCapabilities,
  type PluginUsageEventInput,
  type PluginUsageOperationFact,
  type PluginUsageOperationInput,
  type PluginUsageAck,
  parsePluginCatalogPage,
  PluginProtocolError,
  pluginCatalogPublisherGroup,
  parsePluginReadPage,
  parsePluginRecommendations,
  parsePluginResolveRequest,
  parsePluginResolveResponse,
  parseReviewFeedback, type FeedbackWrite,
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

export interface PluginReviewRequestContext { token: string | null; currentToken?(): string | null; assertCurrent(): void }

const log = createLogger('plugin-market-api');
const PLUGIN_MARKET_API_TIMEOUT_MS = 15_000;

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

export class PluginMarketEndpointUnsupportedError extends Error {
  readonly code = 'PLUGIN_MARKET_ENDPOINT_UNSUPPORTED';
  constructor() {
    super('Plugin market server does not support paged reads');
    this.name = 'PluginMarketEndpointUnsupportedError';
  }
}

const LEGACY_SERVER_MEMO_MS = 10 * 60_000;
const BATCH_USAGE_MEMO_MS = 30 * 60_000;
const LEGACY_CURSOR_PREFIX = 'legacy:';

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
  timeoutMs?: number;
  serverRoot: string;
  signal?: AbortSignal;
  assertCurrent(): void;
}

interface UsageCapabilityContext extends UsageRequestContext {
  ownerScope: string;
}

type PluginCatalogRead = Omit<PluginCatalogPage, 'plugins'> & PluginMarketSortFields & {
  plugins: Array<VisiblePluginSummary & Pick<PluginMarketItem, 'sortValue'>>;
  legacyQueryPlugins?: VisiblePluginSummary[];
};

function usageBucketPayload(bucket: PluginUsageBucket, format: PluginUsageBucketFormat) {
  const { eventId, releaseId, bucketStart, count } = bucket;
  const base = { eventId, releaseId, bucketStart, count };
  if (format === PLUGIN_USAGE_BUCKET_FORMAT) return base;
  const v3 = format === PLUGIN_USAGE_BUCKET_FORMAT_V3;
  const { kind, source, failedCount, purpose, projection } = bucket as PluginUsageBucketV3;
  if ((kind === 'interaction' ? !v3 : !PLUGIN_USAGE_KINDS.includes(kind)) ||
      (projection !== undefined && (!v3 || (projection !== 'market' && !(projection === 'legacy' && kind === 'control-point')))) ||
      (v3 && purpose !== 'functional' && purpose !== 'unclassified') || !PLUGIN_USAGE_SOURCES.includes(source))
    throw new Error('Invalid plugin usage bucket dimensions');
  if (failedCount !== undefined && (
    (!v3 && kind !== 'tool' && kind !== 'execution') ||
    !Number.isSafeInteger(failedCount) || failedCount < 0 || failedCount > count
  )) throw new Error('Invalid plugin usage failure count');
  return { ...base, kind, source, ...(v3 ? { purpose } : {}), ...(projection ? { projection } : {}),
    ...(failedCount !== undefined ? { failedCount } : {}) };
}

function operationPayload({ kind, installSource, installAttribution }: PluginUsageOperationFact): PluginUsageOperationFact {
  if (kind !== 'install') return { kind };
  if (installAttribution) {
    const { channel, behavior, initiator, agentSource } = installAttribution;
    return { kind, installAttribution: { channel, behavior, initiator, ...(agentSource ? { agentSource } : {}) } };
  }
  if (!installSource || !PLUGIN_INSTALL_SOURCES.includes(installSource)) throw new Error('Invalid plugin install source');
  return { kind, installSource };
}

export class PluginMarketApi {
  private readonly legacyServerUntil = new Map<string, number>();
  private usageProbe?: {
    key: string;
    expiresAt: number;
    pending: Promise<PluginUsageCapabilities | undefined>;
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
      const response = await this.fetcher<T>(apiPath, options);
      marketOperation()?.check();
      return response;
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
        marketOperation()?.check();
        observedRetryAt = retryAt;
        observedBaseUrl = servedBaseUrl;
        options.onRetryAfter?.(retryAt, servedBaseUrl);
        hooks.onRateLimited?.({ retryAt, servedBaseUrl });
      },
    };
    try {
      const response = await this.fetcher<T>(apiPath, wrappedOptions);
      marketOperation()?.check();
      return response;
    } catch (error) {
      marketOperation()?.check();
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
      ...marketRequestOptions(), cache: 'no-store',
      headers: { [CINDY_CLIENT_VERSION_HEADER]: this.getClientVersion(),
        'x-cindy-plugin-migrations': 'simulator-id-v1' },
      timeoutMs: PLUGIN_MARKET_API_TIMEOUT_MS,
    };
  }

  private async reviewRequest(pluginId: string | null, suffix: string, method: string, context: PluginReviewRequestContext & { dispatched?(): void }, body?: PutMyPluginReview | FeedbackWrite): Promise<unknown> {
    context.assertCurrent();
    const request = (token: string | null) => this.fetcher<unknown>(pluginId === null
      ? '/api/plugins/review-feedback' + (suffix.startsWith('?watch=') ? suffix : '') : `/api/plugins/${encodeURIComponent(pluginId)}/reviews${suffix}`, {
      ...this.requestOptions(), method, token, skipAutoRefresh: true, skipSessionInvalidation: true,
      allowedRedactedErrorCodes: [...PLUGIN_MARKET_PASSTHROUGH_ERROR_CODES, 'TOKEN_EXPIRED'],
      beforeDispatch: () => { context.assertCurrent(); context.dispatched?.(); },
      bodyFactory: () => { context.assertCurrent(); context.dispatched?.(); return body; },
    });
    let response: unknown;
    try { response = await request(context.token); }
    catch (error) {
      context.assertCurrent();
      if (!marketOperation() || method !== 'GET' || !context.token || httpStatus(error) !== 401 ||
          (error as { code?: string }).code !== 'TOKEN_EXPIRED') throw error;
      if (!context.currentToken || !(await refreshMarketCredential(context.assertCurrent, async () => false)))
        throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in again to read reviews');
      const token = context.currentToken();
      if (!token) throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in again to read reviews');
      response = await request(token);
    }
    context.assertCurrent();
    return response;
  }

  async feedback(pluginId: string | null, ids: string[], context: PluginReviewRequestContext, page?: import('@cindy/plugin-protocol').FeedbackOptions) {
    const suffix = page && 'watch' in page ? '?watch=' + encodeURIComponent(page.watch)
      : '/feedback?ids=' + ids.join(',') + (!page ? '' : 'before' in page ? '&before=' + page.before
        : 'after' in page ? '&after=' + page.after : '&recent=1');
    try {
      const result = await this.reviewRequest(pluginId, suffix, 'GET', context);
      return result == null && page && 'watch' in page ? null : parseReviewFeedback(result);
    } catch (error) {
      if (page && 'watch' in page && (error as { code?: string })?.code === 'EMPTY_RESPONSE' && httpStatus(error) === 200) {
        return null;
      }
      throw error;
    }
  }

  async writeFeedback(input: FeedbackWrite, context: PluginReviewRequestContext) {
    const result = await this.reviewRequest(input.pluginId, '/feedback', 'PUT', context, input);
    if (!result || typeof result !== 'object' || !('applied' in result) || result.applied !== true) {
      throwIpcError('INVALID_PARAMS', 'Invalid feedback response');
    }
    return true;
  }

  async reviews(
    pluginId: string,
    cursor: string | null,
    context: PluginReviewRequestContext,
    textOnly?: boolean,
    options?: { unreplied?: boolean; sort?: 'latest' | 'activity'; limit?: number },
  ) {
    const limit = options?.limit ?? 20;
    const query = new URLSearchParams({ limit: String(limit) });
    if (textOnly !== undefined) query.set('textOnly', String(textOnly));
    if (options?.unreplied !== undefined) query.set('unreplied', String(options.unreplied));
    if (options?.sort !== undefined) query.set('sort', options.sort);
    if (cursor) query.set('cursor', cursor);
    return parsePluginReviewsPage(await this.reviewRequest(pluginId, `?${query}`, 'GET', context));
  }
  async myReview(pluginId: string, context: PluginReviewRequestContext) {
    return parseMyPluginReview(await this.reviewRequest(pluginId, '/mine', 'GET', context));
  }
  async putMyReview(pluginId: string, input: PutMyPluginReview, context: PluginReviewRequestContext) {
    const draft = parsePutMyPluginReview(input);
    let admitted = false;
    const guarded = { ...context, assertCurrent: () => context.assertCurrent(), dispatched() { admitted = true; } };
    try {
      return parsePutMyPluginReviewResponse(await this.reviewRequest(pluginId, '/mine', 'PUT', guarded, draft));
    } catch (error) {
      context.assertCurrent();
      if (!admitted || httpStatus(error)) throw error;
      const { review } = await this.myReview(pluginId, context);
      if (!review || review.version !== draft.installedVersion || review.text !== draft.text ||
          review.stars !== draft.stars || review.anonymous !== draft.anonymous) throw error;
      const { summary } = await this.reviews(pluginId, null, context);
      context.assertCurrent();
      return { review, summary };
    }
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
      counts: String(options.counts !== false), usage: 'none', organizationAdopted: 'include', usageMetric: 'calls-v3' });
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
    for (const plugin of page.plugins) delete plugin.usageStatistics;
    if (page.filterApplied !== undefined && page.filterApplied !== options.filter)
      throw new PluginProtocolError('Catalog filter acknowledgement does not match the request');
    if (!options.sort) return page;
    const sortFields = parsePluginMarketSortFields(response);
    const metric = sortFields.sorts?.find(option => option.key === sortFields.sort)?.metric;
    if (!metric) return { ...page, ...sortFields };
    const { plugins: rawPlugins } = response as { plugins: Array<{ sortValue?: unknown }> };
    const callsConfirmed = (response as { usageMetric?: unknown }).usageMetric === 'calls-v3';
    const plugins = page.plugins.map((plugin, index) => {
      if (sortFields.sort === 'trending' && (!callsConfirmed || plugin.scope === 'personal')) return plugin;
      const sortValue = parsePluginMarketSortValue(rawPlugins[index]?.sortValue, metric.kind);
      return sortValue === undefined ? plugin : { ...plugin, sortValue };
    });
    return { ...page, ...sortFields, plugins };
  }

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
      const status = httpStatus(error);
      if (status !== 404 && status !== 405) throw error;
      this.rememberLegacyServer();
      return this.legacyResolve(targets, query);
    }
  }

  private async legacyResolve(targets: PluginResolveTarget[], query?: string): Promise<PluginResolveResponse> {
    const catalog = await this.listAll();
    const matching = query?.trim() ? new Set((await this.listAll(query.trim())).plugins.map(plugin => plugin.id)) : null;
    const orgSlug = catalog.currentOrganization?.orgSlug ?? null;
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
        delete plugin.usageStatistics;
        plugins.push(plugin);
      }
      for (const removal of response.removals) {
        if (!removalsByPluginId.has(removal.pluginId)) {
          removalsByPluginId.set(removal.pluginId, removal);
        }
      }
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

  async detail(
    pluginId: string,
    options?: { readmeLocale?: string; includeUpdates?: boolean; usage?: 'none' | 'week' },
  ): Promise<GetPluginResponse['plugin'] & { updates?: PluginMarketUpdate[] }> {
    const search = new URLSearchParams({ usage: options?.usage ?? 'none' });
    if (options?.usage === 'week') search.set('usageMetric', 'calls-v3');
    if (options?.readmeLocale) search.set('readmeLocale', options.readmeLocale);
    if (options?.includeUpdates) search.set('includeUpdates', 'true');
    const response = await this.fetchWithRateLimit<unknown>(
      `/api/plugins/${encodeURIComponent(pluginId)}${search.size ? `?${search}` : ''}`,
      this.requestOptions(),
    );
    const { plugin } = parseGetPluginResponse(response, this.objectUrlOptions());
    if (options?.usage === 'week' && (response as { usageMetric?: unknown }).usageMetric !== 'calls-v3') {
      delete plugin.usageStatistics;
    }
    const manifestWhenToUse = plugin.currentRelease.manifest.whenToUse
      ?.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
      .trim();
    const whenToUse = plugin.whenToUse ?? manifestWhenToUse;
    const detail = whenToUse && whenToUse.length <= GHOST_MANIFEST_SUMMARY_MAX_CHARS ? { ...plugin, whenToUse } : plugin;
    if (!options?.includeUpdates) return detail;
    const { updates } = response as { updates?: unknown };
    return { ...detail, updates: parsePluginUpdates(updates) };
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
      timeoutMs: context.timeoutMs ?? 5_000,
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
        }).then(capabilities => {
          entry.expiresAt = this.now() + (capabilities?.batchUsageVersion === 1 ? BATCH_USAGE_MEMO_MS : LEGACY_SERVER_MEMO_MS);
          return capabilities;
        }).finally(() => {
          entry.settled = true;
        }),
      };
      void entry.pending.catch(() => {});
      probe = this.usageProbe = entry;
    }
    const result = await this.awaitUsageProbe(probe, context.signal);
    context.assertCurrent();
    return result;
  }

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
    const payload = buckets.map(bucket => usageBucketPayload(bucket, format));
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

  invalidateUsageCapabilities(context: UsageCapabilityContext): void {
    if (this.usageProbe?.key === JSON.stringify([context.ownerScope, context.serverRoot])) {
      this.usageProbe = undefined;
    }
  }

  async reportUsageBatch(batch: PluginUsageBatch, context: UsageRequestContext) {
    const { format, family } = batch;
    const items = family === 'usage'
      ? batch.items.map(row => ({ pluginId: row.pluginId, firstAt: row.firstAt, ...usageBucketPayload(row, PLUGIN_USAGE_BUCKET_FORMAT_V2) }))
      : batch.items.map(row => ({ eventId: row.eventId, pluginId: row.pluginId, releaseId: row.releaseId,
        occurredAt: row.occurredAt, ...operationPayload(row) }));
    const response = await this.fetcher<unknown>('/api/plugins/usage/batch', {
      ...this.usageRequestOptions(context),
      method: 'POST',
      bodyFactory: () => {
        context.assertCurrent();
        return { format, family, items };
      },
    });
    context.assertCurrent();
    return parsePluginUsageBatchAck(response, batch);
  }

  async reportUsageOperations(events: PluginUsageOperationInput[], context: UsageRequestContext) {
    const payload = events.map(row => ({ eventId: row.eventId, pluginId: row.pluginId, releaseId: row.releaseId,
      day: row.day, ...operationPayload(row) }));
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
