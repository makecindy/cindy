import { isDepartmentOnlyAudience, isMissingSkillAudienceRoute, parseSkillAudience, skillAudienceFromServer, skillAudienceRequest, type SkillAudience } from '../../shared/skillhubAudience.js';
import { ServerApiError, type ApiFetchOptions } from '../serverApiClient';
import { mapHubSkillInfoToDesktopInfo, type HubSkillInfoForDesktop } from './infoMapping';
import { buildSkillhubSyncResponse, type SkillhubBatchDetailResponse, type SkillhubSyncRef } from './syncMapping';
import { registryService } from './registry';
import { createLogger } from '../logger';
import { skillhubCatalogKey, withSkillhubCatalogScope, type SkillhubCatalogScope } from '../../shared/skillhubCatalog';

const SKILLHUB_SYNC_BATCH_SIZE = 100;
const SKILLHUB_SYNC_CONCURRENCY = 4;
const HUB_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,127}$/;
const log = createLogger('skillhub:marketService');

export type SkillhubMarketFetcher = <T>(apiPath: string, opts?: Omit<ApiFetchOptions, 'baseUrl'>) => Promise<T>;

interface SkillhubInstalledSkillForHub {
  slug: string;
  version: string;
}

interface SkillhubUserDepartmentsResponse {
  departments?: Array<{ deptId: string; name: string; path: string }>;
  firstLevelDepts?: Array<{ deptId: string; name: string }>;
  allDeptIds?: string[];
}

function mapFirstLevelDepartments(
  firstLevelDepts: readonly { deptId: string; name: string }[] | undefined,
): { ids: string[]; names: string[] } {
  const ids: string[] = [];
  const names: string[] = [];
  const seen = new Set<string>();

  for (const dept of firstLevelDepts ?? []) {
    if (seen.has(dept.deptId)) continue;
    seen.add(dept.deptId);
    ids.push(dept.deptId);
    names.push(dept.name);
  }

  return { ids, names };
}

export interface SkillhubMarketServiceOptions {
  fetch?: SkillhubMarketFetcher;
  assertWriteAllowed?: () => void | Promise<void>;
  assertVisibilityAllowed?: (visibility: 'private' | 'shared' | 'public') => void | Promise<void>;
  updateRegistryCatalogScope?: (
    name: string,
    scope: SkillhubCatalogScope | undefined,
    previousScope: SkillhubCatalogScope | undefined,
  ) => Promise<void>;
}

export interface ListMarketParams {
  cursor?: string;
  limit?: number;
  sort?: 'trending' | 'downloads' | 'updated_at' | 'created_at';
  q?: string;
  scope?: 'all' | 'market' | 'team';
  mine?: boolean;
  available?: boolean;
  category?: string;
  installedSkills?: unknown;
}

export interface UpdatePublishedFields {
  displayName?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  contentLocale?: 'zh-CN' | 'zh-TW' | 'en' | 'ja' | 'ko';
  visibility?: 'private' | 'shared' | 'public';
  teamSlug?: string | null;
}

export interface SetPublishedVisibilityParams {
  name: string;
  visibility: 'private' | 'shared' | 'public';
  previousCatalogScope?: SkillhubCatalogScope;
  teamSlug?: string;
  visibleSlugs?: string[];
  audience?: SkillAudience;
  expectedUpdatedAt?: string;
  replaceIdentityAudience?: boolean;
}

export interface SkillVisibilityUpdateResult {
  slug: string;
  visibility: 'private' | 'shared' | 'public';
  requestedVisibility?: 'public';
  reviewStatus?: 'pending';
}

function rejectMarketWrite(): never {
  throw new ServerApiError('UNSUPPORTED_CAPABILITY', 0, 'SkillHub market writes are not enabled');
}

export class SkillhubMarketService {
  private readonly fetch: SkillhubMarketFetcher;
  private readonly assertWriteAllowed: () => void | Promise<void>;
  private readonly assertVisibilityAllowed: (visibility: 'private' | 'shared' | 'public') => void | Promise<void>;
  private readonly updateRegistryCatalogScope: (
    name: string,
    scope: SkillhubCatalogScope | undefined,
    previousScope: SkillhubCatalogScope | undefined,
  ) => Promise<void>;

