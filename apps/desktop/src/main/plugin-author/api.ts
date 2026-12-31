import { z } from 'zod';

import {
  cancelledReleaseSchema,
  COLLEAGUE_LOOKUP_MAX,
  maintainerAddedSchema,
  maintainerListSchema,
  colleagueSearchSchema,
  departmentListSchema,
  departmentMembersSchema,
  personalPluginDetailSchema,
  publishContextSchema,
  visibilityAudienceSchema,
  type AuthorVisibilityAudience,
  personalPluginChangesSchema,
  personalPluginListSchema,
  personalPluginReviewReadsSchema,
  personalReleaseListSchema,
  type AuthorDepartment,
  type Colleague,
  type PersonalPluginChanges,
  type PersonalPluginDetail,
  type PersonalPublishContext,
  type PersonalPluginPage,
  type PersonalPluginReviewReadInput,
  type PersonalPluginReviewReads,
  type PersonalPluginSummary,
  type PersonalPluginUpdate,
  type PersonalReleasePage,
  type PluginMaintainer,
} from '../../shared/pluginAuthor.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { ServerApiError, type ApiFetchOptions } from '../serverApiClient.js';

const AUTHOR_API_TIMEOUT_MS = 15_000;
const MAX_LIST_PAGES = 20;
const LIST_PAGE_LIMIT = 100;

export const PLUGIN_AUTHOR_ERROR_CODES = [
  'NOT_FOUND',
  'PLUGIN_NOT_FOUND',
  'RELEASE_NOT_FOUND',
  'INVALID_PARAMS',
  'FORBIDDEN',
  'ORG_CONTEXT_REQUIRED',
  'RATE_LIMITED',
  'PLUGIN_ARCHIVED',
  'PLUGIN_DISABLED_BY_ADMIN',
  'PLUGIN_REVIEW_REQUIRED',
  'PLUGIN_REVIEW_STATE_CHANGED',
  'PLUGIN_REVIEW_FINAL',
  'COMMON_PLUGIN_MANAGED',
  'PLUGIN_REPOSITORY_MANAGED',
  'PLUGIN_GHOST_ID_CONFLICT',
  'PLUGIN_AUDIENCE_VALIDATION_UNAVAILABLE',
  'VISIBILITY_CHANGED',
  'PLUGIN_MEMBER_LOOKUP_UNAVAILABLE',
] as const;

export class PluginAuthorUnsupportedError extends Error {
  constructor() {
    super('Plugin author APIs are not available on this server');
    this.name = 'PluginAuthorUnsupportedError';
  }
}

export type AuthorFetch = <T>(apiPath: string, options: ApiFetchOptions) => Promise<T>;

export interface PluginAuthorApiDeps {
  fetch: AuthorFetch;
  pluginBaseUrl(): string;
  authBaseUrl(): string;
  clientVersion(): string;
  ownerKey(): string | null;
}

export function isUnsupportedAuthorRoute(error: unknown): boolean {
  return (
    error instanceof ServerApiError &&
    (error.statusCode === 404 || error.statusCode === 405) &&
    error.code !== 'PLUGIN_NOT_FOUND'
  );
}

function pluginPath(pluginId: string): string {
  return `/api/personal/plugins/${encodeURIComponent(pluginId)}`;
}

export class PluginAuthorApi {
  constructor(private readonly deps: PluginAuthorApiDeps) {}

  private owner(): string {
    const owner = this.deps.ownerKey();
    if (!owner) throwIpcError('PERMISSION_DENIED', 'Organization membership required');
    return owner;
  }

  private async request<S extends z.ZodTypeAny>(
    base: 'plugin' | 'auth',
    apiPath: string,
    schema: S,
    logLabel: string,
    init: {
      method?: string;
      body?: unknown;
      signal?: AbortSignal;
      expectedErrors?: Array<{ status: number; code?: string }>;
    } = {},
  ): Promise<z.infer<S>> {
    const owner = this.owner();
    const raw = await this.deps.fetch<unknown>(apiPath, {
      baseUrl: base === 'plugin' ? this.deps.pluginBaseUrl : this.deps.authBaseUrl,
      method: init.method ?? 'GET',
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
      headers: { 'x-cindy-version': this.deps.clientVersion() },
      cache: 'no-store',
      timeoutMs: AUTHOR_API_TIMEOUT_MS,
      redactErrorDetails: true,
      logLabel,
      allowedRedactedErrorCodes: PLUGIN_AUTHOR_ERROR_CODES,
      beforeHop: () => {
        if (this.deps.ownerKey() !== owner) throwIpcError('OWNER_CHANGED', 'Account changed');
      },
      expectedErrors: init.expectedErrors ?? [{ status: 404, code: 'NOT_FOUND' }],
    });
    if (this.deps.ownerKey() !== owner) throwIpcError('OWNER_CHANGED', 'Account changed');
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throwIpcError('PRECONDITION_FAILED', 'Invalid plugin author response');
    return parsed.data;
  }

