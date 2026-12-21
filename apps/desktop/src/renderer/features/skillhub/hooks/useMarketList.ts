import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import { i18n } from '@/i18n';
import { CATEGORY_ALL, type MarketCategory } from '../../../../shared/skillhubCategory';
import { skillhubCatalogKey, type SkillhubCatalogScope } from '../../../../shared/skillhubCatalog';
import type { HubPublishedVisibility } from '../lib/marketVisibility';
import { filterAvailableMarketItems, filterCreatedMarketItems } from '../lib/marketDetailViewModel';

import { useSkillhub } from './useSkillhub';
import { useSkillhubBrowseApi, useSkillhubTarget } from '../SkillhubTargetContext';
import { semverCompare } from '../versionUtils';
import { publishedLocalIdentity, publishedMarketIdentity, type MarketLocalIdentity } from '../lib/marketLocalCopies';

export type SortBy = 'trending' | 'downloads' | 'updated_at' | 'created_at';
export type CatalogScope = 'all' | 'market' | 'team';
export type CategoryFilter = typeof CATEGORY_ALL | string;
export type Visibility = 'all' | 'mine' | 'available';

export type MarketCardState =
  | 'not-installed'
  | 'installed-latest'
  | 'installed-outdated'
  | 'installing';

export interface MarketSkill {
  name: string;
  icon?: string;
  displayName: string;
  description: string;
  authorName: string;
  publisherName?: string;
  authorId: string;
  authorAvatarUrl: string | null;
  avatarInitial: string;
  isMine: boolean;
  isCreator?: boolean;
  canManage: boolean;
  latestVersion: string;
  visibility: 'PUBLIC' | 'DEPARTMENT_SCOPED';
  publishedVisibility?: HubPublishedVisibility;
  ownerType?: string;
  moderationStatus?: string;
  pendingVersion?: {
    version: string;
    status?: string;
  };
  visibilityReview?: {
    requestedVisibility: 'public';
    status: 'pending' | 'rejected';
    reason?: string;
  };
  visibleDeptIds: string[];
  categories: string[];
  tags: Array<{ slug: string; name: string; source?: 'platform' }>;
  githubUrl: string | null;
  publishedAt: string;
  relativeTime: string;
  downloads: number;
  installedLocally: boolean;
  installedVersion: string | null;
  installedAbsolutePath: string | null;
  updateAvailable?: boolean;
  hasAnyInstall: boolean;
  latestPublishedFromDeviceId: string | null;
  cardState: MarketCardState;
  catalogScope?: SkillhubCatalogScope;
}

interface ServerListItem {
  name: string;
  icon?: string;
  displayName: string;
  description: string;
  authorId: string;
  authorName: string;
  publisherName?: string;
  authorAvatarUrl: string | null;
  isMine: boolean;
  isCreator?: boolean;
  canManage: boolean;
  latestVersion: string;
  visibility: 'PUBLIC' | 'DEPARTMENT_SCOPED';
  publishedVisibility?: HubPublishedVisibility;
  ownerType?: string;
  moderationStatus?: string;
  pendingVersion?: {
    version: string;
    status?: string;
  };
  visibilityReview?: {
    requestedVisibility: 'public';
    status: 'pending' | 'rejected';
    reason?: string;
  };
  visibleDeptIds: string[];
  categories?: string[];
  tags?: Array<{ slug: string; name: string; source?: 'platform' }>;
  githubUrl?: string | null;
  publishedAt: string;
  downloads?: number;
  latestPublishedFromDeviceId: string | null;
  catalogScope?: SkillhubCatalogScope;
}

export const MARKET_PAGE_SIZE = 24;

const marketListPageCache = createOwnerScopedLruCache<
  string,
  { items: MarketSkill[]; nextCursor: string | null; resolvedScope: CatalogScope; resolvedMine: boolean }
>(32);

const categoryListCache = createOwnerScopedLruCache<string, CategoryListState>(16);

function deriveAvatarInitial(authorName: string): string {
  const trimmed = authorName.trim();
  if (!trimmed) return '?';
  const first = trimmed[0];
  return /[a-zA-Z]/.test(first) ? first.toUpperCase() : first;
}

