import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { CatalogDeviceScope, type CatalogDeviceControl } from '@/features/plugin/useCatalogDevice';
import { useSkillhubTarget } from './SkillhubTargetContext';

import { buildMarketSkillRoute, withSkillDetailReturn } from './lib/detailRoutes';

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams, type Location } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { skillhubCatalogKey } from '../../../shared/skillhubCatalog';
import { CATEGORY_ALL } from '../../../shared/skillhubCategory';
import {
  Bot,
  ChevronRight,
  Package,
  RotateCw,
  SquareTerminal,
  Upload,
  type LucideIcon,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { toast } from '@/lib/toast';
import { useAuth } from '@/contexts/AuthContext';
import {
  PLUGIN_MANAGEMENT_CARD_GRID_CLASS,
  PluginManagementLayout,
  PluginManagementPage,
  CatalogTargetControls,
} from '@/features/plugin/PluginManagementLayout';
import { buildLocalSkillRoute, findLocalSkillByPath } from './lib/localRoutes';
import {
  builtInSkillDescriptionKey,
  prioritizeCindyBuiltInSkills,
} from './lib/builtInSkillPresentation';
import { refresh as refreshSkillhub, useSkillhub } from './hooks/useSkillhub';
import {
  MARKET_PAGE_SIZE,
  useCategoryList,
  useMarketList,
  type MarketSkill,
} from './hooks/useMarketList';
import { basename, deriveProjectWorkingDir } from './lib/pathDerivations';
import { projectHash } from './lib/projectHash';
import {
  homeMarketQuery,
  isHomeMarketResponseCurrent,
  visibleHomeCatalogTabs,
  type HomeMarketFilter,
} from './lib/homeMarketFilter';
import { deriveSkillSource } from './lib/skillSource';
import { InstallTargetPicker, type InstallTargetSkill } from './components/InstallTargetPicker';
import { SkillCategoryFilterBar } from './components/SkillCategoryFilterBar';
import { MarketListError } from './components/MarketListError';
import { HomeMarketCard } from './components/HomeMarketCard';
import { IdleSkillsReminder } from './components/IdleSkillsReminder';
import { SkillIcon } from './components/SkillIcon';
import { SkillPublishUpdateHint } from './SkillPublishUpdateHint';
import { OfficialSkillBadge } from './components/OfficialSkillBadge';
import { useSkillhubHomeNavigation } from './hooks/useSkillhubHomeNavigation';
import { useMarketSkillUpdate } from './hooks/useMarketSkillUpdate';

import './skillhub-home.css';

const KIND_ICON: Record<string, LucideIcon> = {
  skill: Package,
  command: SquareTerminal,
  agent: Bot,
};

function includesSkillQuery(values: ReadonlyArray<string | undefined>, query: string): boolean {
  if (!query) return true;
  return values.some((value) => value?.toLocaleLowerCase().includes(query));
}

const RemoteSkillsPage = lazy(() => import('./RemoteSkillsPage').then((module) => ({ default: module.RemoteSkillsPage })));

export function SkillhubHomeView(
  props: {
    embedded?: boolean;
    active?: boolean;
    navigationLocation?: Location;
    onSelectCatalogTab?: (tab: 'plugins' | 'skills') => void;
  } = {},
) {
  return (
    <CatalogDeviceScope>
      {(device, online, generation, deviceControl) =>
        device ? (
          <Suspense fallback={null}><RemoteSkillsPage
            key={`${generation}:${device.deviceId}`}
            device={device}
            online={online}
            deviceControl={deviceControl}
            embedded={props.embedded}
            active={props.active}
            onSelectCatalogTab={props.onSelectCatalogTab}
          /></Suspense>
        ) : (
          <SkillhubHomeContent deviceControl={deviceControl} {...props} />
        )
      }
    </CatalogDeviceScope>
  );
}

export function SkillhubHomeContent({
  deviceControl,
  notice,
  embedded = false,
  active = true,
  navigationLocation,
  onSelectCatalogTab,
}: {
  deviceControl?: CatalogDeviceControl;
  notice?: ReactNode;
  embedded?: boolean;
  active?: boolean;
  navigationLocation?: Location;
  onSelectCatalogTab?: (tab: 'plugins' | 'skills') => void;
} = {}) {
  const { t } = useTranslation();
  const target = useSkillhubTarget();
  const navigate = useNavigate();
  const [initialSearch] = useSearchParams();
  const { skills, sources, error, loading, projects, bootstrapped, syncResults, marketSyncSkills, rescan } = useSkillhub();
  const scanErrors = (sources ?? []).flatMap((source) => source.status.state === 'error'
    ? [`${source.projectRoot || source.path}\n${source.status.message}`.trim()] : []);
  const marketSkillsByPath = useMemo(
    () => marketSyncSkills !== skills ? new Map(marketSyncSkills.map((skill) => [skill.absolutePath, skill])) : undefined,
    [marketSyncSkills, skills],
  );
  const { catalogTab, query, setCatalogTab, setQuery } = useSkillhubHomeNavigation(navigationLocation);
  const normalizedQuery = query.trim().toLocaleLowerCase();

  const { user } = useAuth();
  const marketUpdate = useMarketSkillUpdate();
  const showOrganization = user?.membershipKind === 'org';
  const marketFilter: HomeMarketFilter = catalogTab === 'organization' ? 'organization' : 'public';
  const marketRequest = useMemo(() => homeMarketQuery(marketFilter), [marketFilter]);

  const {
    items: marketItems,
    loading: marketLoading,
    loadingMore: marketLoadingMore,
    error: marketError,
    reload: reloadMarket,
    hasMore: marketHasMore,
    resolvedScope,
    resolvedMine,
    categoryFilter,
    setSearchQuery,
    setSortBy,
    setCatalogScope,
    setCategoryFilter,
    setVisibility,
    loadMore: loadMoreMarket,
  } = useMarketList('all', {
    enabled: active && catalogTab !== 'local',
    initialScope: 'market',
    initialSort: 'trending',
    initialSearchQuery: initialSearch.get('q') ?? '',
    initialCategoryFilter: initialSearch.get('category') ?? CATEGORY_ALL,
  });
  const categoryScope = marketRequest.scope === 'team' ? 'team' : 'market';
  const { categories } = useCategoryList(categoryScope);
  const previousMarketRequest = useRef(marketRequest);
  useEffect(() => {
    setCatalogScope(marketRequest.scope);
    setVisibility(marketRequest.visibility);
    setSortBy(marketRequest.sort);
    if (previousMarketRequest.current !== marketRequest) setCategoryFilter(CATEGORY_ALL);
    previousMarketRequest.current = marketRequest;
  }, [marketRequest, setCatalogScope, setCategoryFilter, setSortBy, setVisibility]);
  useEffect(() => {
    setSearchQuery(query);
  }, [query, setSearchQuery]);
  useEffect(() => {
    if (!showOrganization && catalogTab === 'organization') setCatalogTab('public');
  }, [catalogTab, showOrganization]);
  const marketResponseCurrent = isHomeMarketResponseCurrent(marketRequest, {
    scope: resolvedScope,
    mine: resolvedMine,
  });
  const catalogItems = useMemo(
    () =>
      (marketResponseCurrent ? marketItems : [])
        .filter((skill) =>
          includesSkillQuery(
            [skill.displayName, skill.name, skill.description, skill.authorName, skill.publisherName],
            normalizedQuery,
          ),
        ),
    [marketFilter, marketItems, marketResponseCurrent, normalizedQuery],
  );

  const globalSkills = useMemo(
    () =>
      prioritizeCindyBuiltInSkills(
        skills.filter(
          (skill) => {
            const descriptionKey = builtInSkillDescriptionKey(skill);
            const displayDescription = descriptionKey ? t(descriptionKey) : skill.description;
            return (
              skill.scope === 'global' &&
              includesSkillQuery(
                [skill.name, displayDescription, skill.description, skill.kind, skill.engine],
                normalizedQuery,
              )
            );
          },
        ),
      ),
    [normalizedQuery, skills, t],
  );
  const projectGroups = useMemo(() => {
    const byRoot = new Map<string, SkillhubSkill[]>();
    for (const s of skills) {
      if (s.scope !== 'project' || !s.projectRoot) continue;
      const arr = byRoot.get(s.projectRoot);
      if (arr) arr.push(s);
      else byRoot.set(s.projectRoot, [s]);
    }
    const nameByRoot = new Map(projects.map((p) => [p.projectRoot, p.displayName]));
    return [...byRoot.entries()]
      .map(([root, list]) => {
        const label = nameByRoot.get(root) ?? basename(root);
        return {
          root,
          label,
          skills: list.filter((skill) => {
            const descriptionKey = builtInSkillDescriptionKey(skill);
            const displayDescription = descriptionKey ? t(descriptionKey) : skill.description;
            return includesSkillQuery(
              [skill.name, displayDescription, skill.description, skill.kind, skill.engine, label],
              normalizedQuery,
            );
          }),
        };
      })
      .filter((group) => group.skills.length > 0);
  }, [normalizedQuery, skills, projects, t]);
  const visibleLocalCount = useMemo(
    () =>
      globalSkills.length + projectGroups.reduce((count, group) => count + group.skills.length, 0),
    [globalSkills.length, projectGroups],
  );
  const hasSearchResults = catalogTab === 'local'
    ? visibleLocalCount > 0
    : catalogItems.length > 0;

  const [importGrantToken, setImportGrantToken] = useState<string | null>(null);
  const [importTarget, setImportTarget] = useState<InstallTargetSkill | null>(null);
  const [importPickerOpen, setImportPickerOpen] = useState(false);
  const [importBusy, setImportBusy] = useState(false);

  const returnTo = `/skillhub/local?${new URLSearchParams({ tab: catalogTab, q: query, category: categoryFilter })}`;
  const openLocal = (local: SkillhubSkill) => {
    if (target) return target.openLocal(local);
    const route = withSkillDetailReturn(buildLocalSkillRoute(local), returnTo);
    navigate(route, { state: { from: '/skillhub/local', resetHistory: true, skillhubHome: { catalogTab, query } } });
  };
  const openMarket = () => target ? target.openMarketList() : navigate('/skillhub/market');
  const openCatalogSkill = (skill: MarketSkill) => target ? target.openMarket(skill) : navigate(buildMarketSkillRoute(skill, returnTo));
  const homeCatalogTabs = visibleHomeCatalogTabs(showOrganization);

  const handleImportSkill = useCallback(async () => {
    if (target || importBusy) return;
    setImportBusy(true);
    try {
      const picked = await window.electronAPI.skillhub.pickLocal();
      if (!picked.success) {
        toast.error(picked.message || t('skillhub.home.importFailed'));
        return;
      }
      if (picked.canceled) return;

      setImportGrantToken(picked.grantToken);
      setImportTarget({
        name: picked.name,
        versionLabel: picked.version,
        description: picked.description,
      });
      setImportPickerOpen(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('skillhub.home.importFailed'));
    } finally {
      setImportBusy(false);
    }
  }, [importBusy, t, target]);

  const closeImportPicker = useCallback(() => {
    setImportPickerOpen(false);
    setImportGrantToken(null);
    setImportTarget(null);
  }, []);
  const showMarketCatalog = catalogTab !== 'local' &&
    (!normalizedQuery || catalogItems.length > 0 || marketLoading || marketError);

  return (
    <PluginManagementLayout
      activeTab="skills"
      query={query}
      onQueryChange={setQuery}
      searchPlaceholder={t('skillhub.home.search')}
      clearSearchLabel={t('skillhub.home.clearSearch')}
      embedded={embedded}
      onSelectTab={onSelectCatalogTab}
      headerActions={(
        <Button
          variant="secondary"
          size="lg"
          loading={importBusy}
          type="button"
          onClick={() => void handleImportSkill()}
          disabled={importBusy || !!target}
          aria-label={t('skillhub.home.importAria')}
          className="plugin-management-action-trigger shrink-0"
        >
          <Upload size={14} strokeWidth={1.8} aria-hidden="true" />
          <span className="plugin-management-action-label">{t('skillhub.home.import')}</span>
        </Button>
      )}
    >
      <div
        className={cn(
          'app-wallpaper-surface relative h-full min-h-0 w-full overflow-hidden',
          embedded ? 'bg-transparent' : 'bg-[var(--surface)]',
        )}
      >
        <main className="h-full overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable_both-edges]">
          <PluginManagementPage className="gap-5">
            <header className="plugin-motion-page-header flex flex-col gap-3" data-catalog-region="heading">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 basis-72 pt-1">
                  <h1 className="text-28 font-medium leading-tight text-[var(--text-primary)]">
                    {t('skillhub.home.title')}
                  </h1>
                  <p className="mt-2 max-w-2xl text-14 leading-6 text-[var(--text-secondary)]">
                    {t('skillhub.home.description')}
                  </p>
                </div>
                {deviceControl && <CatalogTargetControls computer={deviceControl} />}
              </div>
              {notice}
              {!target && <IdleSkillsReminder active={active} />}
              {!target && catalogTab === 'local' && (error || scanErrors.length > 0) && (
                <ErrorNotice
                  role="alert"
                  message={t(error ? 'skillhub.home.scanFailed' : 'skillhub.home.scanIncomplete')}
                  details={error || scanErrors.join('\n\n')}
                  actions={(
                    <Button size="sm" variant="secondary" disabled={loading} onClick={() => void refreshSkillhub()}>
                      {t('skillhub.unifiedDetail.retry')}
                    </Button>
                  )}
                />
              )}
            </header>

            <div className="flex min-w-0 flex-col gap-3" data-catalog-region="filters">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)]" style={WINDOW_NO_DRAG_STYLE}>
                <SegmentedControl
                  className="skill-catalog-source-tabs min-w-0"
                  role="radiogroup"
                  aria-label={t('skillhub.home.catalogFiltersAria')}
                  height={40}
                  optionHeight={40}
                  optionClassName="px-1 text-13"
                  value={catalogTab}
                  onValueChange={(tab) => {
                    setCatalogTab(tab);
                  }}
                  options={homeCatalogTabs.map((tab) => ({
                    value: tab,
                    label:
                      tab === 'local'
                        ? t('skillhub.home.local')
                        : t(`skillhub.home.catalogFilter.${tab}`),
                  }))}
                />
                <div className="ml-auto flex shrink-0 items-center gap-1">
                  {catalogTab === 'local' && (
                    <Button
                      variant="secondary"
                      size="sm"
                      compact
                      loading={target ? target.refreshing : loading}
                      disabled={!active || (target !== null && !target.writable)}
                      onClick={() => void rescan()}
                    >
                      <RotateCw size={14} strokeWidth={1.8} aria-hidden="true" />
                      {t('skillhub.home.refreshLocal')}
                    </Button>
                  )}
                  <button
                    type="button"
                    onClick={openMarket}
                    className={cn(
                      'inline-flex shrink-0 items-center gap-1 rounded-full px-3.5 py-2 text-12 text-[var(--text-secondary)]',
                      'transition-colors duration-150 hover:bg-[var(--surface-hover-soft)] hover:text-[var(--text-primary)]',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    )}
                  >
                    {t('skillhub.home.catalogMore')}
                    <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                </div>
              </div>
              {showMarketCatalog && categories.length > 0 ? (
                <SkillCategoryFilterBar
                  categories={categories}
                  selectedCategory={categoryFilter}
                  allLabel={t('skillhub.market.categoryAll')}
                  ariaLabel={t('skillhub.home.categoryFiltersAria')}
                  onSelectCategory={setCategoryFilter}
                />
              ) : null}
            </div>

            {showMarketCatalog ? (
              <section className="plugin-motion-page-section min-w-0">
                <MarketListError error={marketError} loading={marketLoading} onRetry={reloadMarket} />
                {(marketLoading || !marketResponseCurrent) && catalogItems.length === 0 ? (
                  <div className={PLUGIN_MANAGEMENT_CARD_GRID_CLASS} aria-hidden>
                    {Array.from({ length: MARKET_PAGE_SIZE }).map((_, i) => (
                      <div
                        key={i}
                        className="flex min-h-[100px] flex-col gap-2 rounded-xl border-[0.5px] border-[var(--border-default)] bg-[var(--surface-elevated)] p-3"
                      >
                        <div className="flex items-center gap-2">
                          <div className="size-9 shrink-0 animate-pulse rounded-xl bg-[var(--cmd-palette-item-hover)] opacity-60" />
                          <div className="h-3.5 w-2/3 animate-pulse rounded-full bg-[var(--cmd-palette-item-hover)] opacity-60" />
                        </div>
                        <div className="h-3 w-full animate-pulse rounded-full bg-[var(--cmd-palette-item-hover)] opacity-40" />
                        <div className="h-3 w-4/5 animate-pulse rounded-full bg-[var(--cmd-palette-item-hover)] opacity-40" />
                        <div className="mt-auto h-3 w-1/3 animate-pulse rounded-full bg-[var(--cmd-palette-item-hover)] opacity-40" />
                      </div>
                    ))}
                  </div>
                ) : marketError && catalogItems.length === 0 ? null : catalogItems.length === 0 ? (
                  <div className="rounded-xl border-[0.5px] border-[var(--border-default)] px-4 py-5 text-13 leading-5 text-[var(--text-secondary)]">
                    {t('skillhub.home.catalogEmpty')}
                  </div>
                ) : (
                  <div className={cn('plugin-motion-stagger', PLUGIN_MANAGEMENT_CARD_GRID_CLASS)}>
                    {catalogItems.map((s) => (
                      <HomeMarketCard
                        key={skillhubCatalogKey(s.name, s.catalogScope)}
                        skill={s}
                        onClick={openCatalogSkill}
                        onUpdate={user ? marketUpdate.update : undefined}
                        updating={marketUpdate.updatingNames.has(s.name)}
                      />
                    ))}
                    {marketResponseCurrent && marketHasMore ? (
                      <div className="col-span-full flex justify-center pt-1">
                        <Button
                          variant="secondary"
                          size="lg"
                          loading={marketLoadingMore}
                          type="button"
                          disabled={marketLoadingMore}
                          onClick={() => void loadMoreMarket()}
                        >
                          {t('skillhub.home.loadMore')}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                )}
              </section>
            ) : null}

            {catalogTab === 'local' && (!normalizedQuery || visibleLocalCount > 0) ? (
              <section className="plugin-motion-page-section min-w-0">
                {visibleLocalCount === 0 ? (
                  (!error && !scanErrors.length && (!target || bootstrapped || target.refreshing)) ? (
                    <div className="rounded-xl border-[0.5px] border-[var(--border-default)] px-4 py-5 text-13 leading-5 text-[var(--text-secondary)]">
                      {bootstrapped ? t('skillhub.home.localEmpty') : t('skillhub.welcome.scanning')}
                    </div>
                  ) : null
                ) : (
                  <div className="flex flex-col gap-6">
                    {globalSkills.length > 0 && (
                      <LocalGroup
                        skills={globalSkills}
                        syncResults={syncResults}
                        active={active && !target}
                        marketSkillsByPath={marketSkillsByPath}
                        onOpen={openLocal}
                      />
                    )}
                    {projectGroups.map((g) => (
                      <LocalGroup
                        key={g.root}
                        label={g.label}
                        skills={g.skills}
                        syncResults={syncResults}
                        active={active && !target}
                        marketSkillsByPath={marketSkillsByPath}
                        onOpen={openLocal}
                      />
                    ))}
                  </div>
                )}
              </section>
            ) : null}

            {normalizedQuery && (catalogTab === 'local' || !marketLoading) && !hasSearchResults ? (
              <div className="plugin-motion-page-section rounded-xl border-[0.5px] border-[var(--border-default)] px-4 py-8 text-center text-13 leading-5 text-[var(--text-secondary)]">
                {t('skillhub.home.noSearchResults')}
              </div>
            ) : null}
          </PluginManagementPage>
        </main>

        <InstallTargetPicker
          open={active && importPickerOpen}
          skill={importTarget}
          onClose={closeImportPicker}
          titleKey="skillhub.home.importPickerTitle"
          subtitleKey="skillhub.home.importPickerSubtitle"
          successToastKey="skillhub.home.importSuccess"
          failedToastKey="skillhub.home.importFailed"
          runAction={async ({ installPath, destinationGrantToken, force }) => {
            if (!importGrantToken) {
              return {
                success: false,
                errorCode: 'INVALID_FILE',
                message: t('skillhub.home.importFailed'),
              };
            }
            return window.electronAPI.skillhub.importLocal({
              grantToken: importGrantToken,
              installPath,
              destinationGrantToken,
              force,
            });
          }}
          onInstallComplete={(result) => {
            closeImportPicker();
            if (!result?.name) return;
            void refreshSkillhub().then((scannedSkills) => {
              const imported = result.absolutePath
                ? findLocalSkillByPath(scannedSkills, result.absolutePath)
                : undefined;
              if (imported) {
                navigate(buildLocalSkillRoute(imported), {
                  state: { from: '/skillhub/local', resetHistory: true, skillhubHome: { catalogTab, query } },
                });
                return;
              }
              const projectRoot = result.absolutePath
                ? deriveProjectWorkingDir(result.absolutePath)
                : null;
              const fallback = {
                id: '',
                absolutePath: result.absolutePath ?? '',
                engine: 'claude-code' as const,
                kind: 'skill' as const,
                scope: projectRoot ? ('project' as const) : ('global' as const),
                projectHash: projectRoot ? projectHash(projectRoot) : undefined,
                name: result.name,
              };
              navigate(buildLocalSkillRoute(fallback), {
                state: { from: '/skillhub/local', resetHistory: true, skillhubHome: { catalogTab, query } },
              });
            });
          }}
        />
      </div>
    </PluginManagementLayout>
  );
}

function LocalGroup({
  label,
  skills,
  syncResults,
  active,
  marketSkillsByPath,
  onOpen,
}: {
  label?: string;
  skills: SkillhubSkill[];
  active: boolean;
  marketSkillsByPath?: ReadonlyMap<string, SkillhubSkill>;
  syncResults: Map<string, SkillhubSyncResult>;
  onOpen: (s: SkillhubSkill) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-3">
      {label ? <span className="px-1 text-13 font-medium text-[var(--text-secondary)]">{label}</span> : null}
      <div className={cn('plugin-motion-stagger', PLUGIN_MANAGEMENT_CARD_GRID_CLASS)}>
        {skills.map((s) => {
          const Icon = KIND_ICON[s.kind] ?? Package;
          const descriptionKey = builtInSkillDescriptionKey(s);
          const displayDescription = descriptionKey ? t(descriptionKey) : s.description;
          const catalogKey = skillhubCatalogKey(s.registrySkillName ?? s.name, s.registryEntry?.catalogScope);
          const sync = syncResults.get(catalogKey);
          const marketSkill = marketSkillsByPath ? marketSkillsByPath.get(s.absolutePath) : s;
          const compare = active && sync?.exists === true && sync.isCreator === true && marketSkill?.id === s.id
            && skillhubCatalogKey(marketSkill.registrySkillName ?? marketSkill.name, marketSkill.registryEntry?.catalogScope) === catalogKey;
          const isMine = sync?.exists === true ? sync.isMine : null;
          const source = deriveSkillSource(
            s.registryEntry?.origin,
            s.registryEntry !== null,
            isMine,
          );
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => onOpen(s)}
              className={cn(
                'group flex w-full items-start gap-3 rounded-xl border-[0.5px] border-[var(--border-default)] px-3 py-2.5 text-left',
                'bg-[var(--surface-elevated)]',
                'transition-[background-color,border-color,transform] duration-150 ease-out',
                'hover:-translate-y-0.5 hover:border-[var(--text-tertiary)]',
                'active:translate-y-0 active:scale-[0.992]',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              )}
            >
              {s.kind === 'skill' ? (
                <SkillIcon />
              ) : (
                <span className="flex size-9 shrink-0 items-center justify-center rounded-[22%] border-[0.5px] border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-primary)]">
                  <Icon size={17} strokeWidth={1.75} />
                </span>
              )}
              <span className="flex min-w-0 flex-1 flex-col gap-1 pt-0.5">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-13 font-medium text-[var(--text-primary)]">
                    {s.name}
                  </span>
                  {s.builtIn ? (
                    <OfficialSkillBadge />
                  ) : (
                    <span className="shrink-0 text-10 text-[var(--text-tertiary)]">
                      {source === 'skillhub'
                        ? t('skillhub.home.sourceSkillhub')
                        : t('skillhub.home.sourceLocal')}
                    </span>
                  )}
                </span>
                {displayDescription && (
                  <span className="line-clamp-1 text-12 leading-4 text-[var(--text-secondary)]">
                    {displayDescription}
                  </span>
                )}
                {compare && <SkillPublishUpdateHint skill={marketSkill} knownCreator />}
              </span>
              <span className="mt-1 flex size-7 shrink-0 items-center justify-center rounded-lg border border-transparent text-[var(--text-secondary)] transition-[background-color,color,transform] group-hover:translate-x-0.5 group-hover:bg-[var(--surface-chip)] group-hover:text-[var(--text-primary)] group-active:translate-x-0 group-active:scale-95">
                <ChevronRight size={15} strokeWidth={1.8} />
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