  constructor(options: SkillhubMarketServiceOptions & { fetch: SkillhubMarketFetcher }) {
    this.fetch = options.fetch;
    this.assertWriteAllowed = options.assertWriteAllowed ?? rejectMarketWrite;
    this.assertVisibilityAllowed = options.assertVisibilityAllowed ?? rejectMarketWrite;
    this.updateRegistryCatalogScope = options.updateRegistryCatalogScope
      ?? registryService.updateCatalogScopeForSkill;
  }

  async sync(
    params: { skills?: unknown; slugs?: string[] } | undefined,
    options?: { signal?: AbortSignal },
  ) {
    const refs = normalizeSkillhubSyncRefs(params?.skills ?? params?.slugs);
    const grouped = new Map<SkillhubCatalogScope | undefined, string[]>();
    for (const ref of refs.filter(({ slug }) => isValidHubSlug(slug))) {
      const scope = ref.catalogScope;
      const slugs = grouped.get(scope);
      if (slugs) slugs.push(ref.slug);
      else grouped.set(scope, [ref.slug]);
    }
    const batches = [...grouped.entries()].flatMap(([catalogScope, slugs]) =>
      chunkSkillhubSlugs(slugs).map((batch) => ({ catalogScope, slugs: batch }))
    );
    const requests = batches.length > 0 ? batches : [{ catalogScope: 'market' as const, slugs: [] }];
    const detailResponses = await mapWithConcurrencyLimit(requests, async ({ catalogScope, slugs }) => ({
      catalogScope,
      response: await this.fetchSkillhubBatchDetail(slugs, catalogScope, options?.signal),
    }), SKILLHUB_SYNC_CONCURRENCY, options?.signal);
    return buildSkillhubSyncResponse(refs, detailResponses);
  }

  async listMarket(params: ListMarketParams | undefined) {
    const page = params?.cursor ? Number(params.cursor) : 1;
    const pageSize = params?.limit ?? 24;
    const installedSkills = normalizeInstalledSkillsForHub(params?.installedSkills);
    const search = new URLSearchParams();
    search.set('page', String(page));
    search.set('pageSize', String(pageSize));
    if (params?.sort) search.set('sort', params.sort);
    if (params?.sort) search.set('order', 'desc');
    if (params?.q) search.set('q', params.q);
    if (params?.category) search.set('category', params.category);

    if (params?.mine) {
      const hubResult = await this.fetch<{ items: HubSkillInfoForDesktop[]; total: number }>(
        `/api/skills-hub/users/published?${search.toString()}`,
      );
      const items = (hubResult.items ?? []).map((item) => mapHubSkillInfoToDesktopInfo(item, { forceMine: true }));
      const hasMore = page * pageSize < hubResult.total;
      return {
        success: true as const,
        items,
        nextCursor: hasMore ? String(page + 1) : null,
      };
    }

    search.set('scope', params?.scope ?? 'all');
    const qs = search.toString();
    const hubResult = await this.fetch<{ items: HubSkillInfoForDesktop[]; total: number }>(
      params?.available
        ? `/api/skills-hub/skills/list?${qs}`
        : `/api/skills-hub/skills?${qs}`,
      params?.available
        ? { method: 'POST', body: { installedSkills: installedSkills ?? [] } }
        : undefined,
    );

    const catalogScope = params?.scope === 'team' ? 'team' : 'market';
    const items = (hubResult.items ?? []).map((item) => mapHubSkillInfoToDesktopInfo(item, { catalogScope }));
    const hasMore = page * pageSize < hubResult.total;
    return {
      success: true as const,
      items,
      nextCursor: hasMore ? String(page + 1) : null,
    };
  }

  async info(name: string, catalogScope?: SkillhubCatalogScope) {
    const hub = await this.fetch<(HubSkillInfoForDesktop & { deleted?: false }) | { deleted: true }>(
      withSkillhubCatalogScope(`/api/skills-hub/skills/${encodeURIComponent(name)}`, catalogScope),
    );
    if (hub.deleted === true) {
      return { success: true as const, deleted: true as const };
    }
    const info = mapHubSkillInfoToDesktopInfo(hub, { catalogScope });
    return { success: true as const, info };
  }