export function formatMarketRelativeTime(iso: string, translate: TFunction, nowMs = Date.now()): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return '';
  const diffMs = nowMs - timestamp;
  if (diffMs < 0) return translate('skillhub.marketCard.relativeTime.justNow');
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return translate('skillhub.marketCard.relativeTime.justNow');
  const min = Math.floor(sec / 60);
  if (min < 60) return translate('skillhub.marketCard.relativeTime.minutes', { count: min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return translate('skillhub.marketCard.relativeTime.hours', { count: hr });
  const day = Math.floor(hr / 24);
  if (day === 1) return translate('skillhub.marketCard.relativeTime.yesterday');
  if (day < 7) return translate('skillhub.marketCard.relativeTime.days', { count: day });
  const week = Math.floor(day / 7);
  if (week < 4) return translate('skillhub.marketCard.relativeTime.weeks', { count: week });
  const month = Math.floor(day / 30);
  if (month < 12) return translate('skillhub.marketCard.relativeTime.months', { count: month });
  const year = Math.floor(day / 365);
  return translate('skillhub.marketCard.relativeTime.years', { count: year });
}

export interface LocalSkillEntry {
  version: string | null;
  absolutePath: string;
  hasRegistryEntry: boolean;
}

export interface LocalSkillGroup {
  global?: LocalSkillEntry;
  projects: LocalSkillEntry[];
}

export interface LocalSkillIndex {
  byCatalogKey: Map<string, LocalSkillGroup>;
  untrackedByName: Map<string, LocalSkillGroup>;
  publishedByIdentity?: Map<string, LocalSkillGroup>;
}

function addLocalEntry(
  index: Map<string, LocalSkillGroup>,
  key: string,
  scope: 'global' | 'project',
  entry: LocalSkillEntry,
): void {
  let group = index.get(key);
  if (!group) {
    group = { global: undefined, projects: [] };
    index.set(key, group);
  }
  if (scope === 'global') group.global ??= entry;
  else group.projects.push(entry);
}

export function localGroupForItem(
  item: MarketLocalIdentity,
  index: LocalSkillIndex,
): LocalSkillGroup | undefined {
  const identity = publishedMarketIdentity(item);
  const authored = identity ? index.publishedByIdentity?.get(identity) : undefined;
  const exact = index.byCatalogKey.get(skillhubCatalogKey(item.name, item.catalogScope));
  const tracked = exact && authored ? {
    global: exact.global ?? authored.global, projects: [...exact.projects, ...authored.projects],
  } : exact ?? authored;
  if (!item.isMine) return tracked;
  const untracked = index.untrackedByName.get(item.name);
  if (!tracked) return untracked;
  if (!untracked) return tracked;
  return {
    global: tracked.global ?? untracked.global,
    projects: [...tracked.projects, ...untracked.projects],
  };
}

export function deriveCardState(
  item: ServerListItem,
  group: LocalSkillGroup | undefined,
  installing: boolean,
): MarketCardState {
  if (installing) return 'installing';
  const g = group?.global;
  if (item.isMine) return g ? 'installed-latest' : 'not-installed';
  if (!g || !g.hasRegistryEntry) return 'not-installed';
  if (g.version === null) return 'installed-latest';
  if (g.version === item.latestVersion) return 'installed-latest';
  return semverCompare(item.latestVersion, g.version) > 0 ? 'installed-outdated' : 'installed-latest';
}

export function deriveLocalInstall(
  item: Pick<MarketSkill, 'isMine' | 'latestVersion'>,
  group: LocalSkillGroup | undefined,
) {
  const primary = group?.global ?? group?.projects[0];
  const installed = !!primary && (item.isMine || primary.hasRegistryEntry);
  return {
    installedLocally: installed,
    installedVersion: installed ? primary.version : null,
    installedAbsolutePath: installed ? primary.absolutePath : null,
    updateAvailable: !!primary?.hasRegistryEntry && !!primary.version
      && semverCompare(item.latestVersion, primary.version) > 0,
    hasAnyInstall: !!group && (
      !!group.global?.hasRegistryEntry || group.projects.some((entry) => entry.hasRegistryEntry)
    ),
  };
}

function mapServerToView(
  item: ServerListItem,
  localIndex: LocalSkillIndex,
  installingNames: Set<string>,
  translate: TFunction,
): MarketSkill {
  const group = localGroupForItem(item, localIndex);
  return {
    name: item.name,
    icon: item.icon,
    displayName: item.displayName,
    description: item.description,
    authorName: item.authorName,
    publisherName: item.publisherName || item.authorName,
    authorId: item.authorId,
    authorAvatarUrl: item.authorAvatarUrl ?? null,
    avatarInitial: deriveAvatarInitial(item.authorName),
    isMine: item.isMine,
    isCreator: item.isCreator,
    canManage: item.canManage,
    latestVersion: item.latestVersion,
    visibility: item.visibility,
    publishedVisibility: item.publishedVisibility,
    ownerType: item.ownerType,
    moderationStatus: item.moderationStatus,
    pendingVersion: item.pendingVersion,
    visibilityReview: item.visibilityReview,
    visibleDeptIds: item.visibleDeptIds,
    categories: item.categories ?? [],
    tags: item.tags ?? [],
    githubUrl: item.githubUrl ?? null,
    publishedAt: item.publishedAt,
    relativeTime: formatMarketRelativeTime(item.publishedAt, translate),
    downloads: Number.isFinite(item.downloads) ? item.downloads ?? 0 : 0,
    ...deriveLocalInstall(item, group),
    latestPublishedFromDeviceId: item.latestPublishedFromDeviceId,
    cardState: deriveCardState(item, group, installingNames.has(item.name)),
    catalogScope: item.catalogScope,
  };
}

interface MarketListState {
  queryKey: string | null;
  items: MarketSkill[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  nextCursor: string | null;
  resolvedScope: CatalogScope | null;
  resolvedMine: boolean | null;
}

const INITIAL: MarketListState = {
  queryKey: null,
  items: [],
  loading: false,
  loadingMore: false,
  error: null,
  nextCursor: null,
  resolvedScope: null,
  resolvedMine: null,
};

interface FetchMarketPageInput {
  cursor?: string;
  sort: SortBy;
  q: string;
  scope: CatalogScope;
  mine: boolean;
  category?: string;
}

type MarketPageResult =
  | { success: true; items: MarketSkill[]; nextCursor: string | null }
  | { success: false; error?: string };

export function useMarketList(
  initialVisibility: Visibility = 'all',
  options?: {
    enabled?: boolean;
    initialScope?: CatalogScope;
    initialSort?: SortBy;
    initialSearchQuery?: string;
    initialCategoryFilter?: CategoryFilter;
  },
) {
  const target = useSkillhubTarget();
  const api = useSkillhubBrowseApi();
  const enabled = (options?.enabled ?? true) && (!target || target.ready);
  const owner = getDataOwnerGeneration();
  const { t, i18n: i18next } = useTranslation();
  const [searchQuery, setSearchQueryState] = useState(options?.initialSearchQuery ?? '');
  const [sortBy, setSortByState] = useState<SortBy>(() => options?.initialSort ?? 'updated_at');
  const [catalogScope, setCatalogScopeState] = useState<CatalogScope>(
    () => options?.initialScope ?? 'all',
  );
  const [categoryFilter, setCategoryFilterState] = useState<CategoryFilter>(options?.initialCategoryFilter ?? CATEGORY_ALL);
  const [visibility, setVisibilityState] = useState<Visibility>(() => initialVisibility);
  const [state, setState] = useState<MarketListState>(INITIAL);
  const [installingNames, setInstallingNames] = useState<Set<string>>(() => new Set());

  const { skills: localSkills } = useSkillhub();

  const localIndex: LocalSkillIndex = {
    ...(() => {
      const byCatalogKey = new Map<string, LocalSkillGroup>();
      const untrackedByName = new Map<string, LocalSkillGroup>();
      const publishedByIdentity = new Map<string, LocalSkillGroup>();
      for (const s of localSkills) {
        if (s.kind !== 'skill') continue;
        const entry: LocalSkillEntry = {
          version: s.registryEntry?.version ?? null,
          absolutePath: s.absolutePath,
          hasRegistryEntry: s.registryEntry !== null,
        };
        const index = s.registryEntry ? byCatalogKey : untrackedByName;
        const key = s.registryEntry
          ? skillhubCatalogKey(s.registrySkillName ?? s.name, s.registryEntry.catalogScope)
          : s.name;
        addLocalEntry(index, key, s.scope, entry);
        const identity = publishedLocalIdentity(s);
        if (identity) addLocalEntry(publishedByIdentity, identity, s.scope, entry);
      }
      return { byCatalogKey, untrackedByName, publishedByIdentity };
    })(),
  };

  const localIndexRef = useRef(localIndex);
  localIndexRef.current = localIndex;
  const installingNamesRef = useRef(installingNames);
  installingNamesRef.current = installingNames;
  const translateRef = useRef(t);
  translateRef.current = t;
  const languageKey = i18next.resolvedLanguage ?? i18next.language;

  const requestIdRef = useRef(0);

  const requestMarketPage = useCallback(async (params: FetchMarketPageInput): Promise<MarketPageResult> => {
    const res = await api.listMarket({
      cursor: params.cursor,
      limit: MARKET_PAGE_SIZE,
      sort: params.sort,
      q: params.q || undefined,
      scope: params.scope,
      mine: params.mine,
      available: false,
      category: params.category,
    });
    if (!isDataOwnerGenerationCurrent(owner)) return { success: false };
    if (!res.success) return { success: false, error: res.error };
    return {
      success: true,
      items: (res.items ?? []).map((it: ServerListItem) =>
        mapServerToView(it, localIndexRef.current, installingNamesRef.current, translateRef.current),
      ),
      nextCursor: res.nextCursor ?? null,
    };
  }, [owner, api]);

  const collectVisiblePage = useCallback(async (
    params: FetchMarketPageInput & { available: boolean },
  ): Promise<MarketPageResult> => {
    const collected: MarketSkill[] = [];
    let cursor = params.cursor;
    let nextCursor: string | null = null;
    const visited = new Set<string>();

    do {
      if (cursor) visited.add(cursor);
      const res = await requestMarketPage({
        cursor,
        sort: params.sort,
        q: params.q,
        scope: params.scope,
        mine: params.mine,
        category: params.category,
      });
      if (!res.success) return res;

      const pageItems = params.available
        ? filterAvailableMarketItems(res.items ?? [])
        : params.mine
          ? filterCreatedMarketItems(res.items ?? [])
          : (res.items ?? []);
      collected.push(...pageItems);
      nextCursor = res.nextCursor && !visited.has(res.nextCursor) ? res.nextCursor : null;
      cursor = nextCursor ?? undefined;
    } while ((params.available || params.mine) && collected.length < MARKET_PAGE_SIZE && nextCursor);

    return {
      success: true as const,
      items: collected,
      nextCursor,
    };
  }, [requestMarketPage]);

  const fetchPage = useCallback(
    async (params: {
      sort: SortBy;
      q: string;
      scope: CatalogScope;
      mine: boolean;
      available: boolean;
      category?: string;
    }) => {
      const myId = ++requestIdRef.current;
      const queryKey = JSON.stringify([owner, target?.deviceId ?? 'local', params]);
      const cachedPage = marketListPageCache.get(queryKey, owner);
      setState((prev) => {
        if (prev.queryKey === queryKey) {
          return {
            ...prev,
            queryKey,
            loading: prev.items.length === 0,
            loadingMore: false,
            error: null,
            resolvedScope: params.scope,
            resolvedMine: params.mine,
          };
        }
        if (cachedPage) {
          return {
            queryKey,
            items: cachedPage.items,
            loading: false,
            loadingMore: false,
            error: null,
            nextCursor: cachedPage.nextCursor,
            resolvedScope: cachedPage.resolvedScope,
            resolvedMine: cachedPage.resolvedMine,
          };
        }
        return {
          ...INITIAL,
          queryKey,
          loading: true,
          loadingMore: false,
          error: null,
          resolvedScope: params.scope,
          resolvedMine: params.mine,
        };
      });
      const fail = (error: string) => setState((prev) => ({ ...prev, loading: false, loadingMore: false, error }));
      try {
        const res = await collectVisiblePage({
          sort: params.sort,
          q: params.q,
          scope: params.scope,
          mine: params.mine,
          available: params.available,
          category: params.category,
        });
        if (myId !== requestIdRef.current || !isDataOwnerGenerationCurrent(owner)) return;
        if (!res.success) {
          fail(res.error ?? i18n.t('skillhub.market.installError'));
          return;
        }
        const nextItems = res.items ?? [];
        const nextCursor = res.nextCursor ?? null;
        marketListPageCache.set(
          queryKey,
          { items: nextItems, nextCursor, resolvedScope: params.scope, resolvedMine: params.mine },
          owner,
        );
        setState({
          queryKey,
          items: nextItems,
          loading: false,
          loadingMore: false,
          error: null,
          nextCursor,
          resolvedScope: params.scope,
          resolvedMine: params.mine,
        });
      } catch (err) {
        if (myId !== requestIdRef.current || !isDataOwnerGenerationCurrent(owner)) return;
        fail(err instanceof Error ? err.message : String(err));
      }
    },
    [collectVisiblePage, owner, target?.deviceId],
  );

  const loadMore = useCallback(async () => {
    const cursor = state.nextCursor;
    if (!cursor || state.loadingMore || state.loading) return;
    const myId = requestIdRef.current;
    setState((prev) => ({ ...prev, loadingMore: true, error: null }));
    try {
      const res = await collectVisiblePage({
        cursor,
        sort: sortBy,
        q: searchQuery,
        scope: catalogScope,
        mine: visibility === 'mine',
        available: visibility === 'available',
        category: categoryFilter !== CATEGORY_ALL ? categoryFilter : undefined,
      });
      if (myId !== requestIdRef.current || !isDataOwnerGenerationCurrent(owner)) return;
      if (!res.success) {
        setState((prev) => ({ ...prev, loadingMore: false, error: res.error ?? i18n.t('skillhub.market.installError') }));
        return;
      }
      setState((prev) => ({
        ...prev,
        items: [...prev.items, ...(res.items ?? [])],
        loadingMore: false,
        nextCursor: res.nextCursor ?? null,
      }));
    } catch (err) {
      if (myId !== requestIdRef.current || !isDataOwnerGenerationCurrent(owner)) return;
      setState((prev) => ({ ...prev, loadingMore: false, error: err instanceof Error ? err.message : String(err) }));
    }
  }, [state.nextCursor, state.loadingMore, state.loading, sortBy, searchQuery, catalogScope, visibility, categoryFilter, collectVisiblePage, owner]);

  const [reloadTick, setReloadTick] = useState(0);
  const reload = useCallback(() => setReloadTick((tick) => tick + 1), []);

  useEffect(() => {
    if (!enabled) return;
    void fetchPage({
      sort: sortBy,
      q: searchQuery,
      scope: catalogScope,
      mine: visibility === 'mine',
      available: visibility === 'available',
      category: categoryFilter !== CATEGORY_ALL ? categoryFilter : undefined,
    });
    return () => { requestIdRef.current++; };
  }, [enabled, sortBy, searchQuery, catalogScope, visibility, categoryFilter, fetchPage, reloadTick]);

  const localKey = localSkills
    .filter((s) => s.kind === 'skill')
    .map((s) => `${s.registrySkillName ?? s.name}@${s.registryEntry?.origin}@${s.registryEntry?.authorId}@${s.registryEntry?.catalogScope ?? 'native'}@${s.registryEntry?.version ?? '?'}@${s.registryEntry !== null ? 'R' : '_'}@${s.absolutePath}`)
    .join('|');
  const installingKey = Array.from(installingNames).sort().join(',');
  useEffect(() => {
    setState((prev) => {
      if (prev.items.length === 0) return prev;
      const remapped = prev.items.map((it) => {
        const group = localGroupForItem(it, localIndex);
        return {
          ...it,
          ...deriveLocalInstall(it, group),
          relativeTime: formatMarketRelativeTime(it.publishedAt, translateRef.current),
          cardState: deriveCardState(
            {
              ...it,
              isMine: it.isMine,
              latestVersion: it.latestVersion,
              pendingVersion: it.pendingVersion,
              latestPublishedFromDeviceId: it.latestPublishedFromDeviceId,
            } as ServerListItem,
            group,
            installingNames.has(it.name),
          ),
        };
      });
      const finalItems = visibility === 'available' ? filterAvailableMarketItems(remapped) : remapped;
      return { ...prev, items: finalItems };
    });
  }, [localKey, installingKey, languageKey, visibility]);

  const setSearchQuery = useCallback((q: string) => setSearchQueryState(q), []);
  const setSortBy = useCallback((s: SortBy) => setSortByState(s), []);
  const setCatalogScope = useCallback((scope: CatalogScope) => setCatalogScopeState(scope), []);
  const setCategoryFilter = useCallback((slug: CategoryFilter) => setCategoryFilterState(slug), []);
  const setVisibility = useCallback((v: Visibility) => setVisibilityState(v), []);

  const markInstalling = useCallback((name: string) => {
    setInstallingNames((prev) => {
      if (prev.has(name)) return prev;
      const next = new Set(prev);
      next.add(name);
      return next;
    });
  }, []);

  const clearInstalling = useCallback((name: string) => {
    setInstallingNames((prev) => {
      if (!prev.has(name)) return prev;
      const next = new Set(prev);
      next.delete(name);
      return next;
    });
  }, []);

  const currentQueryKey = JSON.stringify([owner, target?.deviceId ?? 'local', {
    sort: sortBy, q: searchQuery, scope: catalogScope,
    mine: visibility === 'mine', available: visibility === 'available',
    category: categoryFilter !== CATEGORY_ALL ? categoryFilter : undefined,
  }]);
  const cachedVisible = state.queryKey === currentQueryKey ? undefined : marketListPageCache.get(currentQueryKey, owner);
  const visibleState = state.queryKey === currentQueryKey
    ? state
    : cachedVisible
      ? {
          queryKey: currentQueryKey,
          items: cachedVisible.items,
          loading: false,
          loadingMore: false,
          error: null,
          nextCursor: cachedVisible.nextCursor,
          resolvedScope: cachedVisible.resolvedScope,
          resolvedMine: cachedVisible.resolvedMine,
        }
      : INITIAL;
  return {
    items: visibleState.items,
    loading: visibleState.loading,
    loadingMore: visibleState.loadingMore,
    error: visibleState.error,
    hasMore: visibleState.nextCursor !== null,
    resolvedScope: visibleState.resolvedScope,
    resolvedMine: visibleState.resolvedMine,
    searchQuery,
    sortBy,
    catalogScope,
    categoryFilter,
    visibility,
    setSearchQuery,
    setSortBy,
    setCatalogScope,
    setCategoryFilter,
    setVisibility,
    loadMore,
    reload,
    installingNames,
    markInstalling,
    clearInstalling,
  };
}

interface CategoryListState {
  categories: MarketCategory[];
  totalCount: number;
  myTotalCount: number;
}

const EMPTY_CATEGORY_STATE: CategoryListState = { categories: [], totalCount: 0, myTotalCount: 0 };

interface ScopedCategoryListState {
  owner: DataOwnerGeneration;
  cacheKey: string;
  value: CategoryListState;
}

const inflightCategories = new Map<
  DataOwnerGeneration,
  Map<SkillhubCatalogScope, Promise<CategoryListState>>
>();

export function useCategoryList(scope: SkillhubCatalogScope = 'market'): CategoryListState {
  const target = useSkillhubTarget();
  const api = useSkillhubBrowseApi();
  const owner = getDataOwnerGeneration();
  const cacheKey = `${target?.deviceId ?? 'local'}:${scope}`;
  const cachedCategories = categoryListCache.get(cacheKey, owner);
  const [state, setState] = useState<ScopedCategoryListState>(() => ({
    owner,
    cacheKey,
    value: cachedCategories ?? EMPTY_CATEGORY_STATE,
  }));

  useEffect(() => {
    if (target && !target.ready) return;
    let cancelled = false;
    const ownerInflight =
      inflightCategories.get(owner) ??
      new Map<SkillhubCatalogScope, Promise<CategoryListState>>();
    if (!inflightCategories.has(owner)) inflightCategories.set(owner, ownerInflight);
    const existing = target ? undefined : ownerInflight.get(scope);
    const inflight = existing ?? api.listCategories({ scope, includeEmpty: false })
      .then((res) => (res.success
        ? { categories: res.categories ?? [], totalCount: res.totalCount ?? 0, myTotalCount: res.myTotalCount ?? 0 }
        : EMPTY_CATEGORY_STATE))
      .catch(() => EMPTY_CATEGORY_STATE);
    if (!existing && !target) ownerInflight.set(scope, inflight);
    void inflight.then((next) => {
      if (ownerInflight.get(scope) === inflight) ownerInflight.delete(scope);
      if (ownerInflight.size === 0 && inflightCategories.get(owner) === ownerInflight) {
        inflightCategories.delete(owner);
      }
      if (!cancelled && isDataOwnerGenerationCurrent(owner)) {
        if (next.categories.length > 0 || next.totalCount > 0 || next.myTotalCount > 0) {
          categoryListCache.set(cacheKey, next, owner);
        }
        setState({ owner, cacheKey, value: next });
      }
    });
    return () => { cancelled = true; };
  }, [owner, scope, api, target?.ready, cacheKey]);

  return state.owner === owner && state.cacheKey === cacheKey
    ? state.value
    : (cachedCategories ?? EMPTY_CATEGORY_STATE);
}