  async listPages(cursor: string | null = null, signal?: AbortSignal): Promise<PersonalPluginPage> {
    const plugins: PersonalPluginSummary[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const query = new URLSearchParams({ limit: String(LIST_PAGE_LIMIT) });
      if (cursor) query.set('cursor', cursor);
      let response: z.infer<typeof personalPluginListSchema>;
      try {
        response = await this.request('plugin', `/api/personal/plugins?${query}`, personalPluginListSchema,
          '/api/personal/plugins', { signal });
      } catch (error) {
        if (isUnsupportedAuthorRoute(error)) throw new PluginAuthorUnsupportedError();
        throw error;
      }
      plugins.push(...response.plugins);
      cursor = response.nextCursor;
      if (!cursor) return { plugins, nextCursor: null };
      if (seen.has(cursor)) throwIpcError('PRECONDITION_FAILED', 'Repeated plugin author cursor');
      seen.add(cursor);
    }
    return { plugins, nextCursor: cursor };
  }

  async changes(signal?: AbortSignal): Promise<PersonalPluginChanges> {
    return this.request('plugin', '/api/personal/plugins/changes', personalPluginChangesSchema,
      '/api/personal/plugins/changes', { signal });
  }

  async reviewReads(signal?: AbortSignal): Promise<PersonalPluginReviewReads> {
    return this.request('plugin', '/api/personal/plugins/review-reads', personalPluginReviewReadsSchema,
      '/api/personal/plugins/review-reads', { signal, expectedErrors: [{ status: 404 }, { status: 405 }] });
  }

  async markReviewReads(reads: PersonalPluginReviewReadInput[]): Promise<PersonalPluginReviewReads> {
    return this.request('plugin', '/api/personal/plugins/review-reads', personalPluginReviewReadsSchema,
      '/api/personal/plugins/review-reads', { method: 'PUT', body: { reads }, expectedErrors: [{ status: 404 }, { status: 405 }] });
  }

  async visibilitySummary(ghostId: string, signal?: AbortSignal) {
    const route = '/api/personal/plugins/publish-context';
    const count = z.number().int().nonnegative();
    const current = z.object({ type: z.enum(['all', 'matchAny']), emails: count, members: count, departments: count, roles: count });
    return this.request('plugin', route + '?' + new URLSearchParams({ ghostId, purpose: 'visibility-summary' }),
      z.union([z.object({ exists: z.literal(false), current: z.null() }), z.object({ exists: z.literal(true), current })]),
      route, { signal });
  }

  async publishContext(ghostId: string, signal?: AbortSignal, purpose?: 'visibility'): Promise<PersonalPublishContext> {
    return this.request('plugin', `/api/personal/plugins/publish-context?${new URLSearchParams({ ghostId, ...(purpose ? { purpose } : {}) })}`,
      publishContextSchema, '/api/personal/plugins/publish-context', { signal });
  }

  async updateVisibility(
    pluginId: string,
    authority: 'author' | 'admin',
    body: { visibilityAudience: AuthorVisibilityAudience; expectedVisibilityRevision: string },
    signal?: AbortSignal,
  ): Promise<AuthorVisibilityAudience> {
    const route = authority === 'admin' ? '/api/org/plugins/' + encodeURIComponent(pluginId) : pluginPath(pluginId);
    const response = await this.request('plugin', route, z.object({ plugin: z.object({ visibilityAudience: visibilityAudienceSchema }) }),
      '/api/plugins/visibility', { method: 'PATCH', body, signal });
    return response.plugin.visibilityAudience;
  }