  async getPublishedFiles({ name, version, catalogScope, includeHashes }: { name: string; version?: string; catalogScope?: SkillhubCatalogScope; includeHashes?: boolean }) {
    const search = new URLSearchParams();
    if (version) search.set('version', version);
    if (includeHashes) search.set('includeHashes', '1');
    const qs = search.size ? `?${search}` : '';
    const result = await this.fetch<{
      slug: string;
      version: string;
      files: Array<{ path: string; size: number; language: string; truncated: boolean; sha256?: string }>;
    }>(withSkillhubCatalogScope(`/api/skills-hub/skills/${encodeURIComponent(name)}/files${qs}`, catalogScope));
    return { success: true as const, ...result };
  }

  async readPublishedFile({ name, path: filePath, version, catalogScope }: { name: string; path: string; version?: string; catalogScope?: SkillhubCatalogScope }) {
    const search = new URLSearchParams({ path: filePath });
    if (version) search.set('version', version);
    const result = await this.fetch<{
      path: string;
      size: number;
      language: string;
      truncated: boolean;
      content: string;
    }>(withSkillhubCatalogScope(`/api/skills-hub/skills/${encodeURIComponent(name)}/file?${search.toString()}`, catalogScope));
    return { success: true as const, file: result };
  }

  async listPublishedVersions(name: string, catalogScope?: SkillhubCatalogScope) {
    const versions = await this.fetch<unknown[]>(
      withSkillhubCatalogScope(`/api/skills-hub/skills/${encodeURIComponent(name)}/versions`, catalogScope),
    );
    return { success: true as const, versions };
  }

  async updatePublished(name: string, fields: UpdatePublishedFields) {
    await this.assertWriteAllowed();
    if (fields.visibility) await this.assertVisibilityAllowed(fields.visibility);
    const result = await this.fetch<unknown>(
      `/api/skills-hub/skills/${encodeURIComponent(name)}`,
      { method: 'PATCH', body: fields },
    );
    return { success: true as const, result };
  }

  async deletePublished(name: string) {
    await this.assertWriteAllowed();
    const result = await this.fetch<unknown>(
      `/api/skills-hub/skills/${encodeURIComponent(name)}`,
      { method: 'DELETE' },
    );
    return { success: true as const, result };
  }

  async unpublishPublished(name: string) {
    await this.assertWriteAllowed();
    const result = await this.fetch<unknown>(
      `/api/skills-hub/skills/${encodeURIComponent(name)}/unpublish`,
      { method: 'POST' },
    );
    return { success: true as const, result };
  }

  async setPublishedVisibility(
    { name, visibility, previousCatalogScope, teamSlug, visibleSlugs, audience, expectedUpdatedAt, replaceIdentityAudience }: SetPublishedVisibilityParams,
    { strictCatalogScope = false } = {},
  ) {
    await this.assertWriteAllowed();
    await this.assertVisibilityAllowed(visibility);
    const parsed = audience === undefined ? undefined : parseSkillAudience(audience);
    if (parsed === null || (parsed && (visibility !== 'shared' || !expectedUpdatedAt))
      || (replaceIdentityAudience && !parsed) || visibleSlugs?.length) {
      throw new ServerApiError('INVALID_PARAMS', 400, 'Invalid Skill audience');
    }
    const request = parsed ? skillAudienceRequest(parsed, replaceIdentityAudience) : null;
    const route = request ? '/' + request.version : '';
    const result = await this.fetch<SkillVisibilityUpdateResult>(
      '/api/skills-hub' + route + '/skills/' + encodeURIComponent(name) + '/set-visibility',
      {
        method: 'POST',
        body: {
          visibility,
          ...(teamSlug ? { teamSlug } : {}),
          ...(request ? { ...request.body, expectedUpdatedAt } : visibleSlugs ? { visibleSlugs } : {}),
        },
      },
    ).catch((error: unknown) => {
      if (parsed && error instanceof ServerApiError && isMissingSkillAudienceRoute(error)) {
        const code = isDepartmentOnlyAudience(parsed) ? 'HUB_404' : 'AUDIENCE_UNSUPPORTED';
        throw new ServerApiError(code, 404, 'Skill audience is unavailable');
      }
      throw error;
    });
    const effective = result?.visibility;
    const hasEffectiveVisibility = effective === 'private' || effective === 'shared' || effective === 'public';
    const pending = visibility === 'public' && result?.requestedVisibility === 'public' && result.reviewStatus === 'pending';
    const applied = effective === visibility && result?.requestedVisibility === undefined && result?.reviewStatus === undefined;
    if (!hasEffectiveVisibility || (!applied && !pending) || (result.slug !== undefined && result.slug !== name)) {
      throw new ServerApiError('REMOTE_RESULT_UNKNOWN', 200, 'The visibility response did not confirm the requested state');
    }
    const catalogScope = visibility === 'shared' ? 'team' as const : undefined;
    try {
      await this.updateRegistryCatalogScope(name, catalogScope, previousCatalogScope);
    } catch (error) {
      if (strictCatalogScope) throw error;
      log.warn(`[visibility] registry catalog scope update failed name=${name}:`, error);
    }
    return { success: true as const, result };
  }

