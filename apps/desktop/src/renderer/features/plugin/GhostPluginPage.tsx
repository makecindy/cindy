import { useUninstallPlugin } from './lib/useUninstallPlugin';
import { CatalogDeviceScope, type CatalogDeviceControl } from './useCatalogDevice';
import { RemotePluginCatalogSource } from './RemotePluginCatalogSource';
import { PluginCatalogView } from './PluginCatalogView';
import { PluginDetailUseActions } from './GhostPluginDetailView';
import { PluginDetailEnableControl } from './PluginDetailHero';
import { clearPluginReviewLocation } from './PluginReviewPage';
import { PluginQuestionContext } from './PluginAskCindy';
import { usePluginPublicationNavigation } from './lib/usePluginPublicationNavigation';
import { LocalPluginShareView } from './LocalPluginShareView';
import { useSignInToCindy } from '@/hooks/useSignInToCindy';
import { rememberContributionIntent, consumeContributionIntent, matchesContributionIntent } from './lib/contributionIntent';
import { MyPluginsPage, contributionErrorKey, type MyPluginsPageCache, type PluginSubmitOptions } from './MyPluginsPage';
import { contributionSubmitErrorKey } from './lib/useContributionPreview';
import { localPublishingUnavailableKey, teamPublishingUnavailableKey } from './lib/ghostPluginDetailModel';
import { PluginPublishDialog, type PluginPublishDialogRequest } from './PluginPublishDialog';
import type { MyPluginView } from '../../../shared/pluginContributions';
import { useTeamPlugins } from './team/useTeamPlugins';
import { featureRetirementById, type FeatureRetirement } from '../../../shared/featureRetirements';
import { RetiredFeatureDetail } from './RetiredFeatureDetail';
import { Button } from '@/components/ui/button';
import { PLUGIN_PAGE_SIZE, type PluginMarketRowMetric } from './PluginCatalogBrowser';
import { usePluginCatalogMemory, pluginCatalogOwnerKey, pluginInstalledGrid, readLocalPluginSnapshot, readPluginRecommendations, usePluginCatalogState } from './lib/pluginCatalogMemory';
import { selectPluginRecommendationBatch, type PluginRecommendationDeck } from './lib/PluginRecommendationSlots';
import { marketDetailAccessRejected, marketDetailCacheFor, retainMarketDetailIcon, marketItemSummary } from './lib/marketDetailCache';

import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { UNSAFE_DataRouterContext, useBlocker, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Activity,
  ArrowDownToLine,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  MessageCircle,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { useAuth } from '@/contexts/AuthContext';
import { useTeamPublishProgress } from '@/contexts/TeamPublishProgressContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
} from '@/contexts/dataOwnerGeneration';
import { usePluginReviewUpdates } from '@/contexts/PluginReviewUpdatesContext';
import { readInstalledGhostsSnapshot, useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import {
  cancelPendingPluginSuggestion,
  getPendingPluginSuggestion,
  pendingPluginSuggestionReturnPath,
  pendingSuggestionIsForGhost,
  readyPendingPluginSuggestion,
  subscribePendingPluginSuggestion,
} from '@/features/cc-agent/pendingPluginSuggestion';
import { readPluginRecommendationSnapshot } from '@/features/cc-agent/pluginHomeSuggestions';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { openNewTaskLocalDialogue } from '@/features/cc-agent/lib/newTaskEntry';
import { leadingSlashInvocation } from '@cindy/maker-shared';
import { CINDY_PLUGIN_CREATOR_NAME } from '../../../shared/cindyBuiltInSkills';
import { dbToMakerAgentKind, normalizeDbAgentKind } from '../../../shared/agentKindConversion';
import { isSlashCommandUnavailable, loadAllCommands } from '@/lib/slashCommands';
import {
  getDraft as getComposerDraft,
  plainTextToTiptapDoc,
  saveDraft as saveComposerDraft,
  clearComposerVoiceDictation,
  tiptapDocHasContent,
} from '@/lib/composerDraftStore';
import { getDraft as getWorkspaceDraft } from '@/state/newMakerDraft';
import { ghostInstallErrorKey } from '@/cindy-brain/installErrorKey';
import { pickAndUpdateGhost } from '@/cindy-brain/installFlow';
import { importCindyFile } from '@/cindy-brain/importCindyFile';
import { Tip } from '@/components/ui/tooltip';
import { cn, basename } from '@/lib/utils';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import {
  useGhostUnread,
  useGhostUnreadSummary,
} from '@/cindy-brain/ghostUnreadStore';
import { getLastWorkingDir, subscribeToLastWorkingDir } from '@/state/lastWorkingDir';
import { useGlobalTabs } from '@/features/right-sidebar/globalTabs';
import { resolveSystemLocale } from '../../../shared/locale';
import {
  ghostInstallApprovalToken,
  type GhostSetupStatus,
  type InstalledGhost,
} from '../../../shared/ghost';
import {
  createPluginLogicalIdentity,
  findInstalledGhostByIdentity,
  findInstalledGhostByInstanceId,
  installedGhostStoragePart,
  pluginStoragePart,
} from '../../../shared/pluginIdentity';
import { isPluginMarketInstallEntry } from '../../../shared/pluginMarket';
import type {
  PluginMarketDetail,
  PluginMarketInstallEntry,
  PluginMarketInstallOptions,
  PluginMarketItem,
} from '../../../shared/pluginMarket';
import type { LegacyGhostRecoveryStatus } from '../../../shared/legacyGhostRecovery';
import {
  toGhostPluginDetail,
  toGhostPluginListItem,
  filterGhostPluginItems,
  ghostWebviewOwnerKey,
  ghostPrimaryAction,
  ghostPluginIconSource,
  marketPresentationForInstalledGhost,
  nextOpenPanelIdForOwner,
  sortInstalledForDisplay,
  type GhostPluginListItem,
} from './lib/ghostPluginViewModel';
import { oauthReconnectSuggestionText } from './lib/oauthReconnectSuggestion';
import {
  githubUpdateKey,
  ignoredRoundStorageKey,
  isBatchFinished,
  isUpdateWaiting,
  updateRoundKey,
  type NamedGithubReleaseUpdate,
} from './lib/updateAllModel';
import {
  getUpdateAllBatchState,
  githubRowOutcome,
  reconcileUpdateAllBatch,
  setUpdateAllBatchHooks,
  startUpdateAllBatch,
  subscribeUpdateAllBatch,
} from './lib/updateAllController';
import {
  githubReleaseTarget,
  runGithubReleaseUpdate,
  useGithubReleaseUpdates,
  type GithubReleaseUpdate,
} from './lib/githubReleaseUpdates';
import { formatSetupGateDescription } from './lib/ghostSetupGateModel';
import {
  PLUGIN_MANAGEMENT_CARD_GRID_CLASS,
  PLUGIN_INSTALLED_CARD_GRID_CLASS,
  CatalogManagementNotice,
} from './PluginManagementLayout';
import { usePluginListScrollRestoration } from './lib/usePluginListScrollRestoration';
import { GhostPagePanelHost } from './GhostPagePanelHost';
import { capturePluginViewIntent, takePluginViewNavigation } from '@/cindy-brain/pluginViewUsage';
import { GhostPluginActions } from './GhostPluginActions';
import { formatPluginMarketMetric, PluginSharedUsage } from './PluginSharedUsage';
import { PluginPublisherBadge } from './PluginPublisherBadge';
import {
  currentMainViewVisibilityOwner,
  readMainViewSidebarVisible,
  useMainViewVisibilityRevision,
  writeMainViewSidebarVisible,
} from '@/cindy-brain/mainViewVisibilityStore';
import { UpdateAllDialog } from './UpdateAllDialog';
import { PluginInstallRing } from './PluginInstallRing';
import {
  beginPluginInstallProgress,
  clearFailedPluginInstallProgress,
  dropStalePluginInstallProgress,
  endPluginInstallProgress,
  failPluginInstallProgress,
  succeedPluginInstallProgress,
  usePluginInstallProgress,
} from './lib/pluginInstallProgress';
import { GhostPluginIcon } from './GhostPluginIcon';
import { relatedPluginCatalogCache, removeUnavailableRelatedPlugin, type PluginRelatedCatalog } from './PluginMoreDetails';
import { PluginProjectMenu, usePluginRecentWorkdirs } from './PluginScopePicker';
import {
  canOfferMarketInstall,
  ghostReapprovalRoute,
  marketItemForInstalledGhost,
  marketItemMatchesInstalledGhost,
  publicPublisherFilter,
  marketReviewTargetsInstalledGhost,
  pluginPresentationAuthor,
  isOrganizationAdoptedPlugin,
  pluginPresentationOrigin,
  pluginUpdateForInstalledVersion,
  type PluginPresentationOrigin,
} from './lib/pluginMarketPresentation';
import { AddMarketplaceDialog } from './AddMarketplaceDialog';
import { InstallGithubReleaseDialog } from './InstallGithubReleaseDialog';
import {
  pluginMarketErrorKey,
  pluginMarketOrganizationAccessErrorKey,
} from './lib/pluginMarketErrorKey';
import { ICON_REFRESH_LEAD_MS, usePluginIconRefresh } from './lib/usePluginIconRefresh';
import { forgetFailedMarketIcon } from './lib/pluginBrowserCache';
import { usePluginMarketIcon, useProjectedInstalledPluginIcon } from './lib/usePluginMarketIcon';
import { usePluginMarketForegroundRefresh } from './lib/usePluginMarketForegroundRefresh';
import { usePluginMarketLocaleRefresh } from './lib/usePluginMarketLocaleRefresh';
import './plugin-motion.css';

const PLUGIN_CATALOG_TOOLBAR_CLASS =
  'plugin-catalog-toolbar mb-5 flex items-center justify-between gap-4';
type PluginPresentationFilter = 'all' | PluginPresentationOrigin;

function subscribeCatalogOnline(notify: () => void) {
  window.addEventListener('online', notify);
  window.addEventListener('offline', notify);
  return () => {
    window.removeEventListener('online', notify);
    window.removeEventListener('offline', notify);
  };
}

type PresentedGhostPluginItem = GhostPluginListItem & {
  localIconDataUrl?: string;
  marketItem: PluginMarketItem | null;
  author: string | null;
  marketUpdate: PluginMarketItem | null;
  githubUpdate: GithubReleaseUpdate | null;
};

function findInstalledRetirementReplacement(
  ghosts: readonly InstalledGhost[],
  marketItems: readonly PluginMarketItem[],
  target: FeatureRetirement['replacement'],
): InstalledGhost | undefined {
  if (!target) return undefined;
  const marketItem = marketItems.find((item) => item.pluginId === target.marketId);
  for (const ghostId of [target.ghostId, ...(target.previousGhostIds ?? [])]) {
    const installed = marketItem
      ? ghosts.find((ghost) => marketItemMatchesInstalledGhost({ ...marketItem, ghostId }, ghost))
      : findInstalledGhostByIdentity(ghosts, createPluginLogicalIdentity(null, ghostId));
    if (installed) return installed;
  }
  return undefined;
}

const RECOMMENDED_FILTERS: readonly PluginPresentationFilter[] = [
  'all',
  'public',
  'organization',
  'custom',
];

const MAX_VISIBLE_INSTALLED_PLUGINS = PLUGIN_PAGE_SIZE;
const MAX_COLLAPSED_INSTALLED_PLUGIN_PREVIEWS = 3;

function visibleInstalledPluginItems<T>(items: readonly T[]): T[] {
  return items.slice(0, MAX_VISIBLE_INSTALLED_PLUGINS);
}

function collapsedInstalledPluginPreviewItems<T>(items: readonly T[]): T[] {
  return items.slice(0, MAX_COLLAPSED_INSTALLED_PLUGIN_PREVIEWS);
}

type InstalledPluginPreviewItem = Pick<PresentedGhostPluginItem, 'id' | 'name' | 'iconDataUrl'>;

function InstalledPluginOverflow({
  id,
  expanded,
  children,
}: {
  id: string;
  expanded: boolean;
  children: ReactNode;
}) {
  return (
    <div
      id={id}
      className="plugin-installed-overflow"
      data-expanded={expanded}
      aria-hidden={!expanded}
      inert={!expanded}
    >
      <div className="plugin-installed-overflow-clip">{children}</div>
    </div>
  );
}

function InstalledPluginDisclosure({
  expanded,
  controlsId,
  totalCount,
  previewItems,
  onToggle,
  onIconLoadError,
}: {
  expanded: boolean;
  controlsId: string;
  totalCount: number;
  previewItems: readonly InstalledPluginPreviewItem[];
  onToggle: () => void;
  onIconLoadError?: () => void;
}) {
  const { t } = useTranslation();
  const collapsedPreviewItems = collapsedInstalledPluginPreviewItems(previewItems);

  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      aria-controls={controlsId}
      className="mt-3 inline-flex items-center gap-2.5 rounded-full px-3 py-1.5 text-12 text-[var(--text-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover-soft)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
    >
      {!expanded ? (
        <span className="plugin-installed-preview-stack" aria-hidden="true">
          {collapsedPreviewItems.map((item, index) => (
            <span
              key={item.id}
              className="plugin-installed-preview-card"
              style={{ zIndex: index + 1 }}
            >
              <GhostPluginIcon
                iconDataUrl={item.iconDataUrl}
                iconAbsent={!ghostPluginIconSource(item.iconDataUrl)}
                iconId={item.id}
                iconName={item.name}
                onIconLoadError={onIconLoadError}
                size="mini"
              />
            </span>
          ))}
        </span>
      ) : null}
      <span className="inline-flex items-center gap-1.5">
        {t(
          expanded
            ? 'settings.ghosts.page.installedCollapse'
            : 'settings.ghosts.page.installedExpand',
          expanded ? undefined : { count: totalCount },
        )}
        <ChevronDown
          size={13}
          aria-hidden="true"
          className={cn(
            'transition-transform duration-150 motion-reduce:transition-none',
            expanded && 'rotate-180',
          )}
        />
      </span>
    </button>
  );
}

export const __installedPluginLayoutForTests = {
  MAX_VISIBLE_INSTALLED_PLUGINS,
  MAX_COLLAPSED_INSTALLED_PLUGIN_PREVIEWS,
  visibleInstalledPluginItems,
  InstalledPluginOverflow,
  InstalledPluginDisclosure,
};

export function shouldOpenInstalledDetailAfterMarketSuccess(isUpdate: boolean): boolean {
  return !isUpdate;
}

function marketDetailFields(item?: PluginMarketItem) {
  return { includeUpdates: !item || item.sourceType === 'server', includeReadme: true };
}

function installedGhostMarketKeyFor(ghosts: readonly InstalledGhost[]): string {
  return ghosts
    .map((ghost) => `${ghost.manifest.id}\0${ghost.manifest.version}`)
    .sort()
    .join('\0');
}

function publishingInstallationKey(ghost: InstalledGhost): string {
  return JSON.stringify([
    installedGhostStoragePart(ghost), ghost.manifest.id, ghost.manifest.version, ghost.dir,
    ghostInstallApprovalToken(ghost.approval), ghost.publishingSource,
  ]);
}

function readIgnoredRound(storageKey: string): string {
  try {
    return window.localStorage.getItem(storageKey) ?? '';
  } catch {
    return '';
  }
}

export function GhostPluginPage(props: { embedded?: boolean; active?: boolean; onSelectCatalogTab?: (tab: 'plugins' | 'skills') => void } = {}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const snapshotId = searchParams.get('share');
  const closeShare = (ghost?: InstalledGhost) => {
    const next = new URLSearchParams(searchParams); next.delete('share');
    if (ghost) next.set('ghost', installedGhostStoragePart(ghost));
    setSearchParams(next, { replace: true });
  };
  const openLocalSettings = searchParams.has('ghost') && searchParams.get('section') === 'settings' && searchParams.get('device') === 'local';
  return <CatalogDeviceScope selectLocal={openLocalSettings}>{(device, online, generation, deviceControl) => snapshotId !== null
    ? <LocalPluginShareView key={`${generation}:${snapshotId}:${device?.deviceId ?? 'local'}`} snapshotId={snapshotId}
        deviceControl={deviceControl} onBack={() => closeShare()} onInstalled={closeShare} />
    : device
    ? <RemotePluginCatalogSource key={`${generation}:${device.deviceId}`} device={device} online={online} deviceControl={deviceControl} {...props} />
    : <LocalPluginCatalogSource deviceControl={deviceControl} {...props} />}</CatalogDeviceScope>;
}

function PluginDetailHistoryBack({ onBack, active }: { onBack: () => void; active: boolean }) {
  const router = useContext(UNSAFE_DataRouterContext);
  return router && active ? <PluginDetailHistoryBlocker onBack={onBack} /> : null;
}

function PluginDetailHistoryBlocker({ onBack }: { onBack: () => void }) {
  const location = useLocation();
  const displayedIndex = useRef<unknown>(window.history.state?.idx);
  useLayoutEffect(() => {
    displayedIndex.current = window.history.state?.idx;
  }, [location.key]);
  const blocker = useBlocker(({ currentLocation, nextLocation, historyAction }) => {
    if (currentLocation.state?.pluginReview && !currentLocation.state.pluginReview.direct && !nextLocation.state?.pluginReview
      && currentLocation.pathname === nextLocation.pathname
      && currentLocation.search === nextLocation.search && currentLocation.hash === nextLocation.hash) return false;
    const destinationIndex: unknown = window.history.state?.idx;
    return historyAction === 'POP'
      && typeof displayedIndex.current === 'number'
      && typeof destinationIndex === 'number'
      && destinationIndex < displayedIndex.current;
  });
  const handled = useRef(false);
  useEffect(() => {
    if (blocker.state !== 'blocked') { handled.current = false; return; }
    if (handled.current) return;
    handled.current = true;
    blocker.reset();
    onBack();
  }, [blocker, onBack]);
  return null;
}