  async detail(pluginId: string, signal?: AbortSignal): Promise<PersonalPluginDetail> {
    const response = await this.request('plugin', pluginPath(pluginId),
      personalPluginDetailSchema, '/api/personal/plugins/detail', { signal });
    if (response.plugin.id !== pluginId) throwIpcError('PRECONDITION_FAILED', 'Plugin author response mismatch');
    return response.plugin;
  }

  async update(pluginId: string, update: PersonalPluginUpdate): Promise<PersonalPluginDetail> {
    const response = await this.request('plugin', pluginPath(pluginId), personalPluginDetailSchema,
      '/api/personal/plugins/update', { method: 'PATCH', body: update });
    if (response.plugin.id !== pluginId) throwIpcError('PRECONDITION_FAILED', 'Plugin author response mismatch');
    return response.plugin;
  }

  async releases(pluginId: string, cursor?: string): Promise<PersonalReleasePage> {
    const query = new URLSearchParams({ limit: '50' });
    if (cursor) query.set('cursor', cursor);
    return this.request('plugin', `${pluginPath(pluginId)}/releases?${query}`, personalReleaseListSchema,
      '/api/personal/plugins/releases');
  }

  async cancelReview(pluginId: string, releaseId: string): Promise<void> {
    const response = await this.request('plugin',
      `${pluginPath(pluginId)}/releases/${encodeURIComponent(releaseId)}/cancel-review`, cancelledReleaseSchema,
      '/api/personal/plugins/cancel-review', { method: 'POST', body: {} });
    if (response.release.id !== releaseId) throwIpcError('PRECONDITION_FAILED', 'Plugin author response mismatch');
  }

  async maintainers(pluginId: string): Promise<PluginMaintainer[]> {
    const response = await this.request('plugin', `${pluginPath(pluginId)}/maintainers`, maintainerListSchema,
      '/api/personal/plugins/maintainers');
    return response.maintainers;
  }

  async addMaintainer(pluginId: string, membershipId: string): Promise<PluginMaintainer> {
    try {
      const response = await this.request('plugin', `${pluginPath(pluginId)}/maintainers`, maintainerAddedSchema,
        '/api/personal/plugins/maintainers', { method: 'POST', body: { membershipId } });
      return response.maintainer;
    } catch (error) {
      if (error instanceof ServerApiError && error.code === 'PLUGIN_GHOST_ID_CONFLICT') {
        throwIpcError('PLUGIN_MAINTAINER_EXISTS', 'Already a maintainer');
      }
      throw error;
    }
  }

  async removeMaintainer(pluginId: string, authorizationId: string): Promise<void> {
    try {
      await this.request('plugin', `${pluginPath(pluginId)}/maintainers/${encodeURIComponent(authorizationId)}`,
        z.unknown(), '/api/personal/plugins/maintainers', { method: 'DELETE' });
    } catch (error) {
      if (error instanceof ServerApiError && error.code === 'EMPTY_RESPONSE' && error.statusCode === 204) return;
      throw error;
    }
  }

  async departments(signal?: AbortSignal): Promise<AuthorDepartment[]> {
    const response = await this.request('auth', '/api/me/skill-audience-departments', departmentListSchema,
      '/api/me/skill-audience-departments', { signal });
    return response.departments;
  }

  async departmentMembers(departmentId: string, page: number, signal?: AbortSignal) {
    const query = new URLSearchParams({ departmentId, page: String(page) });
    return this.request('auth', `/api/me/colleagues?${query}`, departmentMembersSchema,
      '/api/me/colleagues', { signal });
  }

  async searchColleagues(q: string, signal?: AbortSignal): Promise<Colleague[]> {
    const query = new URLSearchParams({ q });
    const response = await this.request('auth', `/api/me/colleagues?${query}`, colleagueSearchSchema,
      '/api/me/colleagues', { signal });
    return response.members;
  }

  async lookupColleagues(membershipIds: readonly string[], signal?: AbortSignal): Promise<Colleague[]> {
    const unique = [...new Set(membershipIds)];
    const members: Colleague[] = [];
    for (let index = 0; index < unique.length; index += COLLEAGUE_LOOKUP_MAX) {
      const response = await this.request('auth', '/api/me/colleagues/lookup', colleagueSearchSchema,
        '/api/me/colleagues/lookup', {
          method: 'POST',
          body: { membershipIds: unique.slice(index, index + COLLEAGUE_LOOKUP_MAX) },
          signal,
        });
      members.push(...response.members);
    }
    return members;
  }
}