  async getPublishedVisibility(name: string) {
    const result = await this.fetch<{
      sharedTeams?: Array<{ id: number; slug: string; name: string }>;
      visibleDepts?: string[];
      audienceMode?: 'all' | 'departments';
      visibilityAudience?: unknown;
      visibility?: 'shared' | 'public' | 'private';
      updatedAt?: string;
    }>(`/api/skills-hub/skills/${encodeURIComponent(name)}/visibility`);
    const audience = skillAudienceFromServer(result);
    const { visibility } = result;
    const invalidTier = visibility !== undefined && visibility !== 'shared' && visibility !== 'private' && visibility !== 'public';
    const legacyTeams = result.visibilityAudience === undefined && result.audienceMode === undefined
      && Array.isArray(result.sharedTeams) && result.sharedTeams.length > 0;
    const hasSelectors = result.visibilityAudience !== undefined || result.audienceMode !== undefined
      || result.visibleDepts !== undefined || result.sharedTeams !== undefined;
    if (invalidTier || (!audience && hasSelectors)) {
      log.warn('getPublishedVisibility', { stage: 'validate-response', code: 'AUDIENCE_UNSUPPORTED' });
      if (invalidTier || !legacyTeams) {
        throw new ServerApiError('AUDIENCE_UNSUPPORTED', 409, 'Unsupported Skill audience');
      }
    }
    return {
      success: true as const,
      sharedTeams: result.sharedTeams ?? [],
      visibleDepts: result.visibleDepts ?? [],
      ...(visibility ? { visibility } : {}),
      ...(audience ? { audience } : {}),
      ...(typeof result.updatedAt === 'string' ? { updatedAt: result.updatedAt } : {}),
    };
  }

  async getMyDepts() {
    const departments = await this.fetch<SkillhubUserDepartmentsResponse>(
      '/api/skills-hub/users/departments',
    );
    const firstLevel = mapFirstLevelDepartments(departments.firstLevelDepts);
    return {
      success: true as const,
      ids: firstLevel.ids,
      names: firstLevel.names,
    };
  }

  async listCategories(scope: SkillhubCatalogScope = 'market', includeEmpty = true) {
    const items = await this.fetch<Array<{
      slug: string;
      name: string;
      skillCount?: number;
      mySkillCount?: number;
      source?: 'platform';
      children?: Array<{
        slug: string;
        name: string;
        skillCount?: number;
        mySkillCount?: number;
      }>;
    }>>(`/api/skills-hub/categories?scope=${scope}${includeEmpty ? '' : '&includeEmpty=false'}`);
    const categories = flattenHubCategories(items ?? []);
    const totalCount = categories.reduce((s, c) => s + c.count, 0);
    const myTotalCount = categories.reduce((s, c) => s + c.myCount, 0);
    return { success: true as const, categories, totalCount, myTotalCount };
  }

  async listUserTeams() {
    const teams = await this.fetch<Array<{
      slug: string;
      name: string;
      type: string;
      source?: string | null;
      isPersonal?: boolean;
      myRole?: 'admin' | 'publisher' | 'viewer';
    }>>('/api/skills-hub/users/teams');
    return { success: true as const, teams };
  }