function LocalPluginCatalogSource({
  embedded = false,
  active = true,
  deviceControl,
  onSelectCatalogTab,
}: {
  embedded?: boolean;
  active?: boolean;
  deviceControl?: CatalogDeviceControl;
  onSelectCatalogTab?: (tab: 'plugins' | 'skills') => void;
} = {}) {
  const { i18n, t } = useTranslation();
  const marketLocale = resolveSystemLocale(i18n.resolvedLanguage ?? i18n.language);
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { confirm } = useConfirmDialog();

  const showPluginMarketActionError = useCallback(
    async (error: unknown) => {
      if (extractIpcError(error)?.code === 'MUTATION_CANCELLED') return;
      toast.error(t(pluginMarketErrorKey(error)));
    },
    [t],
  );
  const { user, mode, dataOwnerId, dataOwnerGeneration, isAuthenticated } = useAuth();
  const reviewUpdates = usePluginReviewUpdates();
  const reviewUnread = reviewUpdates.updates.filter(item => item.unread);
  const feedback = reviewUpdates.feedback ?? [];
  const signInForContribution = useSignInToCindy('/plugins?myPlugins=1');
  const contributionOwner = JSON.stringify([dataOwnerId, dataOwnerGeneration, user?.id, mode]);
  const contributionOwnerRef = useRef(contributionOwner);
  contributionOwnerRef.current = contributionOwner;
  const contributionMounted = useRef(true);
  useEffect(() => {
    contributionMounted.current = true;
    return () => { contributionMounted.current = false; };
  }, []);
  const contributionCache = useRef<MyPluginsPageCache>({});
  const [contributionBusy, setContributionBusy] = useState(false);
  const [submissionRevision, setSubmissionRevision] = useState(0);
  const contributing = useRef<string | null>(null);
  const [publicationDialog, setPublicationDialog] = useState<PluginPublishDialogRequest | null>(null);
  const publicationDialogSequence = useRef(0);
  const [recommendationNonce] = useState(() => searchParams.get('recommendation'));
  const pendingRecommendation = useSyncExternalStore(
    subscribePendingPluginSuggestion,
    getPendingPluginSuggestion,
  );
  const recommendation =
    pendingRecommendation?.nonce === recommendationNonce &&
    pendingRecommendation.ownerId === dataOwnerId
      ? pendingRecommendation
      : null;
  const recommendationPageMounted = useRef(false);
  useEffect(() => {
    recommendationPageMounted.current = true;
    if (getPendingPluginSuggestion()?.ownerId !== dataOwnerId) cancelPendingPluginSuggestion();
    return () => {
      recommendationPageMounted.current = false;
      queueMicrotask(() => {
        if (!recommendationPageMounted.current && getPendingPluginSuggestion()?.phase === 'setup') {
          cancelPendingPluginSuggestion(recommendationNonce ?? undefined);
        }
      });
    };
  }, [dataOwnerId, recommendationNonce]);
  const continueRecommendation = useCallback(
    async (nonce: string | undefined, ghostId: string) => {
      if (!recommendationPageMounted.current || !nonce) return false;
      const snapshot = readPluginRecommendationSnapshot();
      if (
        snapshot.ownerId !== dataOwnerId ||
        !snapshot.sources.some((s) => s.ghostId === ghostId && s.enabled)
      )
        return false;
      const early = getPendingPluginSuggestion();
      if (!early || early.nonce !== nonce || !pendingSuggestionIsForGhost(early, ghostId)) return false;
      if (early.skillName && early.workingDir) {
        try {
          const dir = early.workingDir;
          const api = window.electronAPI.ghosts;
          if (api.projectPrefs) {
            const state = await api.projectPrefs({ directory: dir, view: crypto.randomUUID() });
            if (state.disabled.includes(ghostId)) await api.setProjectPrefs({ contextId: state.contextId, id: ghostId, disabled: false });
          } else if (api.workdirPrefsSync(dir).disabled.includes(ghostId)) {
            await window.electronAPI.ghosts.setWorkdirDisabled(dir, ghostId, false);
          }
        } catch {
          return false;
        }
        if (!recommendationPageMounted.current || getPendingPluginSuggestion()?.nonce !== nonce) return false;
      }
      const ready = readyPendingPluginSuggestion(nonce, dataOwnerId, ghostId);
      const pending = getPendingPluginSuggestion();
      if (!ready || !pending) return false;
      navigate(pendingPluginSuggestionReturnPath(pending), {
        state: { pluginSuggestionNonce: ready },
        flushSync: true,
      });
      return true;
    },
    [dataOwnerId, navigate],
  );
  const recommendationNotice = recommendation ? (
    <div
      role="status"
      className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-default)] px-4 py-3 text-13 text-[var(--text-secondary)]"
    >
      <span>
        {t('newChat.pluginSuggestions.pending', { task: recommendation.suggestion.label })}
      </span>
      <Button
        variant="secondary"
        tone="quiet"
        size="sm"
        compact
        type="button"
        onClick={() => cancelPendingPluginSuggestion(recommendation.nonce)}
      >
        {t('newChat.pluginSuggestions.cancel')}
      </Button>
    </div>
  ) : null;
  const showEnterprise = user?.membershipKind === 'org';
  const contributor = mode === 'cloud' && (user?.membershipKind === 'personal' || user?.membershipKind === 'org');
  const ghosts = useInstalledGhosts();
  useMainViewVisibilityRevision();
  const installedGhostMarketKey = useMemo(
    () => installedGhostMarketKeyFor(ghosts),
    [ghosts],
  );
  const installedGhostLocationsKey = useMemo(
    () =>
      ghosts
        .map((ghost) => `${ghost.manifest.id}\0${ghost.dir}`)
        .sort()
        .join('\0'),
    [ghosts],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [settingsTarget, setSettingsTarget] = useState<string | null>(null);
  const catalogOwnerKey = pluginCatalogOwnerKey(mode, dataOwnerId, dataOwnerGeneration, marketLocale);
  const catalogMemory = usePluginCatalogMemory(catalogOwnerKey, 'local', location.key);
  const catalogMemoryRef = useRef(catalogMemory);
  catalogMemoryRef.current = catalogMemory;
  const [query, setQuery] = usePluginCatalogState(catalogMemory, 'query');
  const [catalogTab, setCatalogTab] = usePluginCatalogState(catalogMemory, 'catalogTab');
  const [installedLimit, setInstalledLimit] = usePluginCatalogState(catalogMemory, 'installedLimit');
  const [marketTotal, setMarketTotal] = usePluginCatalogState(catalogMemory, 'marketTotal');
  const [catalogRevision, setCatalogRevision] = usePluginCatalogState(catalogMemory, 'catalogRevision');
  const [todayPool, setTodayPool] = usePluginCatalogState(catalogMemory, 'todayPool');
  const [recommendationBatch, setRecommendationBatch] = usePluginCatalogState(catalogMemory, 'recommendationBatch');
  const [consumedToday, setConsumedToday] = usePluginCatalogState(catalogMemory, 'consumedToday');
  const [todayLoaded, setTodayLoaded] = usePluginCatalogState(catalogMemory, 'todayLoaded');
  const browserCache = catalogMemory.browser;
  const secondaryTabs = useRef<HTMLDivElement>(null);
  const installedSentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let current = true;
    void (async () => {
      try {
        if (!catalogMemory.localeReady) {
          await window.electronAPI.setApplicationMenuLocale(marketLocale);
        }
        const items = await readPluginRecommendations(catalogMemory);
        if (current) { setTodayPool(items); setTodayLoaded(true); }
      } catch { if (current) { setTodayPool([]); setTodayLoaded(true); } }
    })();
    return () => { current = false; };
  }, [catalogMemory]);
  const [marketSnapshot, setMarketSnapshot] = usePluginCatalogState(catalogMemory, 'snapshot');
  const [openPanelId, setOpenPanelId] = useState<string | null>(null);
  const [panelActivation, setPanelActivation] = useState<ReturnType<typeof capturePluginViewIntent>>();
  const panelOwnerKey = ghostWebviewOwnerKey(mode, dataOwnerId);
  const relatedCache = relatedPluginCatalogCache(JSON.stringify([panelOwnerKey, dataOwnerGeneration]));
  const installedGridCache = pluginInstalledGrid(catalogMemory, query);
  const ignoredRoundKey = ignoredRoundStorageKey(mode, dataOwnerId);
  const [ignoredRound, setIgnoredRound] = useState(() => readIgnoredRound(ignoredRoundKey));
  useEffect(() => {
    setIgnoredRound(readIgnoredRound(ignoredRoundKey));
  }, [ignoredRoundKey]);
  const [originFilter, setOriginFilter] = usePluginCatalogState(catalogMemory, 'originFilter');
  const [searchScope, setSearchScope] = usePluginCatalogState(catalogMemory, 'searchScope');
  const [marketDetail, setMarketDetail] = useState<PluginMarketItem | PluginMarketDetail | null>(null);
  const [marketDetailError, setMarketDetailError] = useState<string | null>(null);
  const [marketDetailRefreshing, setMarketDetailRefreshing] = useState(false);
  const marketDetailEntry = useRef<{ owner: string; pluginId: string; source: PluginMarketInstallEntry } | undefined>(undefined);
  const relatedMarketTrail = useRef<{
    owner: string;
    items: Array<{ item: PluginMarketItem; source: PluginMarketInstallEntry } | { installedId: string }>;
  }>({ owner: catalogOwnerKey, items: [] });
  if (relatedMarketTrail.current.owner !== catalogOwnerKey) relatedMarketTrail.current = { owner: catalogOwnerKey, items: [] };
  const showMyPlugins = searchParams.has('myPlugins');
  const publishingId = showMyPlugins ? searchParams.get('contribution') : null;
  useEffect(() => {
    if (publishingId && publishingId === location.state?.publicationLink) return;
    if (!marketDetail && !selectedId && !marketDetailRefreshing) {
      relatedMarketTrail.current.items.length = 0;
      marketDetailEntry.current = undefined;
      if (location.state?.pluginReview?.direct) clearPluginReviewLocation(location, navigate);
    }
  }, [marketDetail, marketDetailRefreshing, selectedId, publishingId, location, navigate]);
  const detailCache = marketDetailCacheFor(catalogOwnerKey);
  const activeDetailCacheRef = useRef(detailCache);
  const foregroundDetailRefresh = useRef<(() => Promise<void>) | null>(null);
  activeDetailCacheRef.current = detailCache;
  const lastDetailScrollRef = useRef(0);
  useEffect(() => {
    if (!active) return;
    const onScroll = () => { lastDetailScrollRef.current = Date.now(); };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => document.removeEventListener('scroll', onScroll, true);
  }, [active]);
  const prefetchMarketDetail = useCallback((item: PluginMarketItem, isCurrent: () => boolean) => {
    const scrollStamp = lastDetailScrollRef.current;
    if (Date.now() - scrollStamp < 250) return;
    const fields = marketDetailFields(item);
    detailCache.prefetch(item.pluginId,
      async () => retainMarketDetailIcon(await window.electronAPI.pluginMarket.detail(item.pluginId, fields), item),
      () => isCurrent() && lastDetailScrollRef.current === scrollStamp && activeDetailCacheRef.current === detailCache, fields);
  }, [detailCache]);
  const viewKeyFor = (nextSelectedId: string | null, nextMarketPluginId: string | undefined) =>
    JSON.stringify([location.key, nextSelectedId, nextMarketPluginId]);
  const contributionViewKey = viewKeyFor(selectedId, marketDetail?.pluginId);
  const contributionView = useRef({ key: contributionViewKey, token: {} });
  if (contributionView.current.key !== contributionViewKey)
    contributionView.current = { key: contributionViewKey, token: {} };
  const pluginCatalogVisible = marketDetail === null && selectedId === null && !searchParams.has('myPlugins') && !searchParams.has('share');
  const {
    listRef: pluginCatalogListRef,
    onListScroll: onPluginCatalogScroll,
    capture: capturePluginCatalogScroll,
    requestRestore: requestPluginCatalogScrollRestore,
    clearPendingRestore: clearPluginCatalogScrollRestore,
  } = usePluginListScrollRestoration(pluginCatalogVisible, catalogMemory.scroll);
  const githubUpdates = useGithubReleaseUpdates(
    ghosts, active && pluginCatalogVisible, dataOwnerId, dataOwnerGeneration,
  );
  const [marketBusy, setMarketBusy] = useState<{ pluginId: string; intent: 'detail' | 'install' } | null>(null);
  const marketBusyId = marketBusy?.pluginId ?? null;
  const marketInstallBusyId = marketBusy?.intent === 'install' ? marketBusy.pluginId : null;
  const marketBusyLockRef = useRef<{ pluginId: string } | null>(null);
  const acquireMarketBusy = useCallback((pluginId: string, intent: 'detail' | 'install' = 'install') => {
    if (marketBusyLockRef.current !== null) return null;
    const lease = { pluginId, intent };
    marketBusyLockRef.current = lease;
    setMarketBusy(lease);
    return lease;
  }, []);
  const releaseMarketBusy = useCallback((lease: { pluginId: string }) => {
    if (marketBusyLockRef.current !== lease) return;
    marketBusyLockRef.current = null;
    setMarketBusy((current) => (current === lease ? null : current));
  }, []);
  const isMarketBusyLeaseActive = useCallback(
    (lease: { pluginId: string }) => marketBusyLockRef.current === lease,
    [],
  );
  const marketRefreshRequestRef = useRef(0);
  const lastMarketRefreshAtRef = useRef(0);
  const marketDetailRequestRef = useRef(0);
  const installedGhostMarketKeyRef = useRef(installedGhostMarketKey);
  const legacyRecoveryStatusRequestRef = useRef(0);
  const legacyRecoveryRetryRequestRef = useRef(0);
  const [legacyRecoveryStatus, setLegacyRecoveryStatus] =
    useState<LegacyGhostRecoveryStatus | null>(null);
  const [legacyRecoveryRetrying, setLegacyRecoveryRetrying] = useState(false);
  const refreshMarket = useCallback(async (preserveOnError = false, background = false, renewIcons = false) => {
    installedGhostMarketKeyRef.current = installedGhostMarketKeyFor(readInstalledGhostsSnapshot());
    const requestId = ++marketRefreshRequestRef.current;
    const owner = contributionOwnerRef.current;
    const memory = catalogMemoryRef.current;
    const current = () => requestId === marketRefreshRequestRef.current && contributionOwnerRef.current === owner && catalogMemoryRef.current === memory;
    try {
      const snapshot = await readLocalPluginSnapshot(memory, !background, renewIcons);
      if (!current()) return;
      setMarketSnapshot(snapshot);
      lastMarketRefreshAtRef.current = Date.now();
      if (!renewIcons && current()) await memory.browser.current.refresh?.();
      if (preserveOnError && snapshot.unavailableReason !== null) {
        throw new Error(snapshot.unavailableReason);
      }
    } catch (error) {
      if (!current()) return;
      setMarketSnapshot((current) =>
        current
          ? current
          : {
              items: [],
              unavailableReason: error instanceof Error ? error.message : String(error),
              customSourceNames: [],
              unavailableCustomSourceNames: [],
            },
      );
      if (preserveOnError) throw error;
    }
  }, []);
  useEffect(() => clearFailedPluginInstallProgress, []);
  useEffect(() => {
    setMarketDetail(null);
    marketBusyLockRef.current = null;
    setMarketBusy(null);
    dropStalePluginInstallProgress();
    marketDetailRequestRef.current += 1;
    void refreshMarket();
  }, [clearPluginCatalogScrollRestore, refreshMarket, mode, dataOwnerId, dataOwnerGeneration]);
  const refreshMarketOnForeground = useCallback(async () => {
    await Promise.all([refreshMarket(true), foregroundDetailRefresh.current?.()]);
  }, [refreshMarket]);
  usePluginMarketForegroundRefresh(refreshMarketOnForeground, lastMarketRefreshAtRef);
  useEffect(() => {
    return window.electronAPI.pluginMarket.onUpdateConsentHoldsChanged(() => {
      void refreshMarketOnForeground().catch(() => undefined);
    });
  }, [refreshMarketOnForeground]);
  useEffect(() => {
    if (
      installedGhostMarketKeyRef.current === installedGhostMarketKey ||
      marketBusyLockRef.current !== null
    ) {
      return;
    }
    void refreshMarket(true).catch(() => undefined);
  }, [installedGhostMarketKey, marketBusyId, refreshMarket]);
  const activeSessionWorkingDir = useSyncExternalStore(
    subscribeToLastWorkingDir,
    getLastWorkingDir,
    getLastWorkingDir,
  );
  const recentWorkdirs = usePluginRecentWorkdirs();
  const [scopeDir, setScopeDir] = useState<string | null>(null);
  const scopeDirRef = useRef<string | null>(scopeDir);
  const projectRequest = useRef(0);
  const [projectView] = useState(() => crypto.randomUUID());
  const [projectReady, setProjectReady] = useState(false);
  const scopeKeyRef = useRef<string | undefined>(undefined);
  scopeDirRef.current = scopeDir;
  const [projectDisabled, setProjectDisabled] = useState<Set<string>>(() => new Set());
  const handlePickScope = useCallback((dir: string | null) => {
    const request = ++projectRequest.current;
    setProjectReady(false);
    setScopeDir(dir);
    scopeDirRef.current = dir;
    scopeKeyRef.current = undefined;
    if (!dir) {
      setProjectDisabled(new Set());
      return;
    }
    if (window.electronAPI.ghosts.projectPrefs) {
      void window.electronAPI.ghosts.projectPrefs({ directory: dir, view: projectView }).then(state => {
        if (request !== projectRequest.current || scopeDirRef.current !== dir) return;
        setProjectDisabled(new Set(state.disabled));
        setProjectReady(true);
      }).catch(() => {
        if (request === projectRequest.current) toast.error(t('projectCapabilities.selectMain'));
      });
      return;
    }
    try {
      const policy = window.electronAPI.ghosts.workdirPrefsSync(dir);
      setProjectReady(true);
      scopeKeyRef.current = policy.workdirKey;
      setProjectDisabled(new Set(policy.disabled));
    } catch {
      setProjectDisabled(new Set());
    }
  }, [projectView, t]);
  useEffect(() => {
    if (!recommendation) return;
    const target = recommendation.suggestion.pluginId
      ? findInstalledGhostByInstanceId(ghosts, recommendation.suggestion.pluginId)
      : undefined;
    handlePickScope(target?.enabled ? recommendation.workingDir : null);
  }, [recommendation?.nonce, handlePickScope]);
  const effectiveEnabled = useCallback(
    (id: string, globallyEnabled: boolean) =>
      scopeDir === null ? globallyEnabled : projectReady && globallyEnabled && !projectDisabled.has(id),
    [projectDisabled, scopeDir, projectReady],
  );
  useEffect(() => window.electronAPI.ghosts.onWorkdirPrefsChanged?.((policy, ownerStamp) => {
    if (!scopeDirRef.current || !isDataOwnerPushCurrent(ownerStamp)) return;
    if (scopeKeyRef.current === undefined) { handlePickScope(scopeDirRef.current); return; }
    if (scopeKeyRef.current === policy.workdirKey) setProjectDisabled(new Set(policy.disabled));
  }), [handlePickScope]);
  useEffect(
    () =>
      window.electronAPI.ghosts.onChanged(() => {
        const dir = scopeDirRef.current;
        if (dir) handlePickScope(dir);
      }),
    [handlePickScope],
  );
  useEffect(() => {
    legacyRecoveryStatusRequestRef.current += 1;
    legacyRecoveryRetryRequestRef.current += 1;
    setLegacyRecoveryRetrying(false);
  }, [dataOwnerId, mode]);
  useEffect(() => {
    const requestId = ++legacyRecoveryStatusRequestRef.current;
    if (mode !== 'cloud' || !dataOwnerId) {
      setLegacyRecoveryStatus(null);
      return;
    }
    void window.electronAPI.ghosts
      .legacyRecoveryStatus()
      .then((status) => {
        if (requestId !== legacyRecoveryStatusRequestRef.current) return;
        setLegacyRecoveryStatus(status.state === 'none' ? null : status);
      })
      .catch(() => {
        if (requestId === legacyRecoveryStatusRequestRef.current) {
          setLegacyRecoveryStatus(null);
        }
      });
  }, [dataOwnerId, installedGhostLocationsKey, mode]);
  useEffect(() => {
    const target = searchParams.get('ghost');
    if (!target) return;
    setSelectedId(target);
    const next = new URLSearchParams(searchParams);
    next.delete('ghost');
    if (next.get('section') === 'settings') {
      marketDetailRequestRef.current += 1;
      setSettingsTarget(target);
      setMarketDetail(null);
      next.delete('section');
      if (next.get('device') === 'local') next.delete('device');
    } else {
      setSettingsTarget(null);
    }
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);
  useEffect(() => {
    const target = searchParams.get('panel');
    if (!target) return;
    setPanelActivation(takePluginViewNavigation(location.state, target, 'panel'));
    setOpenPanelId(target);
    const next = new URLSearchParams(searchParams);
    next.delete('panel');
    setSearchParams(next, { replace: true });
  }, [location.state, searchParams, setSearchParams]);
  const marketItems = useMemo(() => marketSnapshot?.items ?? [], [marketSnapshot]);
  const { publicPublishersByPluginId, marketItemsByPluginId, installedMarketItemsByGhostId } = useMemo(() => {
    const publishers = new Map<string, PluginMarketItem['publisherKind']>();
    const byPluginId = new Map<string, PluginMarketItem>();
    const installedByGhostId = new Map<string, PluginMarketItem[]>();
    for (const item of marketItems) {
      byPluginId.set(item.pluginId, item);
      if (publicPublisherFilter(item)) publishers.set(item.pluginId, item.publisherKind);
      if (item.installState === 'installed' || item.installState === 'update-available') {
        const bucket = installedByGhostId.get(item.ghostId);
        if (bucket) bucket.push(item);
        else installedByGhostId.set(item.ghostId, [item]);
      }
    }
    return {
      publicPublishersByPluginId: publishers,
      marketItemsByPluginId: byPluginId,
      installedMarketItemsByGhostId: installedByGhostId,
    };
  }, [marketItems]);
  const todayCandidates = useMemo(() => todayPool.filter(item => {
    const latest = marketItemsByPluginId.get(item.pluginId) ?? item;
    return !consumedToday.has(item.pluginId) && latest.installState !== 'installed' && latest.installState !== 'update-available';
  }), [todayPool, marketItemsByPluginId, consumedToday]);
  const todayItems = useMemo(() => selectPluginRecommendationBatch(todayCandidates, recommendationBatch), [todayCandidates, recommendationBatch]);
  const customSourceNames = useMemo(
    () => marketSnapshot?.customSourceNames ?? [],
    [marketSnapshot?.customSourceNames],
  );
  const catalogDataRevision = useMemo(() => JSON.stringify([
    catalogRevision, showEnterprise, user?.orgId, installedGhostMarketKey, customSourceNames,
    marketSnapshot?.organizationAccessError ?? null, marketSnapshot?.unavailableCustomSourceNames ?? [],
    marketSnapshot?.items.map(item => [item.pluginId, item.installState, item.releaseId, item.version]) ?? [],
  ]), [catalogRevision, showEnterprise, user?.orgId, installedGhostMarketKey, customSourceNames, marketSnapshot]);
  const [addMarketplaceOpen, setAddMarketplaceOpen] = useState(false);
  const [githubInstallOwner, setGithubInstallOwner] = useState<string | null>(null);
  const githubUpdateByInstanceId = useMemo(
    () => new Map(githubUpdates.map((update) => [update.instanceId, update])),
    [githubUpdates],
  );
  const allInstalledItems = useMemo<PresentedGhostPluginItem[]>(
    () =>
      ghosts
        .filter(
          (ghost) =>
            ghost.manifest.id !== 'cindy-mivo' ||
            !ghosts.some((candidate) => candidate.manifest.id === 'xd-mivo'),
        )
        .map((ghost) => {
          const marketItem = marketItemForInstalledGhost(
            installedMarketItemsByGhostId.get(ghost.manifest.id) ?? [],
            ghost,
          );
          const presentation = marketPresentationForInstalledGhost(ghost, marketItem);
          const listItem = toGhostPluginListItem(ghost, presentation);
          const marketUpdate = ghost.retirement ? null : pluginUpdateForInstalledVersion(marketItem);
          const recordedPublisher = ghost.publishingSource?.kind === 'public-market'
            ? publicPublishersByPluginId.get(ghost.publishingSource.pluginId)
            : undefined;
          return {
            ...listItem,
            localIconDataUrl: ghostPluginIconSource(ghost.iconDataUrl),
            origin: marketItem ? pluginPresentationOrigin(marketItem) : listItem.origin,
            organizationAdopted: marketItem ? isOrganizationAdoptedPlugin(marketItem) : listItem.organizationAdopted === true,
            publisherKind: recordedPublisher ?? listItem.publisherKind,
            marketItem,
            author: presentation
              ? presentation.author
              : ghost.publishingSource?.kind === 'public-market' ||
                  (marketItem?.sourceType === 'server' && marketItem.scope === 'public')
                ? null
                : ghost.manifest.author ?? null,
            marketUpdate: isUpdateWaiting(marketUpdate) ? null : marketUpdate,
            githubUpdate: marketUpdate
              ? null
              : githubUpdateByInstanceId.get(installedGhostStoragePart(ghost)) ?? null,
          };
        }),
    [ghosts, installedMarketItemsByGhostId, publicPublishersByPluginId, githubUpdateByInstanceId],
  );
  const installedItems = useMemo(
    () =>
      showEnterprise
        ? allInstalledItems
        : allInstalledItems.filter((item) => item.origin !== 'organization'),
    [allInstalledItems, showEnterprise],
  );
  const publishableInstalledItems = useMemo(() => {
    const eligible = new Set(ghosts.filter((ghost) =>
      ghost.publishingSource?.kind === 'local' &&
      !localPublishingUnavailableKey(
        ghost,
        marketItemForInstalledGhost(installedMarketItemsByGhostId.get(ghost.manifest.id) ?? [], ghost),
      ),
    ).map(installedGhostStoragePart));
    return allInstalledItems.filter((item) => eligible.has(item.id));
  }, [ghosts, installedMarketItemsByGhostId, allInstalledItems]);
  const teamPublishableInstalledItems = useMemo(() => {
    if (!showEnterprise) return [];
    const eligible = new Set(ghosts.filter((ghost) => teamPublishingUnavailableKey(ghost) === null)
      .map(installedGhostStoragePart));
    return allInstalledItems.filter((item) => eligible.has(item.id));
  }, [ghosts, allInstalledItems, showEnterprise]);
  const { track: trackTeamPublish } = useTeamPublishProgress();
  const startTeamPublish = useCallback(async (instanceId: string) => {
    try {
      const started = await window.electronAPI.pluginPublisher.startInstalled(instanceId);
      const name = teamPublishableInstalledItems.find((item) => item.id === instanceId)?.name ?? instanceId;
      trackTeamPublish(started.transferId, name);
      return true;
    } catch {
      return false;
    }
  }, [teamPublishableInstalledItems, trackTeamPublish]);
  const teamPublishing = useMemo(() => showEnterprise ? {
    orgName: user?.orgName ?? user?.orgSlug ?? '',
    plugins: teamPublishableInstalledItems,
    onStart: startTeamPublish,
  } : undefined, [showEnterprise, user?.orgName, user?.orgSlug, teamPublishableInstalledItems, startTeamPublish]);
  const detailTeamPlugins = useTeamPlugins(Boolean(teamPublishing) && publicationDialog?.owner === contributionOwner,
    contributionOwner, publicationDialog?.id ?? 0);
  const searchedInstalledItems = useMemo(
    () => filterGhostPluginItems(installedItems, query),
    [installedItems, query],
  );
  const effectiveOriginFilter =
    !showEnterprise && originFilter === 'organization'
      ? 'all'
      : originFilter === 'custom' && customSourceNames.length === 0
        ? 'all'
        : originFilter;

  const displayInstalledItems = useMemo(
    () => sortInstalledForDisplay(searchedInstalledItems, { locale: marketLocale }),
    [searchedInstalledItems, marketLocale],
  );
  const primaryInstalledItems = useMemo(
    () => displayInstalledItems.slice(0, installedLimit),
    [displayInstalledItems, installedLimit],
  );
  const showInstalledEmpty = installedItems.length === 0 && !legacyRecoveryStatus &&
    (catalogTab === 'installed' || !!query.trim());
  useEffect(() => {
    const sentinel = installedSentinel.current;
    const root = pluginCatalogListRef.current;
    if (!pluginCatalogVisible || (!query.trim() && catalogTab !== 'installed') || !sentinel || !root
      || installedLimit >= displayInstalledItems.length) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setInstalledLimit(count => Math.min(count + PLUGIN_PAGE_SIZE, displayInstalledItems.length));
    }, { root, rootMargin: '80px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [catalogTab, query, pluginCatalogVisible, installedLimit, displayInstalledItems.length, pluginCatalogListRef]);

  const updatableInstalledItems = useMemo(
    () => installedItems.filter((item) => !item.restartRequired && (item.marketUpdate !== null || item.githubUpdate !== null)),
    [installedItems],
  );
  const githubBannerUpdates = useMemo<NamedGithubReleaseUpdate[]>(
    () => updatableInstalledItems.flatMap((item) =>
      item.githubUpdate ? [{ ...item.githubUpdate, name: item.name }] : []),
    [updatableInstalledItems],
  );
  const currentRoundKey = useMemo(
    () => updateRoundKey(marketItems, githubBannerUpdates),
    [marketItems, githubBannerUpdates],
  );
  const handleIgnoreRound = useCallback(() => {
    try {
      window.localStorage.setItem(ignoredRoundKey, currentRoundKey);
    } catch {
    }
    setIgnoredRound(currentRoundKey);
  }, [currentRoundKey, ignoredRoundKey]);

  const updateBatch = useSyncExternalStore(subscribeUpdateAllBatch, getUpdateAllBatchState);
  const updateRows = updateBatch.rows;
  const batchRunning = updateBatch.running;
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  useEffect(() => {
    reconcileUpdateAllBatch(marketItems);
  }, [ghosts, marketItems, mode, dataOwnerId]);
  const hasUnfinishedBatch = updateRows !== null && !isBatchFinished(updateRows);
  const bannerVisible =
    hasUnfinishedBatch ||
    (updatableInstalledItems.length > 0 &&
      (currentRoundKey === '' || ignoredRound !== currentRoundKey));
  const selectedGhost = selectedId
    ? (findInstalledGhostByInstanceId(ghosts, selectedId) ?? null)
    : null;
  const selectedPresentation = selectedGhost
    ? marketPresentationForInstalledGhost(
        selectedGhost,
        marketItemForInstalledGhost(marketItems, selectedGhost),
      )
    : null;
  const selectedDetail = selectedGhost
    ? toGhostPluginDetail(selectedGhost, selectedPresentation)
    : null;
  const selectedMarketInstall = selectedGhost
    ? marketItemForInstalledGhost(marketItems, selectedGhost)
    : null;
  const selectedMarketUpdate = selectedDetail
    ? pluginUpdateForInstalledVersion(selectedMarketInstall)
    : null;
  const updatePluginId = selectedMarketUpdate?.pluginId;
  const updateReleaseId = selectedMarketUpdate?.releaseId;
  const historyPluginId = selectedMarketInstall?.sourceType === 'server' ? selectedMarketInstall.pluginId : undefined;
  const historyReleaseId = historyPluginId ? selectedMarketInstall?.releaseId : undefined;
  const notesPluginId = historyPluginId ?? updatePluginId;
  const notesReleaseId = historyReleaseId ?? updateReleaseId;
  const cachedUpdate = notesPluginId ? detailCache.peek(notesPluginId) : undefined;
  const catalogOnline = useSyncExternalStore(subscribeCatalogOnline, () => navigator.onLine);
  const updateNotes = updatePluginId && cachedUpdate?.releaseId === updateReleaseId
    ? cachedUpdate?.manifest.releaseNotes : undefined;
  const releaseUpdates = catalogOnline && cachedUpdate?.releaseId === historyReleaseId ? cachedUpdate?.updates : undefined;
  const [, setUpdateNotesRevision] = useState(0);
  useEffect(() => {
    if (!active || !selectedId || !notesPluginId || !notesReleaseId || !catalogOnline) return;
    const cached = detailCache.peek(notesPluginId);
    if (cached?.releaseId === notesReleaseId && (!historyPluginId || cached.updates !== undefined)) return;
    let current = true;
    let requested = false;
    const fields = historyPluginId ? { includeUpdates: true, includeReadme: false } : undefined;
    const load = (mode: 'open' | 'background') => detailCache.load(notesPluginId, () => {
      requested = true;
      return window.electronAPI.pluginMarket.detail(notesPluginId, fields);
    }, mode, () => current, fields).catch(() => undefined);
    void (async () => {
      let result = await load(cached && cached.releaseId !== notesReleaseId ? 'background' : 'open');
      if (current && historyPluginId && !requested && result?.releaseId !== notesReleaseId) {
        result = await load('background');
      }
      if (current && result?.releaseId === notesReleaseId) setUpdateNotesRevision(revision => revision + 1);
    })();
    return () => { current = false; };
  }, [active, catalogOnline, detailCache, historyPluginId, notesPluginId, notesReleaseId, selectedId]);
  const selectedMainViewSidebarVisible = selectedDetail?.hasMainView
    ? readMainViewSidebarVisible(dataOwnerId, selectedDetail.id)
    : true;

  const openPanelGhost = useMemo(() => {
    if (!openPanelId) return null;
    const ghost = findInstalledGhostByInstanceId(ghosts, openPanelId) ?? null;
    if (!ghost) return null;
    if (ghost.manifest.panel?.position !== 'tab') return null;
    if (!effectiveEnabled(installedGhostStoragePart(ghost), ghost.enabled)) return null;
    return ghost;
  }, [effectiveEnabled, ghosts, openPanelId]);
  useEffect(() => {
    if (openPanelId && !openPanelGhost) setOpenPanelId(null);
  }, [openPanelGhost, openPanelId]);
  const panelOwnerKeyRef = useRef(panelOwnerKey);
  useEffect(() => {
    const previous = panelOwnerKeyRef.current;
    if (previous === panelOwnerKey) return;
    panelOwnerKeyRef.current = panelOwnerKey;
    setOpenPanelId((current) => nextOpenPanelIdForOwner(previous, panelOwnerKey, current));
  }, [panelOwnerKey]);

  const globalTabs = useGlobalTabs();
  const panelStatus = useMemo(() => {
    if (!selectedDetail || selectedDetail.panelMinWidth === null) return null;
    if (selectedDetail.tabPanel) return t('settings.ghosts.detail.panelPageHosted');
    const inSidebar = globalTabs.some(
      (tab) => (tab.state as { instanceId?: string } | null)?.instanceId === selectedDetail.id,
    );
    return inSidebar
      ? t('settings.ghosts.detail.panelInSidebar')
      : t('settings.ghosts.detail.panelDismissed');
  }, [globalTabs, selectedDetail, t]);

  const handleToggle = useCallback(
    async (id: string, enabled: boolean, displayName: string) => {
      const pendingNonce = getPendingPluginSuggestion()?.nonce;
      try {
        const dir = scopeDirRef.current;
        if (dir) {
          const api = window.electronAPI.ghosts;
          const state = await api.projectPrefs?.({ directory: dir, view: projectView });
          if (scopeDirRef.current !== dir) return;
          const result = state ? await api.setProjectPrefs({ contextId: state.contextId, id, disabled: !enabled })
            : await api.setWorkdirDisabled(dir, id, !enabled);
          if (scopeDirRef.current === dir) setProjectDisabled(new Set(result.disabled));
          toast.success(
            t(
              enabled
                ? 'settings.ghosts.toast.projectEnabled'
                : 'settings.ghosts.toast.projectDisabled',
              { name: displayName },
            ),
          );
        } else {
          await window.electronAPI.ghosts.setEnabled(id, enabled);
        }
        if (enabled) await continueRecommendation(pendingNonce, id);
      } catch (error) {
        toast.error(t(ghostInstallErrorKey(extractIpcError(error)?.code)));
      }
    },
    [continueRecommendation, projectView, t],
  );

  const installMarketPackage = useCallback(
    async (input: {
      pluginId: string;
      options: PluginMarketInstallOptions;
      isStillActive: () => boolean;
    }): Promise<{ ghost: InstalledGhost; deferred?: true } | null> => {
      const result = await window.electronAPI.pluginMarket.install(input.pluginId, input.options);
      if (!input.isStillActive()) return null;
      if (!result.deferred) {
        setConsumedToday(current => new Set([...current, input.pluginId]));
      }
      return result;
    },
    [],
  );

  const handleMarketUpdate = useCallback(
    async (instanceId: string) => {
      const installedGhost = findInstalledGhostByInstanceId(ghosts, instanceId) ?? null;
      const marketItem = installedGhost
        ? marketItemForInstalledGhost(marketItems, installedGhost)
        : null;
      if (
        !marketItem ||
        !marketReviewTargetsInstalledGhost(marketItem, installedGhost?.approval.state)
      ) {
        return;
      }
      if (!installedGhost) {
        toast.error(t('settings.ghosts.market.errors.stateChanged'));
        await refreshMarket();
        return;
      }
      const marketBusyLease = acquireMarketBusy(marketItem.pluginId);
      if (!marketBusyLease) return;
      beginPluginInstallProgress(marketItem.pluginId);
      try {
        const next = await window.electronAPI.pluginMarket.detail(marketItem.pluginId);
        if (!isMarketBusyLeaseActive(marketBusyLease)) return;
        if (!marketReviewTargetsInstalledGhost(next, installedGhost.approval.state)) {
          toast.error(t('settings.ghosts.market.errors.stateChanged'));
          await refreshMarket();
          return;
        }
        const options: PluginMarketInstallOptions = {
          expectedReleaseId: next.releaseId,
          expectedManifest: next.manifest,
          expectedInstalledApproval: ghostInstallApprovalToken(installedGhost.approval),
          allowSourceReplacement: false,
        };
        const installResult = await installMarketPackage({
          pluginId: next.pluginId,
          options,
          isStillActive: () => isMarketBusyLeaseActive(marketBusyLease),
        });
        if (!installResult || !isMarketBusyLeaseActive(marketBusyLease)) return;
        const { ghost, deferred } = installResult;
        succeedPluginInstallProgress(marketItem.pluginId);
        toast.success(
          deferred
            ? t('settings.ghosts.toast.updateScheduled', {
                name: ghost.manifest.name,
              })
            : t('settings.ghosts.toast.updated', {
                name: ghost.manifest.name,
                version: ghost.manifest.version,
              }),
        );
        await refreshMarket();
      } catch (error) {
        if (isMarketBusyLeaseActive(marketBusyLease)) {
          if (extractIpcError(error)?.code !== 'MUTATION_CANCELLED') {
            failPluginInstallProgress(marketItem.pluginId, t(pluginMarketErrorKey(error)));
          }
          await showPluginMarketActionError(error);
        }
      } finally {
        endPluginInstallProgress(marketItem.pluginId);
        releaseMarketBusy(marketBusyLease);
      }
    },
    [
      acquireMarketBusy,
      ghosts,
      isMarketBusyLeaseActive,
      installMarketPackage,
      marketItems,
      refreshMarket,
      releaseMarketBusy,
      showPluginMarketActionError,
      t,
    ],
  );

  const handleUpdate = useCallback(async () => {
    if (!selectedDetail) return;
    if (selectedMarketUpdate) {
      await handleMarketUpdate(selectedDetail.id);
      return;
    }
    await pickAndUpdateGhost(selectedDetail.id, { t });
  }, [handleMarketUpdate, selectedDetail, selectedMarketUpdate, t]);

  const handleRecoverInstall = useCallback(
    async (instanceId: string) => {
      const installedGhost = findInstalledGhostByInstanceId(ghosts, instanceId) ?? null;
      if (installedGhost?.builtin) return;
      if (
        ghostReapprovalRoute(installedGhost ? marketItemForInstalledGhost(marketItems, installedGhost) : null) ===
        'market'
      ) {
        await handleMarketUpdate(instanceId);
        return;
      }
      await pickAndUpdateGhost(instanceId, { t });
    },
    [ghosts, handleMarketUpdate, marketItems, t],
  );

  const handleUpdateFromFile = useCallback(async () => {
    if (!selectedDetail) return;
    await pickAndUpdateGhost(selectedDetail.id, { t });
  }, [selectedDetail, t]);

  useEffect(
    () =>
      setUpdateAllBatchHooks({
        refreshMarket: () => refreshMarket(),
      }),
    [refreshMarket],
  );
  const handleUpdateAll = useCallback(() => {
    const current = getUpdateAllBatchState();
    if (current.running || (current.rows !== null && !isBatchFinished(current.rows))) {
      setUpdateDialogOpen(true);
      return;
    }
    if (marketBusyLockRef.current !== null) return;
    startUpdateAllBatch(
      updatableInstalledItems.flatMap((item) => (item.marketUpdate ? [item.marketUpdate] : [])),
      githubBannerUpdates,
    );
    setUpdateDialogOpen(true);
  }, [githubBannerUpdates, updatableInstalledItems]);

  const handleGithubUpdate = useCallback(
    async (update: GithubReleaseUpdate) => {
      if (getUpdateAllBatchState().running) return;
      const ghost = findInstalledGhostByInstanceId(ghosts, update.instanceId);
      const target = ghost ? githubReleaseTarget(ghost) : null;
      if (!ghost || !target) return;
      const key = githubUpdateKey(update.instanceId);
      const lease = acquireMarketBusy(key);
      if (!lease) return;
      beginPluginInstallProgress(key);
      try {
        const reply = await runGithubReleaseUpdate({ target, assetId: update.assetId, progressKey: key });
        if (!isMarketBusyLeaseActive(lease)) return;
        const outcome = githubRowOutcome(reply);
        if (outcome.status === 'failed') {
          failPluginInstallProgress(key, outcome.errorText);
          toast.error(outcome.errorText);
        } else if (outcome.updated) {
          succeedPluginInstallProgress(key);
          toast.success(
            t('settings.ghosts.toast.updated', {
              name: ghost.manifest.name,
              version: outcome.version ?? update.version,
            }),
          );
        }
      } catch (error) {
        if (isMarketBusyLeaseActive(lease) && extractIpcError(error)?.code !== 'MUTATION_CANCELLED') {
          const text = t(pluginMarketErrorKey(error));
          failPluginInstallProgress(key, text);
          toast.error(text);
        }
      } finally {
        endPluginInstallProgress(key);
        releaseMarketBusy(lease);
      }
    },
    [acquireMarketBusy, ghosts, isMarketBusyLeaseActive, releaseMarketBusy, t],
  );

  const handleInstall = useCallback(async () => {
    const picked = await window.electronAPI.ghosts.pickFile().catch(() => null);
    if (!picked || 'canceled' in picked) return;
    await importCindyFile(picked.filePath, {
      t,
      openThemes: () => navigate('/settings?tab=appearance'),
      openPluginPanel: (instanceId) => {
        setSelectedId(null);
        setPanelActivation(capturePluginViewIntent(instanceId, 'panel', 'automatic'));
        setOpenPanelId(instanceId);
      },
    });
  }, [navigate, t]);

  const handleRetryLegacyRecovery = useCallback(async () => {
    legacyRecoveryStatusRequestRef.current += 1;
    const requestId = ++legacyRecoveryRetryRequestRef.current;
    setLegacyRecoveryRetrying(true);
    try {
      const status = await window.electronAPI.ghosts.retryLegacyRecovery();
      if (requestId === legacyRecoveryRetryRequestRef.current) {
        setLegacyRecoveryStatus(status.state === 'none' ? null : status);
      }
    } catch {
      const status = await window.electronAPI.ghosts.legacyRecoveryStatus().catch(() => null);
      if (requestId === legacyRecoveryRetryRequestRef.current) {
        setLegacyRecoveryStatus(status && status.state !== 'none' ? status : null);
      }
    } finally {
      if (requestId === legacyRecoveryRetryRequestRef.current) {
        await refreshMarket().catch(() => undefined);
        if (requestId === legacyRecoveryRetryRequestRef.current) {
          setLegacyRecoveryRetrying(false);
        }
      }
    }
  }, [refreshMarket]);

  const handleCreateWithCindy = useCallback(async () => {
    const owner = getDataOwnerGeneration();
    const agentKind = dbToMakerAgentKind(normalizeDbAgentKind(getWorkspaceDraft().vendor));
    const commands = await loadAllCommands(agentKind, null);
    if (!isDataOwnerGenerationCurrent(owner)) return;
    const creator = commands.find((command) => (
      command.kind === 'agent-skill'
      && command.builtIn === true
      && command.enabled !== false
      && !isSlashCommandUnavailable(command)
      && (command.name === CINDY_PLUGIN_CREATOR_NAME
        || command.name === `cindy:${CINDY_PLUGIN_CREATOR_NAME}`)
    ));
    if (!creator) {
      toast.error(t('settings.ghosts.page.creatorUnavailable'));
      return;
    }
    const existing = getComposerDraft(NEW_MAKER_DRAFT_KEY);
    const started = existing?.builtInSkillIntent?.name === CINDY_PLUGIN_CREATOR_NAME ? existing : undefined;
    const firstBlock = existing?.text?.content?.[0];
    const leading = firstBlock?.type === 'paragraph'
      ? leadingSlashInvocation(firstBlock.content?.[0]?.text ?? '')?.name
      : undefined;
    const restored = leading === CINDY_PLUGIN_CREATOR_NAME || leading === `cindy:${CINDY_PLUGIN_CREATOR_NAME}`
      ? leading
      : undefined;
    const keptText = started?.text ?? (restored ? existing?.text : undefined);
    const previousBlocks = tiptapDocHasContent(existing?.text) ? existing?.text?.content ?? [] : [];
    if (previousBlocks.length === 0) clearComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);
    const command = plainTextToTiptapDoc(`/${creator.name} ${t('settings.ghosts.page.createPrompt')}`);
    saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
      ...existing,
      text: keptText ?? { ...command, content: [...(command.content ?? []), ...previousBlocks] },
      builtInSkillIntent: started?.builtInSkillIntent ?? { name: CINDY_PLUGIN_CREATOR_NAME, commandName: restored ?? creator.name },
      attachments: existing?.attachments ?? [],
      focusAtEnd: true,
    });
    openNewTaskLocalDialogue(navigate);
  }, [navigate, t]);

  const openGhostConfiguration = useCallback((id: string) => {
    clearPluginReviewLocation(location, navigate);
    marketDetailRequestRef.current += 1;
    setMarketDetail(null);
    setSelectedId(id);
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        document
          .getElementById('ghost-configuration-title')
          ?.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
      });
    });
  }, [location, navigate]);

  const handleUseGhost = useCallback(
    async (id: string, displayName: string) => {
      const ghost = findInstalledGhostByInstanceId(ghosts, id) ?? null;
      if (!ghost) return;
      if (!ghost.manifest.command || ghost.retirement) return;
      const owner = contributionOwnerRef.current;
      const view = contributionView.current.token;
      const stillHere = () => contributionMounted.current && contributionOwnerRef.current === owner &&
        contributionView.current.token === view;
      let setupStatus: GhostSetupStatus | null = null;
      try {
        setupStatus = await window.electronAPI.ghosts.setupStatus(id);
      } catch {
        setupStatus = null;
      }
      if (setupStatus && !setupStatus.ready) {
        if (!stillHere()) return;
        const goConfigure = await confirm({
          title: t('settings.ghosts.setupGate.title', { name: displayName }),
          description: formatSetupGateDescription(setupStatus, t),
          confirmText: t('settings.ghosts.setupGate.configure'),
          cancelText: t('settings.ghosts.setupGate.cancel'),
          autoFocusConfirm: true,
        });
        if (goConfigure && stillHere()) openGhostConfiguration(id);
        return;
      }
      const existing = getComposerDraft(NEW_MAKER_DRAFT_KEY);
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: existing?.text ?? null,
        attachments: existing?.attachments ?? [],
        quotes: existing?.quotes ?? [],
        browserComments: existing?.browserComments ?? [],
        ...(ghost.manifest.command ? { pendingGhostId: installedGhostStoragePart(ghost) } : {}),
        focusAtEnd: existing?.focusAtEnd === true,
      });
      openNewTaskLocalDialogue(navigate);
    },
    [confirm, ghosts, navigate, openGhostConfiguration, t],
  );

  const handleOpenPanel = useCallback(
    (id: string) => {
      if (openPanelId !== id) setPanelActivation(capturePluginViewIntent(id, 'panel'));
      setOpenPanelId(id);
    },
    [openPanelId],
  );

  const handleTogglePanel = useCallback(
    (id: string) => {
      if (openPanelId === id) {
        setOpenPanelId(null);
        setPanelActivation(undefined);
        return;
      }
      handleOpenPanel(id);
    },
    [handleOpenPanel, openPanelId],
  );

  const handlePrimaryAction = useCallback(
    (item: Pick<GhostPluginListItem, 'id' | 'name' | 'tabPanel' | 'canUse'>) => {
      const action = ghostPrimaryAction(item);
      if (action === 'panel') {
        handleOpenPanel(item.id);
        return;
      }
      if (action === 'command') {
        void handleUseGhost(item.id, item.name);
        return;
      }
      setSelectedId(item.id);
    },
    [handleOpenPanel, handleUseGhost],
  );

  const handleMainViewSidebarVisibleChange = useCallback(
    (visible: boolean) => {
      const selected = selectedDetail;
      if (!selected?.hasMainView) return;
      const owner = currentMainViewVisibilityOwner();
      void writeMainViewSidebarVisible(owner, selected.id, visible)
        .then((persisted) => {
          if (!persisted) toast.error(t('settings.ghosts.errors.generic'));
        })
        .catch(() => {
          toast.error(t('settings.ghosts.errors.generic'));
        });
    },
    [selectedDetail, t],
  );

  const handleUse = useCallback(() => {
    if (!selectedGhost || !selectedDetail) return;
    if (selectedDetail.canUse) {
      void handleUseGhost(selectedDetail.id, selectedDetail.name);
      return;
    }
    if (selectedDetail.tabPanel) {
      handleTogglePanel(selectedDetail.id);
    }
  }, [handleTogglePanel, handleUseGhost, selectedDetail, selectedGhost]);

  const handleExport = useCallback(async () => {
    if (!selectedDetail) return;
    try {
      const result = await window.electronAPI.ghosts.export(selectedDetail.id);
      if (result.status === 'canceled') return;
      toast.success(t('settings.ghosts.toast.exported', { name: selectedDetail.name }));
    } catch {
      toast.error(t('settings.ghosts.toast.exportFailed', { name: selectedDetail.name }));
    }
  }, [selectedDetail, t]);

  const uninstallPlugin = useUninstallPlugin();
  const handleUninstall = () => {
    if (selectedGhost && selectedDetail) {
      return uninstallPlugin(selectedGhost, selectedDetail.name, selectedMarketInstall?.pluginId, refreshMarket);
    }
  };

  const marketCatalogEntry = query.trim() ? 'market_search' : 'market_list';
  const entryMarker = location.state?.pluginInstallEntry;
  const navigationEntry = entryMarker?.dataOwnerId === dataOwnerId &&
    entryMarker?.dataOwnerGeneration === dataOwnerGeneration &&
    isPluginMarketInstallEntry(entryMarker?.source) ? entryMarker : undefined;
  const navigationEntryFor = useCallback((item: PluginMarketItem): PluginMarketInstallEntry | undefined => {
    if (navigationEntry && (navigationEntry.pluginId === item.pluginId ||
        (!navigationEntry.pluginId && navigationEntry.ghostId === item.ghostId &&
          (navigationEntry.namespace === undefined || navigationEntry.namespace === (item.namespace ?? null)))))
      return navigationEntry.source;
  }, [navigationEntry]);
  const consumeNavigationEntry = useCallback((item: PluginMarketItem) => {
    if (!navigationEntryFor(item)) return;
    const state = { ...location.state };
    delete state.pluginInstallEntry;
    void navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, state });
  }, [location, navigate, navigationEntryFor]);
  const guidedEntry = useCallback((item: PluginMarketItem): PluginMarketInstallEntry | undefined => {
    const source = navigationEntryFor(item);
    if (source) return source;
    if (!recommendation || !pendingSuggestionIsForGhost(recommendation,
      pluginStoragePart({ ghostId: item.ghostId, namespace: item.namespace ?? null }))) return undefined;
    return recommendation.skillName ? 'composer_skill_setup' : 'composer_plugin_suggestion';
  }, [navigationEntryFor, recommendation]);
  const visibleMarketEntry = (pluginId: string): PluginMarketInstallEntry => {
    const entry = marketDetailEntry.current;
    return entry?.owner === catalogOwnerKey && entry.pluginId === pluginId ? entry.source : 'market_detail';
  };
  const handleSelectMarket = useCallback(
    async (
      item: PluginMarketItem | string, source: PluginMarketInstallEntry,
      preferInstalled = false, navigation: 'catalog' | 'detail' | 'back' = 'catalog',
    ) => {
      if (navigation !== 'back' && marketBusyLockRef.current) return;
      const pluginId = typeof item === 'string' ? item : item.pluginId;
      if (navigation === 'catalog') {
        relatedMarketTrail.current.items.length = 0;
        capturePluginCatalogScroll(pluginId);
        if (typeof item !== 'string') consumeNavigationEntry(item);
      }
      const requestId = ++marketDetailRequestRef.current;
      marketDetailEntry.current = { owner: catalogOwnerKey, pluginId, source };
      const owner = contributionOwnerRef.current;
      const current = () => contributionMounted.current && requestId === marketDetailRequestRef.current && contributionOwnerRef.current === owner && activeDetailCacheRef.current === detailCache;
      let cached = detailCache.peek(pluginId);
      const latest = catalogMemoryRef.current.snapshot?.items.find(entry => entry.pluginId === pluginId);
      const preview = typeof item === 'string' || latest?.releaseId === item.releaseId ? latest : item;
      if (cached && preview && (cached.releaseId !== preview.releaseId || cached.installState !== preview.installState ||
          cached.pendingUpdateVersion !== preview.pendingUpdateVersion || cached.updateScheduled !== preview.updateScheduled)) {
        detailCache.invalidate(pluginId);
        cached = undefined;
      }
      setMarketDetailError(null);
      setMarketDetailRefreshing(!detailCache.isFresh(pluginId));
      const summary = marketItemSummary((preview ?? {}) as Partial<PluginMarketDetail>);
      if (cached) setMarketDetail(cached);
      else if (preview) setMarketDetail(summary as PluginMarketItem);
      try {
        const fields = marketDetailFields(preview);
        const detail = await detailCache.load(pluginId,
          async () => retainMarketDetailIcon(await window.electronAPI.pluginMarket.detail(pluginId, fields), preview),
          'open', current, fields);
        if (current()) {
          const installed = preferInstalled && (detail.installState === 'installed' || detail.installState === 'update-available')
            ? ghosts.find(ghost => marketItemMatchesInstalledGhost(detail, ghost)) : undefined;
          if (installed) {
            setMarketDetail(null);
            setSelectedId(installedGhostStoragePart(installed));
          } else {
            if (detail !== cached) setMarketDetail(detail);
          }
        }
      } catch (error) {
        if (current()) {
          if (extractIpcError(error)?.code === 'NOT_FOUND') removeUnavailableRelatedPlugin(relatedCache, pluginId);
          if (cached && !marketDetailAccessRejected(error)) {
            setMarketDetailError(t(pluginMarketErrorKey(error)));
            return;
          }
          if (preview || cached) {
            const unavailable = marketItemSummary((cached ?? summary) as Partial<PluginMarketDetail>);
            setMarketDetail(unavailable as PluginMarketItem);
            setMarketDetailError(t(pluginMarketErrorKey(error)));
          } else toast.error(t(pluginMarketErrorKey(error)));
        }
      } finally {
        if (current()) setMarketDetailRefreshing(false);
      }
    },
    [capturePluginCatalogScroll, catalogOwnerKey, consumeNavigationEntry, detailCache, ghosts, relatedCache, t],
  );
  const handleMarketBack = useCallback(() => {
    const previous = relatedMarketTrail.current.items.pop();
    if (previous) {
      if ('installedId' in previous) {
        marketDetailRequestRef.current += 1;
        marketDetailEntry.current = undefined;
        setMarketDetail(null);
        setSelectedId(previous.installedId);
      } else {
        void handleSelectMarket(previous.item, previous.source, false, 'back');
      }
      return;
    }
    cancelPendingPluginSuggestion(recommendationNonce ?? undefined);
    requestPluginCatalogScrollRestore();
    marketDetailRequestRef.current += 1;
    marketDetailEntry.current = undefined;
    setMarketDetail(null);
  }, [handleSelectMarket, recommendationNonce, requestPluginCatalogScrollRestore]);
  const [questionReviewId, setQuestionReviewId] = useState<string | undefined>(() =>
    catalogMemory.question?.key === location.key ? catalogMemory.question.reviewId : undefined);
  useEffect(() => {
    const previous = catalogMemory.question;
    if (!previous || previous.key !== location.key || showMyPlugins) return;
    catalogMemory.question = null;
    setQuestionReviewId(previous.reviewId);
    if (previous.market) void handleSelectMarket(previous.market.pluginId, previous.market.source, false, 'back');
    else if (previous.installedId) setSelectedId(previous.installedId);
  }, [catalogMemory, handleSelectMarket, location.key, showMyPlugins]);

  const refreshVisibleMarketDetail = useCallback(async (pluginId: string, background = false) => {
    const requestId = marketDetailRequestRef.current;
    const owner = contributionOwnerRef.current;
    const current = () => contributionMounted.current && requestId === marketDetailRequestRef.current && contributionOwnerRef.current === owner && activeDetailCacheRef.current === detailCache;
    try {
      const cached = detailCache.peek(pluginId);
      const fields = marketDetailFields(cached);
      const detail = await detailCache.load(pluginId, () => window.electronAPI.pluginMarket.detail(pluginId, fields),
        background ? 'background' : 'refresh', current, fields);
      if (!current()) return;
      setMarketDetailError(null);
      setMarketDetail((current) => (current?.pluginId === pluginId ? detail : current));
    } catch (error) {
      if (current()) {
        if (extractIpcError(error)?.code === 'NOT_FOUND') removeUnavailableRelatedPlugin(relatedCache, pluginId);
        if (marketDetailAccessRejected(error)) {
          setMarketDetail(current => {
            if (!current || current.pluginId !== pluginId) return current;
            return marketItemSummary(current);
          });
          setMarketDetailError(t(pluginMarketErrorKey(error)));
        }
        throw error;
      }
    }
  }, [detailCache, relatedCache, t]);
  foregroundDetailRefresh.current = marketDetail?.pluginId
    ? () => refreshVisibleMarketDetail(marketDetail.pluginId, true) : null;
  useEffect(() => {
    const pluginId = searchParams.get('market');
    if (!pluginId || marketBusyId !== null) return;
    const next = new URLSearchParams(searchParams);
    next.delete('market');
    setSearchParams(next, { replace: true });
    const source = navigationEntry?.pluginId === pluginId ? navigationEntry.source : 'market_detail';
    void handleSelectMarket(pluginId, source, true);
  }, [handleSelectMarket, marketBusyId, navigationEntry, searchParams, setSearchParams]);
  usePluginMarketLocaleRefresh(
    marketLocale,
    async () => {
      const memory = catalogMemoryRef.current;
      if (memory.localeReady) return;
      await window.electronAPI.setApplicationMenuLocale(marketLocale);
      if (catalogMemoryRef.current !== memory) return;
      await memory.snapshotFlight?.catch(() => undefined);
      if (catalogMemoryRef.current !== memory) return;
      memory.snapshotAt = 0;
      memory.localeReady = true;
    },
    () => refreshMarket(true, true),
    marketDetail?.pluginId ? () => refreshVisibleMarketDetail(marketDetail.pluginId) : undefined,
  );
  const visibleTodayItems = useMemo(
    () => active && pluginCatalogVisible && !query.trim() && todayItems.length === 3 ? todayItems : [],
    [active, pluginCatalogVisible, query, todayItems],
  );
  const visibleMarketIcons = useMemo(
    () => [...marketItems.map((item) => item.icon), ...visibleTodayItems.map((item) => item.icon), marketDetail?.icon],
    [marketDetail?.icon, marketItems, visibleTodayItems],
  );
  const refreshVisibleMarketIcons = useCallback(async () => {
    const memory = catalogMemoryRef.current;
    const renewBefore = Date.now() + ICON_REFRESH_LEAD_MS;
    for (const [key, icon] of memory.marketIcons) {
      if (Date.parse(icon.expiresAt) <= renewBefore) memory.marketIcons.delete(key);
    }
    const refreshBrowser = memory.browser.current.refresh?.({ force: true, renewIcons: true }) ?? Promise.resolve();
    const refreshes = [refreshMarket(true, false, true), refreshBrowser];
    if (visibleTodayItems.some(item => item.icon)) {
      refreshes.push(refreshBrowser.catch(() => undefined).then(async () => {
        if (catalogMemoryRef.current !== memory) return;
        const items = await readPluginRecommendations(memory, visibleTodayItems);
        if (catalogMemoryRef.current === memory) setTodayPool(items);
      }));
    }
    if (marketDetail?.pluginId) {
      refreshes.push(refreshVisibleMarketDetail(marketDetail.pluginId));
    }
    const failed = (await Promise.allSettled(refreshes)).find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }, [marketDetail?.pluginId, refreshMarket, refreshVisibleMarketDetail, setTodayPool, visibleTodayItems]);
  const handleMarketIconLoadError = usePluginIconRefresh(
    visibleMarketIcons,
    refreshVisibleMarketIcons,
  );
  const handleCardIconLoadError = (item: PluginMarketItem) => {
    forgetFailedMarketIcon(catalogMemoryRef.current.marketIcons, item);
    handleMarketIconLoadError();
  };

  const runMarketInstallFlow = useCallback(
    async (marketDetailArg: PluginMarketDetail, installSource: PluginMarketInstallEntry) => {
      const pendingNonce = getPendingPluginSuggestion()?.nonce;
      const marketDetail = marketDetailArg;
      const marketBusyLease = acquireMarketBusy(marketDetail.pluginId);
      if (!marketBusyLease) return;
      const isUpdate =
        marketDetail.installState === 'update-available' ||
        marketDetail.installState === 'conflict';
      beginPluginInstallProgress(marketDetail.pluginId, isUpdate ? 'update' : 'install');
      try {
        let installedGhost =
          ghosts.find((ghost) => marketItemMatchesInstalledGhost(marketDetail, ghost)) ?? null;
        if (isUpdate && !installedGhost) {
          try {
            installedGhost =
              window.electronAPI.ghosts
                .listSync()
                .ghosts.find((ghost) => marketItemMatchesInstalledGhost(marketDetail, ghost)) ?? null;
          } catch {
          }
        }
        if (isUpdate && !installedGhost) {
          if (isMarketBusyLeaseActive(marketBusyLease)) {
            toast.error(t('settings.ghosts.market.errors.stateChanged'));
          }
          releaseMarketBusy(marketBusyLease);
          await refreshMarket();
          return;
        }
        if (!isMarketBusyLeaseActive(marketBusyLease)) return;
        const options: PluginMarketInstallOptions = {
          expectedReleaseId: marketDetail.releaseId,
          expectedManifest: marketDetail.manifest,
          ...(isUpdate && installedGhost
            ? { expectedInstalledApproval: ghostInstallApprovalToken(installedGhost.approval) }
            : {}),
          allowSourceReplacement: marketDetail.installState === 'conflict',
          installSource,
        };
        const installResult = await installMarketPackage({
          pluginId: marketDetail.pluginId,
          options,
          isStillActive: () => isMarketBusyLeaseActive(marketBusyLease),
        });
        if (!installResult || !isMarketBusyLeaseActive(marketBusyLease)) return;
        const { ghost, deferred } = installResult;
        succeedPluginInstallProgress(marketDetail.pluginId);
        if (deferred) {
          toast.success(
            t('settings.ghosts.toast.updateScheduled', {
              name: ghost.manifest.name,
            }),
          );
          await refreshMarket();
          return;
        }
        if (await continueRecommendation(pendingNonce, installedGhostStoragePart(ghost))) return;
        toast.success(
          isUpdate
            ? t('settings.ghosts.toast.updated', {
                name: ghost.manifest.name,
                version: ghost.manifest.version,
              })
            : t('settings.ghosts.toast.installed', {
                name: ghost.manifest.name,
              }),
        );
        if (shouldOpenInstalledDetailAfterMarketSuccess(isUpdate)) {
          const installedGhost = findInstalledGhostByInstanceId(readInstalledGhostsSnapshot(), installedGhostStoragePart(ghost)) ?? ghost;
          if (marketItemMatchesInstalledGhost(marketDetail, installedGhost) && marketDetail.version === installedGhost.manifest.version) {
            const summary = marketItemSummary(marketDetail);
            const installed: PluginMarketItem = { ...summary, installState: 'installed', enabled: ghost.enabled };
            setMarketSnapshot(current => ({ ...(current ?? { unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] }),
              items: [...(current?.items.filter(item => item.pluginId !== installed.pluginId) ?? []), installed] }));
          }
          setMarketDetail((current) =>
            current?.pluginId === marketDetail.pluginId ? null : current,
          );
          setSelectedId(installedGhostStoragePart(ghost));
        } else {
          await refreshVisibleMarketDetail(marketDetail.pluginId).catch(() => undefined);
        }
        await refreshMarket();
      } catch (error) {
        if (isMarketBusyLeaseActive(marketBusyLease)) {
          if (extractIpcError(error)?.code !== 'MUTATION_CANCELLED') {
            failPluginInstallProgress(marketDetail.pluginId, t(pluginMarketErrorKey(error)));
          }
          await showPluginMarketActionError(error);
        }
      } finally {
        endPluginInstallProgress(marketDetail.pluginId);
        releaseMarketBusy(marketBusyLease);
      }
    },
    [
      acquireMarketBusy,
      ghosts,
      isMarketBusyLeaseActive,
      installMarketPackage,
      continueRecommendation,
      refreshMarket,
      refreshVisibleMarketDetail,
      releaseMarketBusy,
      setMarketSnapshot,
      showPluginMarketActionError,
      t,
    ],
  );
  const handleInstallFromMarket = useCallback(async () => {
    if (!marketDetail || !('manifest' in marketDetail) || marketDetailError || marketDetailRefreshing) return;
    const entry = marketDetailEntry.current;
    const source = entry?.owner === catalogOwnerKey && entry.pluginId === marketDetail.pluginId
      ? entry.source : 'market_detail';
    const requestId = marketDetailRequestRef.current;
    const owner = contributionOwnerRef.current;
    const view = contributionView.current.token;
    const current = () => contributionMounted.current && contributionView.current.token === view && requestId === marketDetailRequestRef.current && contributionOwnerRef.current === owner && activeDetailCacheRef.current === detailCache;
    setMarketDetailRefreshing(true);
    try {
      const detail = await detailCache.load(marketDetail.pluginId, () => window.electronAPI.pluginMarket.detail(marketDetail.pluginId));
      if (!current()) return;
      setMarketDetail(detail);
      await runMarketInstallFlow(detail, source === 'market_detail' ? guidedEntry(detail) ?? source : source);
    } catch (error) {
      if (current()) {
        if (marketDetailAccessRejected(error)) {
          const summary = marketItemSummary(marketDetail);
          setMarketDetail(summary);
        }
        setMarketDetailError(t(pluginMarketErrorKey(error)));
      }
    } finally {
      if (current()) setMarketDetailRefreshing(false);
    }
  }, [catalogOwnerKey, detailCache, guidedEntry, marketDetail, marketDetailError, marketDetailRefreshing, runMarketInstallFlow, t]);
  const handleInstallMarketItem = useCallback(
    async (item: PluginMarketItem | string, installSource: PluginMarketInstallEntry) => {
      const pluginId = typeof item === 'string' ? item : item.pluginId;
      const marketBusyLease = acquireMarketBusy(pluginId);
      if (!marketBusyLease) return;
      if (typeof item !== 'string') consumeNavigationEntry(item);
      beginPluginInstallProgress(pluginId, 'install');
      let detail: PluginMarketDetail;
      try {
        detail = await window.electronAPI.pluginMarket.detail(pluginId);
      } catch (error) {
        if (isMarketBusyLeaseActive(marketBusyLease)) {
          const reason = t(pluginMarketErrorKey(error));
          failPluginInstallProgress(pluginId, reason);
          toast.error(reason);
        }
        endPluginInstallProgress(pluginId);
        releaseMarketBusy(marketBusyLease);
        return;
      }
      if (!isMarketBusyLeaseActive(marketBusyLease)) {
        endPluginInstallProgress(pluginId);
        return;
      }
      releaseMarketBusy(marketBusyLease);
      try {
        await runMarketInstallFlow(detail, installSource);
      } finally {
        endPluginInstallProgress(pluginId);
      }
    },
    [acquireMarketBusy, consumeNavigationEntry, isMarketBusyLeaseActive, releaseMarketBusy, runMarketInstallFlow, t],
  );

  useEffect(() => {
    const id = searchParams.get('retired');
    if (!id) return;
    if (ghosts.some((ghost) => ghost.manifest.id === id && ghost.retirement)) {
      marketDetailRequestRef.current += 1;
      setMarketDetail(null);
      setSelectedId(id);
    }
    const next = new URLSearchParams(searchParams);
    next.delete('retired');
    setSearchParams(next, { replace: true });
  }, [ghosts, searchParams, setSearchParams]);

  useEffect(() => {
    if (marketDetail || !selectedGhost?.retirement?.unread) return;
    void window.electronAPI.ghosts
      .acknowledgeRetirement(installedGhostStoragePart(selectedGhost))
      .catch(() => toast.error(t('settings.ghosts.retirement.saveFailed')));
  }, [marketDetail, selectedGhost?.manifest.id, selectedGhost?.retirement?.unread, t]);

  const handleReplaceRetiredFeature = async () => {
    const descriptor =
      selectedGhost?.retirement && featureRetirementById(selectedGhost.retirement.id);
    const target = descriptor?.replacement;
    if (!target || !selectedGhost?.retirement?.eligible) return;
    const replacement = findInstalledRetirementReplacement(
      window.electronAPI.ghosts.listSync().ghosts,
      marketItems,
      target,
    );
    if (replacement) {
      const replacementId = installedGhostStoragePart(replacement);
      if (replacement.enabled) {
        const nextViewKey = viewKeyFor(replacementId, marketDetail?.pluginId);
        if (contributionView.current.key !== nextViewKey)
          contributionView.current = { key: nextViewKey, token: {} };
        setSelectedId(replacementId);
        handlePrimaryAction(toGhostPluginListItem(replacement));
      } else {
        const lease = acquireMarketBusy(target.marketId);
        if (!lease) return;
        try {
          await window.electronAPI.ghosts.setEnabled(
            replacementId, true, ghostInstallApprovalToken(replacement.approval),
          );
          if (isMarketBusyLeaseActive(lease)) setSelectedId(replacementId);
        } catch (error) {
          if (isMarketBusyLeaseActive(lease)) await showPluginMarketActionError(error);
        } finally {
          releaseMarketBusy(lease);
        }
      }
      return;
    }
    await handleInstallMarketItem(target.marketId, 'retired_feature_replacement');
  };

  useEffect(() => {
    if (!searchParams.has('contributionChild') && !searchParams.has('contributionTransfer')) return;
    const next = new URLSearchParams(searchParams); next.delete('contributionChild'); next.delete('contributionTransfer');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);
  const contributionUnavailableKey = localPublishingUnavailableKey(selectedGhost, selectedMarketInstall);
  const showLocalPublishing = selectedGhost?.publishingSource?.kind === 'local' && !contributionUnavailableKey;
  useEffect(() => {
    if (!showMyPlugins) return;
    marketDetailRequestRef.current += 1;
    setMarketDetailRefreshing(false);
    setSelectedId(null);
    setMarketDetail(null);
  }, [showMyPlugins]);
  useEffect(() => { setPublicationDialog(null); }, [contributionOwner, selectedDetail?.id, showMyPlugins]);
  useEffect(() => { contributing.current = null; setContributionBusy(false); }, [contributionOwner]);

  const openMyPlugins = (pluginId?: string, fromPlugin = false) => {
    if (pluginCatalogVisible) capturePluginCatalogScroll();
    const next = new URLSearchParams(searchParams);
    next.set('myPlugins', '1'); next.delete('contributionChild'); next.delete('contributionTransfer');
    if (pluginId) next.set('contribution', pluginId); else next.delete('contribution');
    setSearchParams(next, fromPlugin ? { replace: true, state: { publicationLink: pluginId } } : undefined);
  };
  const preparePublication = (instanceId: string) => {
    const ghost = findInstalledGhostByInstanceId(ghosts, instanceId);
    if (!ghost || ghost.publishingSource?.kind !== 'local' ||
      localPublishingUnavailableKey(ghost, marketItemForInstalledGhost(marketItems, ghost)))
      throw new Error('Current local publishing source is unavailable');
    return window.electronAPI.pluginContributions.prepare(instanceId, {
      directory: ghost.dir, approvalToken: ghostInstallApprovalToken(ghost.approval),
    });
  };
  const contribute = async (instanceId: string, options?: PluginSubmitOptions): Promise<boolean> => {
    if (contributing.current) return false;
    if (!contributor) {
      const ghost = findInstalledGhostByInstanceId(ghosts, instanceId);
      if (!ghost || localPublishingUnavailableKey(ghost) || ghost.publishingSource?.kind !== 'local') return false;
      if (mode === 'local' && (await signInForContribution()) === 'cancelled') return false;
      const nonce = rememberContributionIntent(ghost);
      const next = new URLSearchParams(searchParams); next.set('myPlugins', '1'); next.set('contributionIntent', nonce);
      if (mode === 'local') {
        navigate('/login', { replace: true, state: { returnTo: `/plugins?${next}` } });
        return false;
      }
      setSearchParams(next);
      if (mode !== 'cloud') {
        await signInForContribution();
        navigate('/login', { replace: true, state: { returnTo: `/plugins?${next}` } });
      }
      return false;
    }
    const owner = contributionOwner;
    const submittedFrom = contributionView.current.token;
    const stillHere = () => contributionMounted.current && contributionOwnerRef.current === owner &&
      contributionView.current.token === submittedFrom && (options?.isCurrent?.() ?? true);
    contributing.current = owner;
    setContributionBusy(true);
    let preparedId: string | undefined;
    try {
      const clicked = findInstalledGhostByInstanceId(ghosts, instanceId);
      if (!clicked) throw new Error('Original installed plugin is unavailable');
      if (clicked.publishingSource?.kind !== 'local' || localPublishingUnavailableKey(clicked, marketItemForInstalledGhost(marketItems, clicked)))
        throw new Error('Current publishing source or permission is unavailable');
      const prepared = options?.prepared ?? await preparePublication(instanceId);
      if (prepared.instanceId !== instanceId) throw new Error('Original installed plugin changed');
      preparedId = prepared.preparedId;
      if (contributionOwnerRef.current !== owner) return false;
      let result = await window.electronAPI.pluginContributions.submit(prepared.preparedId);
      preparedId = undefined;
      while (result.stage !== 'complete') {
        if (!contributionMounted.current || contributionOwnerRef.current !== owner) return false;
        await new Promise(resolve => window.setTimeout(resolve, 1000));
        if (!contributionMounted.current || contributionOwnerRef.current !== owner) return false;
        result = await window.electronAPI.pluginContributions.status(result.localId);
      }
      if (!contributionMounted.current || contributionOwnerRef.current !== owner) return false;
      if (result.operation?.status !== 'succeeded' || !result.operation.receipt) {
        const errorKey = contributionSubmitErrorKey(result.operation?.failure?.code ?? result.errorCode);
        options?.onError?.(errorKey);
        toast.error(t(errorKey, {
          defaultValue: t('settings.ghosts.contribution.submitFailed'),
        }));
        return false;
      }
      contributionCache.current.page = null; contributionCache.current.detail = null;
      setSubmissionRevision(value => value + 1);
      if (stillHere() && (!showMyPlugins || searchParams.get('contribution') !== result.operation.receipt.pluginId))
        openMyPlugins(result.operation.receipt.pluginId);
      return true;
    } catch (error) {
      if (contributionOwnerRef.current === owner) {
        const errorKey = contributionErrorKey(error);
        options?.onError?.(errorKey);
        toast.error(t(errorKey, { defaultValue: t('settings.ghosts.contribution.loadFailed') }));
      }
      return false;
    } finally {
      if (preparedId && contributionOwnerRef.current === owner) void window.electronAPI.pluginContributions.discard(preparedId).catch(() => undefined);
      if (contributionOwnerRef.current === owner && contributing.current === owner) { contributing.current = null; setContributionBusy(false); }
    }
  };

  useEffect(() => {
    const nonce = searchParams.get('contributionIntent');
    if (!nonce || !contributor) return;
    const target = consumeContributionIntent(nonce);
    const next = new URLSearchParams(searchParams); next.delete('contributionIntent');
    setSearchParams(next, { replace: true });
    if (!target) return;
    const matches = ghosts.filter((ghost) => matchesContributionIntent(target, ghost));
    if (matches.length === 1) {
      next.delete('myPlugins'); next.delete('contribution'); next.delete('contributionChild');
      setSelectedId(installedGhostStoragePart(matches[0]));
      setMarketDetail(null);
      setSearchParams(next, { replace: true });
    }
    else toast.error(t('settings.ghosts.contribution.installForAccount'));
  }, [searchParams, contributor, contributionOwner, ghosts]);

  const handleSelectInstalledCard = useCallback(
    (id: string) => {
      capturePluginCatalogScroll(`installed:${id}`);
      setSelectedId(id);
    },
    [capturePluginCatalogScroll],
  );
  const handleReapproveInstalledCard = useCallback(
    (id: string) => {
      void handleRecoverInstall(id);
    },
    [handleRecoverInstall],
  );
  const handleMarketUpdateCard = useCallback(
    (id: string) => {
      void handleMarketUpdate(id);
    },
    [handleMarketUpdate],
  );
  const handleGithubUpdateCard = useCallback(
    (update: NonNullable<PresentedGhostPluginItem['githubUpdate']>) => {
      void handleGithubUpdate(update);
    },
    [handleGithubUpdate],
  );
  const publishingInstalledRevision = useMemo(() => ghosts.map(publishingInstallationKey).join('\n'), [ghosts]);
  const publicItem = marketDetail ?? selectedMarketInstall;
  const boundSource = selectedGhost?.publishingSource;
  const boundPublicId = isAuthenticated && !publicItem && boundSource?.kind === 'public-market' ? boundSource.pluginId : null;
  const publicId = publicItem?.sourceType === 'server' && publicItem.scope === 'public' ? publicItem.pluginId : boundPublicId;
  const publicGhostId = publicId ? publicItem?.ghostId ?? selectedGhost?.manifest.id : undefined;
  const authorData = contributionCache.current.ownerKey === contributionOwner ? contributionCache.current : null;
  const recent = authorData?.detail?.plugin;
  const recentLocal = selectedGhost && authorData?.installationRevision?.split('\n').includes(publishingInstallationKey(selectedGhost))
    ? recent?.localInstallation : null;
  const matchesLocal = selectedId && (recentLocal?.state === 'installed' ? recentLocal.instanceId === selectedId
    : recentLocal?.candidates?.some(item => item.instanceId === selectedId));
  const knownPublication = matchesLocal && (boundSource?.kind === 'local' ||
    (boundSource?.kind === 'public-market' && boundSource.pluginId === recent?.pluginId)) ? recent
    : publicId === recent?.pluginId ? recent : authorData?.page?.plugins.find(item => item.pluginId === publicId);
  const localCopy = isAuthenticated && showLocalPublishing && !publicItem ? selectedGhost : null;
  const localId = localCopy && installedGhostStoragePart(localCopy);
  const localVersion = localCopy?.manifest.version;
  const accessKey = JSON.stringify([contributionOwner, publicId, localCopy && publishingInstallationKey(localCopy)]);
  const [publicationAccess, setPublicationAccess] = useState<{ key: string; plugin?: MyPluginView }>();
  const checkPublication = active && contributor && !showMyPlugins && !knownPublication && Boolean(publicGhostId || localId);
  useEffect(() => {
    setPublicationAccess(undefined);
    if (!checkPublication) return;
    let current = true;
    const findPublication = async () => {
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await window.electronAPI.pluginContributions.list({ query: publicGhostId ?? '', filter: 'all', ...(cursor ? { cursor } : {}) });
        if (!current) return;
        const match = page.plugins.find(item => {
          if (publicId) return item.pluginId === publicId;
          const local = item.localInstallation;
          const copies = local?.state === 'installed' ? [local] : local?.candidates;
          return copies?.some(copy => copy.origin === 'local' && copy.instanceId === localId && copy.version === localVersion);
        });
        if (match) return match;
        cursor = page.nextCursor ?? undefined;
        if (cursor && cursors.has(cursor)) return;
        if (cursor) cursors.add(cursor);
      } while (cursor);
    };
    void findPublication().catch(() => undefined).then(plugin => {
      if (current) setPublicationAccess({ key: accessKey, plugin });
    });
    return () => { current = false; };
  }, [accessKey, checkPublication, localId, localVersion, publicGhostId, publicId]);
  const checked = publicationAccess?.key === accessKey ? publicationAccess : undefined;
  const checkingLocal = checkPublication && localId && !checked;
  const publication = contributor ? knownPublication ?? checked?.plugin : undefined;
  const publicationId = publication?.pluginId;
  const publicationNav = usePluginPublicationNavigation({
    owner: contributionOwner, publishingId, pluginId: publicationId, instanceId: selectedId,
    inCatalog: pluginCatalogVisible && !marketDetailRefreshing,
    showingReviews: Boolean(publicationId && location.state?.pluginReview?.pluginId === publicationId),
  });
  const onManagePublication = publicationId ? () => {
    publicationNav.leavePlugin(publicationId);
    openMyPlugins(publicationId, true);
  } : undefined;
  const publicationDialogView = publicationDialog && publicationDialog.owner === contributionOwner && publicationDialog.instanceId === selectedDetail?.id ? (
    <PluginPublishDialog
      key={publicationDialog.id}
      open={publicationDialog.open}
      ownerKey={contributionOwner}
      initialInstanceId={publicationDialog.instanceId}
      team={teamPublishing}
      initialTarget="team"
      teamPlugins={detailTeamPlugins.status === 'unsupported' ? null : detailTeamPlugins.plugins}
      reader={window.electronAPI.pluginContributions}
      localPlugins={publishableInstalledItems}
      installedPluginCount={allInstalledItems.length}
      onPrepare={preparePublication}
      onSubmitUpdate={contribute}
      submitBusy={contributionBusy}
      installedRevision={publishingInstalledRevision}
      submissionRevision={submissionRevision}
      onOpenChange={open => setPublicationDialog(current => current?.id === publicationDialog.id ? { ...current, open } : current)}
      onClosed={() => setPublicationDialog(current => current?.id === publicationDialog.id && !current.open ? null : current)}
    />
  ) : null;

  const panelAside = openPanelGhost ? (
    <GhostPagePanelHost
      key={`${panelOwnerKey}:${installedGhostStoragePart(openPanelGhost)}`}
      ghost={openPanelGhost}
      activation={panelActivation?.instanceId === openPanelId ? panelActivation : undefined}
      onClose={() => { setOpenPanelId(null); setPanelActivation(undefined); }}
    />
  ) : null;


  const relatedCatalog: PluginRelatedCatalog = {
    cache: relatedCache, ownerKey: catalogOwnerKey, catalogKey: marketLocale, local: true,
    loadPage: window.electronAPI.pluginMarket.query, liveItems: marketSnapshot?.items,
    installedGhosts: ghosts, iconCache: catalogMemory.marketIcons, online: catalogOnline,
  };
  const backFromInstalledDetail = () => {
    requestPluginCatalogScrollRestore();
    setSelectedId(null);
  };

  const backFromSelectedDetail = () => {
    if (relatedMarketTrail.current.items.length) {
      setSelectedId(null);
      handleMarketBack();
    } else {
      cancelPendingPluginSuggestion(recommendationNonce ?? undefined);
      backFromInstalledDetail();
    }
  };

  const viewPlugin = (pluginId: string, instanceId?: string, tab?: 'reviews' | 'back') => {
    const previous = publicationNav.leavePublishing(pluginId);
    const next = new URLSearchParams(searchParams);
    next.delete('myPlugins');
    next.delete('contribution');
    next.delete('contributionChild');
    next.delete('contributionTransfer');
    if (!previous) relatedMarketTrail.current.items.length = 0;
    if (instanceId && findInstalledGhostByInstanceId(ghosts, instanceId)) setSelectedId(instanceId);
    else void handleSelectMarket(pluginId, previous ? visibleMarketEntry(pluginId) : 'market_detail',
      tab !== 'back', previous ? 'back' : 'catalog');
    const reviews = tab === 'reviews' || previous?.showingReviews;
    setSearchParams(next, { replace: true, state: {
      publicationLink: pluginId, pluginReview: reviews ? { pluginId, direct: true } : undefined,
    } });
  };
  const backToPlugin = publishingId && publicationNav.backToPlugin
    ? () => viewPlugin(publishingId, publicationNav.backToPlugin?.instanceId, 'back') : undefined;
  const backToPublishing = publicationNav.backToPublishing ? onManagePublication : undefined;
  const backLabel = backToPublishing || relatedMarketTrail.current.items.length ? t('settings.back') : undefined;
  const clearQuestionReviewId = useCallback(() => { setQuestionReviewId(undefined); }, []);
  const question = {
    reviewId: questionReviewId,
    clearReviewId: clearQuestionReviewId,
    remember(reviewId?: string) {
      catalogMemory.question = {
        key: location.key, reviewId, installedId: selectedId,
        market: marketDetail ? { pluginId: marketDetail.pluginId, source: visibleMarketEntry(marketDetail.pluginId) } : undefined,
      };
    },
  };
  if (showMyPlugins) return <PluginQuestionContext value={question}>
    {backToPlugin && <PluginDetailHistoryBack active={active} onBack={backToPlugin} />}
    <MyPluginsPage
    key={contributionOwner}
    frameRef={publicationNav.frame}
    cache={contributionCache.current}
    reader={window.electronAPI.pluginContributions}
    localPlugins={publishableInstalledItems}
    teamPublishing={teamPublishing}
    installedPluginCount={allInstalledItems.length}
    onPrepare={preparePublication}
    installedRevision={publishingInstalledRevision}
    onReadPublished={window.electronAPI.pluginMarket.detail}
    onViewPlugin={viewPlugin}
    onBackToPlugin={backToPlugin}
    submitBusy={contributionBusy}
    submissionRevision={submissionRevision}
    onSubmitUpdate={contribute}
    onViewLocal={() => {
      const next = new URLSearchParams(searchParams); next.delete('myPlugins'); next.delete('contribution'); next.delete('contributionChild'); next.delete('contributionTransfer');
      requestPluginCatalogScrollRestore();
      setSelectedId(null); setMarketDetail(null); setSearchParams(next, { replace: true });
    }}
  /></PluginQuestionContext>;


  if (marketDetail) {
    const boundGhost = !marketDetailError && marketDetail.sourceType === 'server' && 'manifest' in marketDetail &&
      (marketDetail.installState === 'installed' || marketDetail.installState === 'update-available')
      ? ghosts.find(ghost => marketItemMatchesInstalledGhost(marketDetail, ghost)) : undefined;
    const boundDetail = boundGhost && !boundGhost.retirement ? toGhostPluginDetail(boundGhost,
      marketPresentationForInstalledGhost(boundGhost, marketDetail)) : undefined;
    const approved = boundGhost && boundDetail?.approvalState === 'approved';
    const enabled = approved ? effectiveEnabled(boundDetail.id, boundGhost.enabled) : false;
    const hasUseActions = Boolean(boundDetail && (boundDetail.canUse || boundDetail.tabPanel));
    const installedControls = approved ? {
      restartRequired: boundGhost.restartRequired,
      enable: <PluginDetailEnableControl name={boundDetail.name} enabled={enabled}
        disabled={boundGhost.restartRequired || (scopeDir !== null && !boundGhost.enabled)}
        onToggle={next => void handleToggle(boundDetail.id, next, boundDetail.name)} />,
      use: hasUseActions ? (
        <PluginDetailUseActions
          canUse={boundDetail.canUse}
          tabPanel={boundDetail.tabPanel}
          panelOpen={openPanelId === boundDetail.id}
          enabled={enabled}
          restartRequired={boundGhost.restartRequired === true}
          demotePrimary={marketDetail.installState === 'update-available' || boundDetail.oauthAuthorizationExpired || Boolean(boundGhost.oauthScopeStale)}
          onChat={() => void handleUseGhost(boundDetail.id, boundDetail.name)}
          onTogglePanel={() => handleTogglePanel(boundDetail.id)}
        />
      ) : undefined,
    } : undefined;
    return (
      <PluginQuestionContext value={question}>
      <PluginDetailHistoryBack active={active} onBack={backToPublishing ?? handleMarketBack} />
      <PluginCatalogView publication={publicationNav} aside={panelAside} notice={recommendationNotice} detail={{ market: {
        detail: marketDetail,
        onManagePublication,
        installedVersion: boundGhost?.manifest.version,
        installedControls,
        error: marketDetailError,
        refreshing: marketDetailRefreshing,
        onRetry: () => void handleSelectMarket(marketDetail, visibleMarketEntry(marketDetail.pluginId), false, 'detail'),
        onReviewChanged: () => void refreshMarket(true).catch(() => undefined),
        busy: marketBusyId === marketDetail.pluginId,
        showInstallProgress: true,
        onBack: backToPublishing ?? handleMarketBack,
        backLabel,
        relatedCatalog,
        onOpenRelated: item => {
          if (marketBusyLockRef.current) return;
          relatedMarketTrail.current.items.push({ item: marketItemSummary(marketDetail), source: visibleMarketEntry(marketDetail.pluginId) });
          void handleSelectMarket(item, 'market_detail_related', false, 'detail');
        },
        onInstall: canOfferMarketInstall(mode, marketDetail.ghostId) ? handleInstallFromMarket : undefined,
        onIconLoadError: handleMarketIconLoadError,
      } }} />
      </PluginQuestionContext>
    );
  }

  if (selectedGhost?.retirement) {
    const target = featureRetirementById(selectedGhost.retirement.id)?.replacement;
    return (
      <RetiredFeatureDetail
        ghost={selectedGhost}
        replacement={findInstalledRetirementReplacement(ghosts, marketItems, target)}
        busy={marketBusyId !== null}
        onBack={backFromInstalledDetail}
        onReplace={() => void handleReplaceRetiredFeature()}
        onDismiss={() => {
          void window.electronAPI.ghosts
            .acknowledgeRetirement(installedGhostStoragePart(selectedGhost))
            .then(backFromInstalledDetail)
            .catch(() => toast.error(t('settings.ghosts.retirement.saveFailed')));
        }}
        onUninstall={() => void handleUninstall()}
      />
    );
  }

  if (selectedDetail) return (
    <PluginQuestionContext value={question}>
    <PluginDetailHistoryBack active={active} onBack={backToPublishing ?? backFromSelectedDetail} />
    <PluginCatalogView publication={publicationNav} aside={panelAside} notice={recommendationNotice} overlay={publicationDialogView} detail={{ installed: {
      ghost: selectedGhost,
      onManagePublication,
      ...(active && settingsTarget !== null && settingsTarget === selectedId
        ? { onSettingsRevealed: () => setSettingsTarget(null) } : {}),
      sharePluginId: selectedMarketInstall?.sourceType === 'server' && selectedMarketInstall.scope === 'public' ? selectedMarketInstall.pluginId : undefined,
      authorReviewPluginId: !selectedMarketInstall && (matchesLocal || localId || boundPublicId) &&
        publication?.market.state === 'available' && publication.actions.viewMarket ? publication.pluginId : undefined,
      detail: selectedDetail,
      marketItem: selectedMarketInstall,
      onReviewChanged: () => void refreshMarket(true).catch(() => undefined),
      installationPending: selectedMarketInstall !== null && marketInstallBusyId === selectedMarketInstall.pluginId,
      panelStatus,
      enabledOverride: selectedGhost ? effectiveEnabled(installedGhostStoragePart(selectedGhost), selectedGhost.enabled) : undefined,
      backLabel,
      onBack: backToPublishing ?? backFromSelectedDetail,
      relatedCatalog,
      onOpenRelated: item => {
        if (marketBusyLockRef.current) return;
        relatedMarketTrail.current.items.push({ installedId: selectedDetail.id });
        setSelectedId(null);
        void handleSelectMarket(item, 'market_detail_related', false, 'detail');
      },
      onToggle: enabled => void handleToggle(selectedDetail.id, enabled, selectedDetail.name),
      onUse: handleUse,
      onTogglePanel: () => handleTogglePanel(selectedDetail.id),
      panelOpen: openPanelId === selectedDetail.id,
      mainViewSidebarVisible: selectedMainViewSidebarVisible,
      onMainViewSidebarVisibleChange: handleMainViewSidebarVisibleChange,
      onUpdate: () => void handleUpdate(),
      onUpdateFromFile: () => void handleUpdateFromFile(),
      onReapprove: () => void handleRecoverInstall(selectedDetail.id),
      updateVersion: selectedMarketUpdate?.version,
      updateNotes,
      releaseUpdates,
      updateBusy: (selectedMarketUpdate !== null && marketBusyId !== null) || batchRunning,
      onUninstall: () => void handleUninstall(),
      onExport: selectedGhost ? () => void handleExport() : undefined,
      onContribute: !showLocalPublishing || checkingLocal ? undefined : () => {
        if (!contributor) { void contribute(selectedDetail.id); return; }
        setPublicationDialog({
          id: ++publicationDialogSequence.current, owner: contributionOwner, open: true, instanceId: selectedDetail.id,
        });
      },
      contributionUnavailableReason: contributionUnavailableKey === 'officialGithubRequired' || (contributionUnavailableKey === 'reservedId' && selectedGhost?.publishingSource?.kind === 'public-market')
        ? t(`settings.ghosts.contribution.unavailable.${contributionUnavailableKey}`)
        : selectedGhost?.publishingSource?.kind === 'local' && contributionUnavailableKey
          ? t(`settings.ghosts.contribution.unavailable.${contributionUnavailableKey}`) : undefined,
      contributionBusy,
      toggleDisabled: scopeDir !== null && selectedGhost !== null && !selectedGhost.enabled,
      onIconLoadError: handleMarketIconLoadError,
    } }} />
    </PluginQuestionContext>
  );

  const hasFeedback = feedback.some(item => item.kind === 'review');
  const replies = new Set(feedback.filter(item => item.kind === 'reply').map(item => item.pluginId));
  const unreadReviewTone = reviewUnread.length === 0
    ? undefined
    : reviewUnread.some(item => item.status !== 'approved' && item.status !== 'enabled') ? 'error' : 'done';

  return (
    <PluginCatalogView
      aside={panelAside}
      overlay={<>
        {githubInstallOwner === contributionOwner && (
          <InstallGithubReleaseDialog
            key={contributionOwner}
            onClose={() => setGithubInstallOwner(null)}
            onInstalled={(id) => {
              if (contributionOwnerRef.current !== contributionOwner) return;
              setOpenPanelId(null);
              setSelectedId(id);
              setGithubInstallOwner(null);
            }}
          />
        )}
        <AddMarketplaceDialog
          open={addMarketplaceOpen}
          onOpenChange={setAddMarketplaceOpen}
          onSourcesChanged={() => { setCatalogRevision(value => value + 1); void refreshMarket(); }}
        />
        {updateRows ? (
          <UpdateAllDialog
            open={updateDialogOpen}
            rows={updateRows}
            iconByGhostId={new Map(ghosts.map((ghost) => [ghost.manifest.id, ghost.iconDataUrl]))}
            onClose={() => setUpdateDialogOpen(false)}
          />
        ) : null}
      </>}
      catalog={{
        embedded,
        onSelectCatalogTab,
        query,
        onQueryChange: setQuery,
        searchScope,
        onSearchScope: setSearchScope,
        scrollRef: pluginCatalogListRef,
        onScroll: onPluginCatalogScroll,
        tabsRef: secondaryTabs,
        tab: catalogTab,
        onSelectTab: setCatalogTab,
        target: {
          computer: deviceControl,
          projectLabel: scopeDir ? basename(scopeDir) : undefined,
          project: <PluginProjectMenu
            scopeDir={scopeDir}
            activeSessionWorkingDir={activeSessionWorkingDir ?? undefined}
            recentWorkdirs={recentWorkdirs}
            onPick={handlePickScope}
          />,
        },
        notice: recommendationNotice,
        publication: { onClick: () => openMyPlugins(), unreadTone: unreadReviewTone, hasFeedback },
        headerActions: <GhostPluginActions
          onInstall={() => void handleInstall()}
          onInstallGithubRelease={() => setGithubInstallOwner(contributionOwner)}
          onCreateWithCindy={handleCreateWithCindy}
          onAddMarketplace={() => setAddMarketplaceOpen(true)}
        />,
        recommendations: !todayLoaded || todayItems.length === 3 ? {
          loading: !todayLoaded,
          items: todayItems,
          order: catalogMemory.recommendationOrder,
          shuffle: {
            title: t('settings.ghosts.page.todayRecommendations'),
            label: t('newChat.homeSuggestions.shuffle'),
            candidates: todayCandidates,
            onChange: setRecommendationBatch,
          },
          active,
          busy: todayItems.some(item => item.pluginId === marketBusyId || item.pluginId === marketInstallBusyId),
          trackInstallProgress: true,
          renderItem: (item, featured, deck) => <MarketPluginCard compact featured={featured} item={item}
            recommendationDeck={deck} busy={marketBusyId !== null} pending={marketInstallBusyId === item.pluginId} showInstallProgress
            onSelect={() => void handleSelectMarket(item, guidedEntry(item) ?? 'market_home_recommendation')}
            onPrefetch={isCurrent => prefetchMarketDetail(item, isCurrent)}
            onInstall={canOfferMarketInstall(mode, item.ghostId) ? () => void handleInstallMarketItem(item, guidedEntry(item) ?? 'market_home_recommendation') : undefined}
            onIconLoadError={handleCardIconLoadError} />,
        } : undefined,
        scopeNotice: scopeDir ? (
          <CatalogManagementNotice
            title={t('settings.ghosts.projectBanner.title', { name: basename(scopeDir) })}
            action={
              <Button
                variant="secondary"
                tone="quiet"
                size="sm"
                compact
                onClick={() => handlePickScope(null)}
              >
                {t('settings.ghosts.projectBanner.backToGlobal')}
              </Button>
            }
          >
            {t('settings.ghosts.projectBanner.desc', {
              device: t('settings.ghosts.remote.thisComputer'),
            })}
          </CatalogManagementNotice>
        ) : undefined,
        installedTotal: installedItems.length,
        installedCount: searchedInstalledItems.length,
        installedNotice: <>
          {legacyRecoveryStatus ? (
            <LegacyGhostRecoveryNotice
              status={legacyRecoveryStatus}
              retrying={legacyRecoveryRetrying}
              onRetry={() => void handleRetryLegacyRecovery()}
            />
          ) : null}

          {bannerVisible && !query.trim() ? (
            <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl bg-[var(--surface-hover-soft)] px-4 py-2.5">
              <span className="plugin-update-icons flex shrink-0 gap-1.5" aria-hidden="true">
                {updatableInstalledItems.slice(0, 5).map(item => (
                  <span key={item.id} className="size-6">
                    <InstalledBannerPluginIcon item={item} />
                  </span>
                ))}
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-13 font-medium text-[var(--text-primary)]">
                  {t('settings.ghosts.page.updatesAvailable', {
                    count: updatableInstalledItems.length,
                  })}
                </p>
                <p className="sr-only">
                  {updatableInstalledItems
                    .map((item) => `${item.name} v${item.marketUpdate?.version ?? item.githubUpdate?.version ?? ''}`)
                    .join(' · ')}
                </p>
              </div>
                <Button
                  variant="secondary"
                  size="sm"
                  tone="quiet"
                  compact
                type="button"
                onClick={handleIgnoreRound}
                  className="shrink-0"
              >
                {t('settings.ghosts.page.ignoreRound')}
                </Button>
                <Button
                  variant="cta"
                  size="sm"
                  compact
                  loading={marketInstallBusyId !== null}
                type="button"
                onClick={handleUpdateAll}
                disabled={marketBusyId !== null}
                  className="shrink-0"
              >
                {t('settings.ghosts.page.updateAll')}
                </Button>
            </div>
          ) : null}
        </>,
        installedSentinel: primaryInstalledItems.length > 0 ? installedSentinel : undefined,
        installedGrid: primaryInstalledItems.length > 0 ? {
          count: primaryInstalledItems.length,
          cache: installedGridCache,
          renderItem: index => {
            const item = primaryInstalledItems[index]!;
            return (
              <InstalledGhostGridCard
                key={item.id}
                item={item}
                sourceLabel={item.origin ? t(`settings.ghosts.page.origin.${item.origin}`) : undefined}
                updateBusy={
                  ((item.marketUpdate !== null || item.githubUpdate !== null) && marketBusyId !== null) ||
                  batchRunning
                }
                updatePending={
                  item.githubUpdate
                    ? githubUpdateKey(item.githubUpdate.instanceId) === marketInstallBusyId
                    : item.marketUpdate?.pluginId === marketInstallBusyId
                }
                effectiveEnabled={effectiveEnabled(item.id, item.enabled)}
                unreadReply={!item.retirement && item.marketItem?.sourceType === 'server' &&
                  item.marketItem.scope === 'public' && replies.has(item.marketItem.pluginId)}
                onSelect={handleSelectInstalledCard}
                onPrimary={handlePrimaryAction}
                onMarketUpdate={handleMarketUpdateCard}
                onGithubUpdate={handleGithubUpdateCard}
                onReapprove={handleReapproveInstalledCard}
                onIconLoadError={handleMarketIconLoadError}
              />
            );
          },
        } : undefined,
        installedEmpty: primaryInstalledItems.length === 0 && !legacyRecoveryStatus && installedItems.length > 0 ? (
          <div className="rounded-xl border-[0.5px] border-[var(--border-default)] px-5 py-10 text-center">
            <p className="text-13 text-[var(--text-secondary)]">{t('settings.ghosts.page.emptyFiltered')}</p>
          </div>
        ) : undefined,
        market: {
          cacheRef: browserCache,
          ownerKey: catalogOwnerKey,
          iconCache: catalogMemory.marketIcons,
          prewarm: active && marketSnapshot !== null,
          catalogKey: marketLocale,
          revision: catalogDataRevision,
          installedItems: marketSnapshot?.items,
          installedGhosts: ghosts,
          scope: catalogTab === 'installed' && !query.trim() ? 'all' : effectiveOriginFilter,
          onScope: setOriginFilter,
          showOrganization: showEnterprise,
          visible: active && (!!query.trim() || catalogTab === 'market'),
          loadPage: window.electronAPI.pluginMarket.query,
          online: catalogOnline,
          renderRevision: JSON.stringify([marketBusyId, marketCatalogEntry, recommendation?.nonce, navigationEntry && location.key, ...replies]),
          onCounts: counts => { if (!query.trim()) setMarketTotal(counts?.all ?? null); },
          total: marketTotal,
          renderPublicPreview: showInstalledEmpty ? publicItems => {
            const icons = publicItems.filter(item => publicPublisherFilter(item) === 'official').slice(0, 3);
            return (
              <div className="plugin-installed-empty px-5 text-center">
                {icons.length > 0 ? (
                  <div className="mb-7 flex justify-center gap-3.5 [&>span]:size-14" aria-hidden="true">
                    {icons.map(item => (
                      <GhostPluginIcon key={item.pluginId} size="detail"
                        iconId={item.ghostId} iconName={item.name}
                        iconDataUrl={ghostPluginIconSource(item.icon?.url, item.icon?.sha256)}
                        iconAbsent={!ghostPluginIconSource(item.icon?.url, item.icon?.sha256)}
                        onIconLoadError={handleMarketIconLoadError} />
                    ))}
                  </div>
                ) : null}
                <h2 className="text-18 font-medium text-[var(--text-primary)]">{t('settings.ghosts.empty')}</h2>
                <p className="mt-2 text-14 text-[var(--text-secondary)]">{t('settings.ghosts.emptyHint')}</p>
                <Button className="mt-5" variant="cta" size="lg"
                  onClick={() => {
                    setQuery('');
                    setOriginFilter('all');
                    setCatalogTab('market');
                  }}>
                  {t('settings.ghosts.page.browseMarket')}
                </Button>
              </div>
            );
          } : undefined,
          renderItem: (item, metric) => <MarketPluginCard key={item.pluginId} item={item} metric={metric}
            unreadReply={item.sourceType === 'server' && item.scope === 'public' && replies.has(item.pluginId)}
            busy={marketBusyId !== null} pending={marketInstallBusyId === item.pluginId} showInstallProgress
            onSelect={() => void handleSelectMarket(item, guidedEntry(item) ?? marketCatalogEntry)}
            onPrefetch={isCurrent => prefetchMarketDetail(item, isCurrent)}
            onInstall={canOfferMarketInstall(mode, item.ghostId) && item.installState !== 'installed' && item.installState !== 'update-available'
              ? () => void handleInstallMarketItem(item, guidedEntry(item) ?? marketCatalogEntry) : undefined}
            onIconLoadError={handleCardIconLoadError} />,
        },
      }}
    />
  );
}