  async getScanStatus({ slug, version, catalogScope }: { slug: string; version?: string; catalogScope?: SkillhubCatalogScope }) {
    const path = `/api/skills-hub/skills/${encodeURIComponent(slug)}/scan${version ? `?version=${encodeURIComponent(version)}` : ''}`;
    const result = await this.fetch<{ status: string; rejectionReason?: string; gates?: unknown[]; scorecard?: unknown }>(
      withSkillhubCatalogScope(path, catalogScope),
      { cache: 'no-store', headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } },
    );
    return { success: true as const, ...result };
  }

  private fetchSkillhubBatchDetail(
    slugs: string[],
    catalogScope?: SkillhubCatalogScope,
    signal?: AbortSignal,
  ): Promise<SkillhubBatchDetailResponse> {
    return this.fetch<SkillhubBatchDetailResponse>(withSkillhubCatalogScope('/api/skills-hub/skills/batch-detail', catalogScope), {
      method: 'POST',
      body: { slugs },
      ...(signal ? { signal } : {}),
    });
  }
}

export const skillhubIpcError = (err: unknown) => ({
  success: false as const,
  error: err instanceof Error ? err.message : String(err),
  errorCode: err instanceof ServerApiError ? err.code : undefined,
});

export function normalizeSkillhubSlugs(slugs: unknown): string[] {
  return [...new Set((Array.isArray(slugs) ? slugs : []).filter(
    (slug): slug is string => typeof slug === 'string' && slug.length > 0 && slug.length <= 128,
  ))];
}

export function normalizeSkillhubSyncRefs(items: unknown): SkillhubSyncRef[] {
  const refs = Array.isArray(items) ? items : [];
  const byKey = new Map<string, SkillhubSyncRef>();
  for (const item of refs) {
    const raw = typeof item === 'string' ? { slug: item } : item;
    if (!raw || typeof raw !== 'object') continue;
    const slug = (raw as { slug?: unknown }).slug;
    if (typeof slug !== 'string' || slug.length === 0 || slug.length > 128) continue;
    const candidateScope = (raw as { catalogScope?: unknown }).catalogScope;
    const catalogScope = candidateScope === 'team' || candidateScope === 'market'
      ? candidateScope
      : undefined;
    byKey.set(skillhubCatalogKey(slug, catalogScope), { slug, catalogScope });
  }
  return [...byKey.values()];
}

function isValidHubSlug(slug: string): boolean {
  return HUB_SLUG_RE.test(slug);
}

function normalizeInstalledSkillsForHub(items: unknown): SkillhubInstalledSkillForHub[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const bySlug = new Map<string, string>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const slug = typeof raw.slug === 'string' ? raw.slug.trim() : '';
    const version = typeof raw.version === 'string' ? raw.version.trim() : '';
    if (!slug || slug.length > 128) continue;
    bySlug.set(slug, version);
  }
  return [...bySlug.entries()].map(([slug, version]) => ({ slug, version }));
}

async function mapWithConcurrencyLimit<T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
  limit: number,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const worker = async () => {
    while (!signal?.aborted) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (signal?.aborted) throw signal.reason ?? new Error('CANCELLED');
  return results;
}

function chunkSkillhubSlugs(slugs: string[]) {
  const chunks: string[][] = [];
  for (let i = 0; i < slugs.length; i += SKILLHUB_SYNC_BATCH_SIZE) {
    chunks.push(slugs.slice(i, i + SKILLHUB_SYNC_BATCH_SIZE));
  }
  return chunks;
}

type HubCategoryNode = {
  slug: string;
  name: string;
  skillCount?: number;
  mySkillCount?: number;
  source?: 'platform';
  children?: HubCategoryNode[];
};

function flattenHubCategories(nodes: HubCategoryNode[]) {
  const out: Array<{
    slug: string;
    name: string;
    count: number;
    myCount: number;
    source?: 'platform';
  }> = [];
  const visit = (node: HubCategoryNode) => {
    out.push({
      slug: node.slug,
      name: node.name,
      count: node.skillCount ?? 0,
      myCount: node.mySkillCount ?? 0,
      source: node.source,
    });
    for (const child of node.children ?? []) visit(child);
  };
  for (const node of nodes) visit(node);
  return out;
}