export function LegacyGhostRecoveryNotice({
  status,
  retrying,
  onRetry,
}: {
  status: LegacyGhostRecoveryStatus;
  retrying: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (status.state === 'none') return null;
  const messageKey =
    status.state === 'claimed-by-other-owner'
      ? 'settings.ghosts.legacyRecovery.claimedByOtherOwner'
      : status.state === 'partial' || status.canRetry
        ? status.canRetry
          ? 'settings.ghosts.legacyRecovery.partial'
          : 'settings.ghosts.legacyRecovery.partialBlocked'
        : 'settings.ghosts.legacyRecovery.deferred';
  return (
    <div className="rounded-xl border-[0.5px] border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 py-6 text-left">
      <p className="text-14 font-medium text-[var(--text-primary)]">
        {t('settings.ghosts.legacyRecovery.title')}
      </p>
      <p className="mt-2 text-13 leading-5 text-[var(--text-secondary)]">
        {t(messageKey, { count: status.legacyPluginCount })}
      </p>
      {status.canRetry ? (
        <Button
          variant="secondary"
          size="lg"
          loading={retrying}
          type="button"
          onClick={onRetry}
          disabled={retrying}
          className="mt-4"
        >
          {t('settings.ghosts.legacyRecovery.retry')}
        </Button>
      ) : null}
    </div>
  );
}

function InstalledBannerPluginIcon({ item }: { item: PresentedGhostPluginItem }) {
  const icon = useProjectedInstalledPluginIcon({
    iconDataUrl: item.iconDataUrl,
    localIconDataUrl: item.localIconDataUrl,
    marketItem: item.marketItem,
  });
  return (
    <GhostPluginIcon
      size="mini"
      iconId={item.id}
      iconName={item.name}
      iconDataUrl={icon.iconDataUrl}
      placeholderIconDataUrl={icon.placeholderIconDataUrl}
      iconAbsent={icon.iconAbsent}
      onIconLoad={icon.onIconLoad}
      onIconLoadError={icon.onIconLoadError ? () => icon.onIconLoadError?.() : undefined}
    />
  );
}

function MarketRecommendationFace({
  item, featured, layer, moving, metadataId, metadata, detailButton, actions, onIconLoadError,
}: {
  item: PluginMarketItem;
  featured: boolean;
  layer?: 'current' | 'outgoing';
  moving: boolean;
  metadataId: string;
  metadata: ReactNode;
  detailButton?: ReactNode;
  actions?: ReactNode;
  onIconLoadError: () => void;
}) {
  const { t } = useTranslation();
  const icon = usePluginMarketIcon(item, { deferUntilVisible: true });
  const origin = pluginPresentationOrigin(item);
  const publisherFilter = publicPublisherFilter(item);
  return <div className="plugin-recommendation-face" data-recommendation-layer={layer}
    hidden={!layer} inert={moving || undefined} aria-hidden={layer !== 'current' || undefined}>
    {detailButton}
    <div className="plugin-recommendation-head pointer-events-none flex min-w-0 items-center gap-3">
      <GhostPluginIcon size={featured ? 'detail' : 'sm'} iconContainerRef={icon.containerRef} iconDataUrl={icon.iconDataUrl}
        placeholderIconDataUrl={icon.placeholderIconDataUrl} iconAbsent={icon.iconAbsent}
        iconId={item.ghostId} iconName={item.name} officialCatalog={publisherFilter === 'official'} onIconLoad={icon.onIconLoad}
        onIconLoadError={() => icon.onIconLoadError(onIconLoadError)} />
      {layer ? <div className="plugin-recommendation-content min-w-0 flex-1">
        <div className="plugin-catalog-name-group flex min-w-0 items-center gap-2">
          <p className={cn('plugin-catalog-name font-medium text-[var(--text-primary)]', featured ? 'text-20' : 'text-15')} title={item.name}>{item.name}</p>
          <PluginPublisherBadge origin={origin} kind={item.publisherKind} organizationAdopted={isOrganizationAdoptedPlugin(item)}
            sourceLabel={origin === 'public' && publisherFilter === null ? t('mcpApps.source.market') : undefined} />
        </div>
        {layer === 'current' ? <div className="sr-only">{metadata}</div> : null}
      </div> : null}
    </div>
    {layer ? <p id={layer === 'current' ? metadataId : undefined}
      className={cn('plugin-recommendation-description pointer-events-none text-pretty text-[var(--text-secondary)]', featured ? 'line-clamp-3 text-16 leading-relaxed' : 'line-clamp-2 text-13 leading-[1.54]')}>{item.description || item.ghostId}</p> : null}
    {layer ? <div className="plugin-recommendation-actions flex min-w-0 items-center gap-3">{actions}</div> : null}
  </div>;
}

const loadedMarketRowIcons = new WeakMap<NonNullable<PluginMarketItem['icon']>, string>();

export function MarketPluginCard({
  item,
  unreadReply = false,
  compact = false,
  featured = false,
  recommendationDeck,
  metric,
  busy,
  pending = false,
  showInstallProgress = false,
  onSelect,
  onPrefetch,
  onInstall,
  onIconLoadError,
}: {
  item: PluginMarketItem;
  unreadReply?: boolean;
  compact?: boolean;
  featured?: boolean;
  recommendationDeck?: PluginRecommendationDeck;
  metric?: PluginMarketRowMetric | null;
  busy: boolean;
  pending?: boolean;
  showInstallProgress?: boolean;
  onSelect: () => void;
  onPrefetch?: (isCurrent: () => boolean) => void;
  onInstall?: () => void;
  onIconLoadError(item: PluginMarketItem): void;
}) {
  const { t, i18n } = useTranslation();
  const metadataId = useId();
  const sortMetric = !compact && metric && item.sourceType === 'server'
    ? formatPluginMarketMetric(metric, item.sortValue, i18n.language)
    : null;
  const MetricIcon = metric?.icon === 'download' ? ArrowDownToLine : Activity;
  const marketIcon = usePluginMarketIcon(item, { deferUntilVisible: true });
  const rowIcon = !compact && item.sourceType === 'server' ? item.icon : undefined;
  const loadedIconUrl = rowIcon && loadedMarketRowIcons.get(rowIcon);
  const rowIconUrl = loadedIconUrl ?? marketIcon.iconDataUrl;
  const origin = pluginPresentationOrigin(item);
  const author = pluginPresentationAuthor(item);
  const unavailable = busy;
  const installProgress = usePluginInstallProgress(showInstallProgress ? item.pluginId : null);
  const installFailed = installProgress?.download.phase === 'failed';
  const installed = item.installState === 'installed' || item.installState === 'update-available';
  const installOffered = Boolean(onInstall) && !installed;
  const installRing = (compact || !installed) && installProgress && (!installFailed || installOffered) ? installProgress : null;
  const installRingCovers = installRing !== null && !installFailed;
  const installLabel = t('settings.ghosts.page.installAria', { name: item.name });
  const replacementDescriptionId = useId();
  const replacementDescription =
    item.installState === 'conflict' ? t('settings.ghosts.market.replaceDescription') : undefined;
  const prefetchRef = useRef(onPrefetch);
  prefetchRef.current = onPrefetch;
  const prefetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prefetchGeneration = useRef(0);
  const cancelPrefetch = useCallback(() => {
    prefetchGeneration.current += 1;
    if (prefetchTimer.current !== null) clearTimeout(prefetchTimer.current);
    prefetchTimer.current = null;
  }, []);
  const schedulePrefetch = useCallback(() => {
    cancelPrefetch();
    const generation = prefetchGeneration.current;
    prefetchTimer.current = setTimeout(() => { prefetchRef.current?.(() => prefetchGeneration.current === generation); }, 250);
  }, [cancelPrefetch]);
  useEffect(() => cancelPrefetch, [cancelPrefetch]);
  const prefetchEvents = {
    onPointerEnter: schedulePrefetch,
    onPointerLeave: cancelPrefetch,
    onFocusCapture: schedulePrefetch,
    onBlurCapture: cancelPrefetch,
  };
  const publisherFilter = publicPublisherFilter(item);
  const showOrigin = publisherFilter === null;
  const sourceMark = <PluginPublisherBadge origin={origin} kind={item.publisherKind} organizationAdopted={isOrganizationAdoptedPlugin(item)}
    sourceLabel={origin === 'public' && showOrigin ? t('mcpApps.source.market') : undefined} />;
  const metadata = <>
    {showOrigin && origin !== 'public' ? <span className="shrink-0">{t(`settings.ghosts.page.origin.${origin}`)}</span> : null}
    {showOrigin && origin !== 'public' && author ? <span aria-hidden="true">·</span> : null}
    {author ? <span className="min-w-0 max-w-[120px] truncate">{author}</span> : null}
    {compact ? <PluginSharedUsage detail={item} variant="list" leadingSeparator={showOrigin || Boolean(author)}
      onClick={!unavailable ? onSelect : undefined} /> : null}
    {sortMetric ? <span>{' '}{sortMetric.label}</span> : null}
  </>;
  const faceControls = compact ? {
    pluginId: item.pluginId,
    detailButton: <button type="button" className="absolute inset-0 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
      disabled={unavailable} onClick={onSelect} aria-label={item.name} aria-describedby={metadataId} />,
    actions: onInstall || installRing ? (
      <span className={cn('pointer-events-auto relative z-[1] min-h-7 shrink-0 items-center justify-items-end gap-1.5', installFailed ? 'flex' : 'grid')}>
        {installRing ? (
          <PluginInstallRing label={installLabel} progress={installRing} className="col-start-1 row-start-1" />
        ) : null}
        {onInstall && installFailed ? (
          <CardRetryButton size="sm" label={installLabel} disabled={unavailable} onClick={onInstall} />
        ) : onInstall ? <Button className={cn('col-start-1 row-start-1 shrink-0', installRingCovers && 'invisible')} variant={featured ? "cta" : "primary"} size={featured ? "lg" : "sm"} compact
          loading={pending && !installRing} disabled={unavailable || installRingCovers} onClick={onInstall}
          aria-hidden={installRingCovers || undefined}
          aria-label={installLabel}>{t('settings.ghosts.market.install')}</Button> : null}
      </span>
    ) : null,
  } : undefined;
  const outgoingId = recommendationDeck?.outgoingId;
  const settledControls = useRef<typeof faceControls>(undefined);
  useLayoutEffect(() => {
    if (!outgoingId) settledControls.current = faceControls;
  }, [faceControls, outgoingId]);
  if (compact) return <article {...prefetchEvents} className="plugin-recommendation-card relative min-w-0 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]"
    data-featured={featured} data-recommendation-id={item.pluginId}>
    {(recommendationDeck?.items ?? [item]).map(candidate => {
      const layer = candidate.pluginId === item.pluginId ? 'current' : candidate.pluginId === outgoingId ? 'outgoing' : undefined;
      const controls = layer === 'current' ? faceControls
        : layer === 'outgoing' && settledControls.current?.pluginId === outgoingId ? settledControls.current : undefined;
      return <MarketRecommendationFace key={candidate.pluginId} item={candidate} featured={featured}
        layer={layer} moving={Boolean(outgoingId)} metadata={metadata} metadataId={metadataId}
        detailButton={controls?.detailButton} actions={controls?.actions}
        onIconLoadError={() => onIconLoadError(candidate)} />;
    })}
  </article>;
  const installedStatusId = `${metadataId}-installed`;
  return (
    <article
      {...prefetchEvents}
      className={cn(
        'plugin-catalog-row group flex w-full select-none items-center gap-4 rounded-xl px-3.5 py-3 text-left',
        'transition-colors hover:bg-[var(--surface-hover-soft)] focus-within:bg-[var(--surface-hover-soft)] motion-reduce:transition-none',
        installed && 'relative',
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        disabled={unavailable}
        aria-label={item.name}
        aria-describedby={cn(metadataId, replacementDescription && replacementDescriptionId, installed && installedStatusId)}
        className={cn(
          'flex min-w-0 flex-1 items-center gap-4 self-stretch text-left',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          installed && 'after:absolute after:inset-0',
          unavailable ? 'cursor-wait' : 'cursor-pointer',
        )}
      >
        <GhostPluginIcon
          iconContainerRef={marketIcon.containerRef}
          iconDataUrl={rowIconUrl}
          placeholderIconDataUrl={marketIcon.placeholderIconDataUrl}
          iconAbsent={marketIcon.iconAbsent}
          iconId={item.ghostId}
          iconName={item.name}
          officialCatalog={publisherFilter === 'official'}
          onIconLoad={() => {
            marketIcon.onIconLoad();
            if (rowIcon && rowIconUrl) loadedMarketRowIcons.set(rowIcon, rowIconUrl);
          }}
          onIconLoadError={() => {
            if (rowIcon) loadedMarketRowIcons.delete(rowIcon);
            if (loadedIconUrl && loadedIconUrl !== rowIcon?.thumbnailUrl) {
              onIconLoadError(item);
            } else {
              marketIcon.onIconLoadError(() => onIconLoadError(item));
            }
          }}
        />
        <span className="flex min-w-0 flex-1 flex-col self-stretch pt-0.5">
          <span className="plugin-catalog-name-group plugin-market-row-name-group flex min-w-0 items-center gap-2">
            <span className="flex min-w-0 max-w-full items-center gap-2">
              <span className="plugin-catalog-name truncate text-15 font-medium text-[var(--text-primary)]" title={item.name}>{item.name}</span>
              {unreadReply ? <AttentionDot tone="done" size={6} className="mt-px" /> : null}
            </span>
            <span className="plugin-market-row-facts contents">
              {sourceMark}
              {metric === undefined ? (
                <span className="shrink-0 text-12 text-[var(--text-tertiary)]">
                  <PluginSharedUsage detail={item} variant="list" leadingSeparator={false} />
                </span>
              ) : sortMetric ? (
                <Tip text={sortMetric.label}>
                  <span role="group" aria-label={sortMetric.label} className="inline-flex shrink-0 items-center gap-1 text-12 tabular-nums text-[var(--text-tertiary)]">
                    {metric?.kind === 'count' ? <MetricIcon size={12} className="shrink-0" aria-hidden="true" /> : null}
                    <span aria-hidden="true">{sortMetric.text}</span>
                  </span>
                </Tip>
              ) : null}
            </span>
          </span>
          <span id={metadataId} className="sr-only">{metadata}</span>
          <span
            id={replacementDescription ? replacementDescriptionId : undefined}
            className="mt-0.5 truncate text-13 leading-5 text-[var(--text-secondary)]"
            title={replacementDescription ?? (item.description || item.ghostId)}
          >
            {replacementDescription ?? (item.description || item.ghostId)}
          </span>
        </span>
        {installed ? (
          <span id={installedStatusId} className="shrink-0 whitespace-nowrap px-2 text-13 text-[var(--text-tertiary)]">
            {t('settings.ghosts.page.installedSection')}
          </span>
        ) : null}
      </button>
      {installed ? null : <div className="relative flex min-w-8 shrink-0 items-center justify-end">
        <button
          type="button"
          onClick={onSelect}
          disabled={unavailable}
          aria-label={t('settings.ghosts.market.detailsAria', { name: item.name })}
          aria-describedby={replacementDescription ? replacementDescriptionId : undefined}
          className={cn(
            'group/market-details flex items-center justify-end rounded-xl text-[var(--text-tertiary)]',
            (onInstall || installRing) && 'sr-only focus:not-sr-only focus:absolute focus:right-full',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-40',
          )}
        >
          <span
            className={cn(
              'grid size-8 shrink-0 place-items-center rounded-full',
              'transition-[background-color,color,transform] duration-150 group-hover/market-details:bg-[var(--surface-hover-soft)] group-hover/market-details:text-[var(--text-primary)] group-active/market-details:scale-[0.96]',
            )}
          >
            <ChevronRight size={16} aria-hidden="true" />
          </span>
        </button>
        <span className={cn('relative z-[1] min-h-8 items-center justify-items-end gap-1.5', installFailed ? 'flex' : 'grid')}>
          {installRing ? (
            <PluginInstallRing label={installLabel} progress={installRing} className="col-start-1 row-start-1" />
          ) : null}
          {onInstall && installFailed ? (
            <CardRetryButton
              size="md"
              label={item.installState === 'conflict' ? t('settings.ghosts.market.replaceAria', { name: item.name }) : installLabel}
              disabled={unavailable}
              onClick={(event) => {
                event.stopPropagation();
                onInstall();
              }}
            />
          ) : onInstall ? (
            <Button
              variant="primary"
              size="sm"
              compact
              loading={pending && !installRing}
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onInstall();
              }}
              disabled={unavailable || installRingCovers}
              aria-busy={pending || undefined}
              aria-hidden={installRingCovers || undefined}
              aria-label={
                item.installState === 'conflict'
                  ? t('settings.ghosts.market.replaceAria', { name: item.name })
                  : installLabel
              }
              aria-describedby={replacementDescription ? replacementDescriptionId : undefined}
              className={cn('col-start-1 row-start-1 shrink-0', installRingCovers && 'invisible')}
            >
              {t(
                item.installState === 'conflict'
                  ? 'settings.ghosts.market.replace'
                  : 'settings.ghosts.market.install',
              )}
            </Button>
          ) : null}
        </span>
      </div>}
    </article>
  );
}

const InstalledGhostGridCard = memo(function InstalledGhostGridCard({
  item,
  sourceLabel,
  updateBusy,
  updatePending,
  effectiveEnabled,
  unreadReply,
  onSelect,
  onPrimary,
  onMarketUpdate,
  onGithubUpdate,
  onReapprove,
  onIconLoadError,
}: {
  item: PresentedGhostPluginItem;
  sourceLabel?: string;
  updateBusy: boolean;
  updatePending: boolean;
  effectiveEnabled: boolean;
  unreadReply: boolean;
  onSelect: (id: string) => void;
  onPrimary: (item: GhostPluginListItem) => void;
  onMarketUpdate: (id: string) => void;
  onGithubUpdate: (update: NonNullable<PresentedGhostPluginItem['githubUpdate']>) => void;
  onReapprove: (id: string) => void;
  onIconLoadError: () => void;
}) {
  const handleUpdate = useMemo(
    () =>
      item.marketUpdate
        ? () => onMarketUpdate(item.id)
        : item.githubUpdate
          ? () => onGithubUpdate(item.githubUpdate!)
          : undefined,
    [item.id, item.marketUpdate, item.githubUpdate, onMarketUpdate, onGithubUpdate],
  );
  const handleReapprove = useCallback(() => onReapprove(item.id), [item.id, onReapprove]);
  const handlePrimary = useCallback(() => onPrimary(item), [item, onPrimary]);
  const handleManage = useCallback(() => onSelect(item.id), [item.id, onSelect]);
  return (
    <GhostPluginCard
      item={item}
      sourceLabel={sourceLabel}
      marketItem={item.marketItem}
      author={item.author}
      updateVersion={item.marketUpdate?.version ?? item.githubUpdate?.version}
      updateBusy={updateBusy}
      updatePending={updatePending}
      updateProgressKey={
        item.githubUpdate ? githubUpdateKey(item.githubUpdate.instanceId) : undefined
      }
      onUpdate={handleUpdate}
      onReapprove={handleReapprove}
      effectiveEnabled={effectiveEnabled}
      onPrimary={handlePrimary}
      onManage={handleManage}
      unreadReply={unreadReply}
      onIconLoadError={onIconLoadError}
    />
  );
});

export const GhostPluginCard = memo(function GhostPluginCard({
  item,
  readOnly = false,
  sourceLabel,
  accountNotice,
  showLocalUnread = true,
  marketItem,
  author,
  updateVersion,
  updateBusy = false,
  updatePending = false,
  updateProgressKey,
  onUpdate: onPluginUpdate,
  onReapprove,
  effectiveEnabled,
  onPrimary,
  onManage,
  unreadReply = false,
  onIconLoadError,
}: {
  item: Pick<GhostPluginListItem, 'id' | 'name' | 'description'> &
    Partial<GhostPluginListItem> & { localIconDataUrl?: string };
  readOnly?: boolean;
  sourceLabel?: string;
  accountNotice?: string;
  showLocalUnread?: boolean;
  marketItem?: PluginMarketItem | null;
  author?: string | null;
  updateVersion?: string;
  updateBusy?: boolean;
  updatePending?: boolean;
  updateProgressKey?: string;
  onUpdate?: () => void;
  onReapprove?: () => void;
  effectiveEnabled?: boolean;
  onPrimary: () => void;
  onManage: () => void;
  unreadReply?: boolean;
  onIconLoadError?: () => void;
}) {
  const { t } = useTranslation();
  const metadataId = useId();
  const cardIcon = useProjectedInstalledPluginIcon({
    iconDataUrl: item.iconDataUrl,
    localIconDataUrl: item.localIconDataUrl,
    marketItem,
  });
  const origin = marketItem ? pluginPresentationOrigin(marketItem) : item.origin;
  const publisherKind = item.publisherKind ?? (marketItem?.sourceType === 'server' && marketItem.scope === 'public'
    ? marketItem.publisherKind : undefined);
  const hasPublicBadge = origin === 'public' && (publisherKind === 'official' || publisherKind === 'personal');
  let installationLabel = sourceLabel;
  if (origin === 'public') {
    installationLabel = hasPublicBadge ? undefined : t('mcpApps.source.market');
  } else if (item.installationLabelKey) {
    installationLabel = t(`settings.ghosts.detail.${item.installationLabelKey}`, { name: item.installationNamespace });
  } else if (!origin && !installationLabel) {
    const source = item.installationSource;
    installationLabel = t(`mcpApps.source.${source?.kind ?? 'unknown'}`, { namespace: source?.namespace });
  }
  if (item.byokManagedBy) installationLabel = undefined;
  const visibleAuthor = origin === 'public' && publisherKind !== 'official' ? null : author;
  const sourceMarkLabel = !origin || (origin === 'public' && !hasPublicBadge) ? installationLabel : undefined;
  const installationMetadata = sourceMarkLabel ? undefined : installationLabel;
  const enabled = effectiveEnabled ?? item.enabled;
  const needsReapproval = onReapprove !== undefined &&
    item.approvalState !== undefined && item.approvalState !== 'approved';
  const showDisabledStatus = !readOnly && !item.restartRequired && enabled === false && !item.retirement && !needsReapproval;
  const muted = enabled === false && !item.retirement && !needsReapproval;
  const warnings = [
    item.restartRequired ? t('settings.ghosts.errors.restartRequired') : null,
    needsReapproval ? t('settings.ghosts.reapproval.badge') : null,
    item.oauthAuthorizationExpired ? t('settings.ghosts.page.oauthAuthorizationExpired') : null,
    item.oauthReauthorizationSuggested && enabled !== false && !needsReapproval
      ? oauthReconnectSuggestionText(t, item.oauthReauthorizationSuggested) : null,
    accountNotice && !needsReapproval ? accountNotice : null,
  ].filter(text => text !== null);
  const compact = !readOnly && !item.retirement && warnings.length === 0;
  const localUnread = useGhostUnread(item.id);
  const localUnreadSummary = useGhostUnreadSummary(item.id);
  const unread = showLocalUnread && localUnread;
  const unreadSummary = showLocalUnread ? localUnreadSummary : undefined;
  const description = item.retirement
    ? t('settings.ghosts.retirement.cardNotice')
    : unreadSummary || item.description || item.id;
  const updateProgress = usePluginInstallProgress(
    readOnly || needsReapproval || item.restartRequired ? null : updateProgressKey ?? marketItem?.pluginId,
  );
  const onUpdate = needsReapproval || item.restartRequired ? undefined : onPluginUpdate;
  const updateFailed = updateProgress?.download.phase === 'failed';
  const updateOffered = Boolean(updateVersion && onUpdate);
  const updateRing = updateProgress && (!updateFailed || updateOffered) ? updateProgress : null;
  const showUpdate = updateOffered || updateRing !== null;
  const updateLabel = t('settings.ghosts.page.updateAria', {
    name: item.name,
    version: updateVersion ?? item.version ?? '',
  });
  const primary = ghostPrimaryAction({
    canUse: item.canUse ?? false,
    tabPanel: item.tabPanel ?? false,
  });
  const handleCardKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    onManage();
  };
  let primaryControl: ReactNode;
  let conversationControl: ReactNode;
  if (readOnly) {
    primaryControl = (
      <CardPillButton onClick={onManage} label={t('settings.ghosts.market.details')} />
    );
  } else if (item.retirement) {
    primaryControl = (
      <CardPillButton onClick={onManage} label={t('settings.ghosts.retirement.view')} />
    );
  } else if (needsReapproval) {
    if (!item.builtin) {
      primaryControl = (
        <CardPillButton
          onClick={onReapprove}
          label={t('settings.ghosts.reapproval.action')}
          ariaLabel={t('settings.ghosts.reapproval.actionAria', { name: item.name })}
          disabled={updateBusy}
        />
      );
    }
  } else if (item.oauthAuthorizationExpired) {
    primaryControl = (
      <CardPillButton onClick={onManage} label={t('newChat.pluginSetup.account.reconnect')} />
    );
  } else if (enabled && !item.restartRequired && primary === 'panel') {
    primaryControl = (
      <CardPillButton
        onClick={onPrimary}
        label={t('settings.ghosts.page.usePanelAction')}
        ariaLabel={t('settings.ghosts.page.useAria', { name: item.name })}
      />
    );
  } else if (enabled && !item.restartRequired && primary === 'command') {
    conversationControl = (
      <CardPillButton
        onClick={onPrimary}
        icon={<MessageCircle size={13} aria-hidden="true" />}
        label={t('settings.ghosts.page.chatAction')}
        ariaLabel={t('settings.ghosts.page.chatAria', { name: item.name })}
      />
    );
  }
  return (
    <article
      role="button"
      tabIndex={0}
      data-plugin-id={`installed:${item.id}`}
      data-fixed-actions={!readOnly && (showUpdate || Boolean(primaryControl) || showDisabledStatus)}
      onClick={onManage}
      onKeyDown={handleCardKeyDown}
      aria-label={item.name}
      aria-describedby={showDisabledStatus ? `${metadataId} ${metadataId}-disabled` : metadataId}
      className={cn(
        'plugin-catalog-row plugin-installed-row group grid w-full cursor-pointer select-none gap-x-4 rounded-xl px-3.5 py-3 text-left',
        compact && 'plugin-installed-row-compact',
        'transition-colors hover:bg-[var(--surface-hover-soft)] focus-within:bg-[var(--surface-hover-soft)] motion-reduce:transition-none',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
      )}
    >
      <GhostPluginIcon
        iconDataUrl={cardIcon.iconDataUrl}
        placeholderIconDataUrl={cardIcon.placeholderIconDataUrl}
        iconAbsent={cardIcon.iconAbsent}
        iconId={item.id}
        iconName={item.name}
        onIconLoad={cardIcon.onIconLoad}
        onIconLoadError={
          cardIcon.onIconLoadError
            ? () => cardIcon.onIconLoadError?.(onIconLoadError)
            : onIconLoadError
        }
      />
      <span className="plugin-installed-row-identity flex min-w-0 flex-col pt-0.5">
        <span className="plugin-installed-name-group flex min-w-0 items-center gap-x-2">
          <span className="flex min-w-0 max-w-full items-center gap-2">
            <span
              className={cn('plugin-installed-name truncate text-15 font-medium', muted ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]')}
              title={item.name}
            >
              {item.name}
            </span>
            {item.retirement?.unread ? (
              <AttentionDot tone="awaiting" size={6} className="mt-px" />
            ) : unreadReply ? (
              <AttentionDot tone="done" size={6} className="mt-px" />
            ) : unread ? (
              <AttentionDot size={6} className="mt-px" />
            ) : null}
          </span>
          <span className="plugin-installed-row-badges flex shrink-0 items-center gap-x-1.5 empty:hidden">
            <PluginPublisherBadge origin={origin} kind={publisherKind} sourceLabel={sourceMarkLabel} byokManaged={Boolean(item.byokManagedBy)}
              organizationAdopted={marketItem ? isOrganizationAdoptedPlugin(marketItem) : item.organizationAdopted === true} />
            {marketItem && !compact ? (
              <span className="plugin-installed-narrow-metrics hidden text-12 text-[var(--text-tertiary)]">
                <PluginSharedUsage detail={marketItem} variant="list" leadingSeparator={false} />
              </span>
            ) : null}
          </span>
        </span>
        <span
          id={metadataId}
          className={cn(
            'flex min-w-0 flex-wrap items-center gap-x-1.5 text-12 text-[var(--text-tertiary)]',
            compact && 'sr-only',
          )}
        >
          {installationMetadata ? <span className="min-w-0 break-words">{installationMetadata}</span> : null}
          {visibleAuthor ? (
            <>
              {installationMetadata ? <span aria-hidden="true">·</span> : null}
              <span className="min-w-0 max-w-[120px] truncate" title={visibleAuthor}>{visibleAuthor}</span>
            </>
          ) : null}
          {marketItem ? (
            <span className="plugin-installed-wide-metrics contents">
              <PluginSharedUsage detail={marketItem} variant="list" leadingSeparator={Boolean(installationMetadata || visibleAuthor)} />
            </span>
          ) : null}
          {readOnly && item.version ? <span>v{item.version}</span> : null}
          {readOnly && enabled !== undefined ? (
            <span>
              {t(
                enabled
                  ? 'settings.ghosts.detail.enabledLabel'
                  : 'settings.ghosts.detail.disabledLabel',
              )}
            </span>
          ) : null}
          {item.retirement ? (
            <span> · {t('settings.ghosts.retirement.status')}</span>
          ) : warnings.map((text, index) => (
            <span key={text} className="inline-flex min-w-0 items-center gap-1 text-[var(--warning-fg)]">
              {' · '}
              {index === 0 ? <AlertTriangle size={11} className="shrink-0" aria-hidden="true" /> : null}
              <span>{text}</span>
            </span>
          ))}
        </span>
      </span>
      <span
        title={description}
        className={cn(
          'plugin-installed-row-description mt-0.5 truncate text-13 leading-5',
          unreadSummary && !muted ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]',
        )}
      >
        {description}
      </span>
      {!readOnly ? (
        <span className="plugin-installed-row-hover-actions plugin-installed-row-actions flex items-center justify-end gap-1">
          <Tip text={t('settings.ghosts.page.manageAction')}>
            <Button
              type="button"
              variant="secondary"
              tone="quiet"
              size="sm"
              className="w-7 px-0"
              onClick={stopAnd(onManage)}
              aria-label={t('settings.ghosts.page.manageAria', { name: item.name })}
            >
              <SlidersHorizontal size={14} aria-hidden="true" />
            </Button>
          </Tip>
          {conversationControl}
        </span>
      ) : null}
      {showUpdate || primaryControl || showDisabledStatus ? (
        <span className="plugin-installed-row-fixed-actions plugin-installed-row-actions flex items-center justify-end gap-1">
          {showUpdate ? <span className={cn('min-h-7 items-center justify-items-end gap-1.5', updateFailed ? 'flex' : 'grid')}>
            {updateRing ? (
              <PluginInstallRing
                label={updateLabel}
                progress={updateRing}
                size={16}
                className={cn('col-start-1 row-start-1 gap-1', updateOffered && !updateFailed && 'w-full [contain:inline-size]')}
              />
            ) : null}
            {updateVersion && onUpdate && updateFailed ? (
              <CardRetryButton size="sm" label={updateLabel} disabled={updateBusy} onClick={stopAnd(onUpdate)} />
            ) : updateVersion && onUpdate ? (
              <Button
                variant="secondary"
                size="sm"
                compact
                loading={updatePending && !updateRing}
                type="button"
                onClick={stopAnd(onUpdate)}
                disabled={updateBusy || updateRing !== null}
                aria-busy={updatePending || undefined}
                aria-hidden={updateRing ? true : undefined}
                aria-label={updateLabel}
                title={updateLabel}
                className={cn('col-start-1 row-start-1 min-w-20', updateRing && 'invisible')}
              >
                {t('settings.ghosts.installConsent.confirmUpdate')}
              </Button>
            ) : null}
          </span> : null}
          {primaryControl}
          {showDisabledStatus ? (
            <span id={`${metadataId}-disabled`} className="whitespace-nowrap text-12 text-[var(--text-tertiary)]">
              {t('settings.ghosts.disabledTag')}
            </span>
          ) : null}
        </span>
      ) : null}
    </article>
  );
});

function CardRetryButton({
  size,
  label,
  disabled,
  onClick,
}: {
  size: 'sm' | 'md';
  label: string;
  disabled?: boolean;
  onClick: (event: { stopPropagation: () => void }) => void;
}) {
  const { t } = useTranslation();
  return (
    <Tip text={t('commonUi.retry')}>
      <Button
        variant="secondary"
        size={size}
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={label}
        className={cn('shrink-0 px-0', size === 'sm' ? 'w-7' : 'w-8')}
      >
        <RotateCcw size={size === 'sm' ? 13 : 14} aria-hidden="true" />
      </Button>
    </Tip>
  );
}

function stopAnd(handler: () => void) {
  return (event: { stopPropagation: () => void }) => {
    event.stopPropagation();
    handler();
  };
}

function CardPillButton({
  onClick,
  label,
  icon,
  ariaLabel,
  disabled,
}: {
  onClick: () => void;
  label: string;
  icon?: ReactNode;
  ariaLabel?: string;
  disabled?: boolean;
}) {
  return (
    <Button
      variant="primary"
      size="md"
      compact
      type="button"
      onClick={stopAnd(onClick)}
      aria-label={ariaLabel ?? label}
      disabled={disabled}
    >
      {icon}
      {label}
    </Button>
  );
}
