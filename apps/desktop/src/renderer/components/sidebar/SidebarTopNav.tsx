import { PluginNavIcon } from '@/cindy-brain/PluginNavIcon';
import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  CirclePlus,
  Ellipsis,
  SlidersHorizontal,
  type LucideIcon,
} from 'lucide-react';
import { matchPath, useLocation, useNavigate, useMatch, useNavigation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { themeDecorRowProps } from '@/themes/decorationHooks';
import { subscribeDesktopShortcutCommand } from '@/lib/desktopShortcutCommands';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { CountBadge } from '@/components/ui/badge';
import { useAuth } from '@/contexts/AuthContext';
import { usePluginReviewUpdates } from '@/contexts/PluginReviewUpdatesContext';
import { AttentionDot, type DotTone } from '@/components/sidebar/AttentionDot';
import { useAnyGhostUnread, useGhostUnread } from '@/cindy-brain/ghostUnreadStore';
import { useGhostMainViews, type GhostMainViewItem } from '@/cindy-brain/ghostMainViews';
import { pluginViewNavigationState } from '@/cindy-brain/pluginViewUsage';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { readPluginUiEntries, PluginUiSlotControls } from '@/cindy-brain/PluginUiContributions';
import { useActiveMainView } from '@/hooks/useActiveMainView';
import { preloadPluginPage } from '@/features/plugin/GhostPluginRoute';
import { usePluginUpdateAttention } from '@/features/plugin/lib/pluginUpdateAttentionStore';
import { SidebarInlineSearch } from '@/features/cc-agent/sidebar/SidebarInlineSearch';
import { SidebarIconButton, SIDEBAR_RAIL_ICON_BUTTON_CLASS } from './SidebarIconButton';
import { Tip } from '@/components/ui/tooltip';
import { useConversationSearchContext } from '@/features/cc-agent/sidebar/conversationSearchContext';
import { GhostMainViewNavEntry, MAIN_VIEW_ICONS } from './GhostMainViewNavEntries';
import { makeGenericNewMakerRouteState } from '@/features/cc-agent/lib/genericNewMakerRouteState';
import {
  isNewWindowClickModifier,
  openNewTaskInNewWindow,
} from '@/features/cc-agent/lib/newTaskSecondaryWindow';
import { toast } from '@/lib/toast';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { NewTag } from './NewTag';
import { SidebarNavigationCustomize } from './SidebarNavigationCustomize';
import { useHoverOpenMenu } from './useHoverOpenMenu';
import { useNewTaskWindowContextMenu } from './useNewTaskWindowContextMenu';
import {
  SIDEBAR_NAVIGATION_ITEM_ICONS,
  appEntryId,
  clearTopLevelSidebarAppUnseen,
  ghostIdOfEntry,
  isBuiltInEntry,
  markSidebarAppArrivalsSeen,
  reconcileSidebarAppArrivals,
  resolveSidebarNavigationOrder,
  useSidebarNavigationPrefs,
  useSidebarUnseenApps,
  type SidebarNavigationAppEntryId,
  type SidebarNavigationEntryId,
  type SidebarNavigationItemId,
} from './sidebarNavigationPrefs';
import { useSidebarIconMotion } from './sidebarIconMotion';

const ROW_CLASS =
  'relative flex h-8 w-full items-center gap-2.5 rounded-full px-3 text-sm font-normal text-[var(--sidebar-nav-text)] transition-colors hover:bg-sidebar-item-hover';
const ROW_ACTIVE_CLASS =
  'bg-sidebar-item-active font-medium text-sidebar-item-active-foreground shadow-[inset_0_0_0_1px_var(--sidebar-item-active-border)] hover:bg-sidebar-item-active';

const NAV_MENU_COLLISION_PADDING = { top: 58, right: 8, bottom: 8, left: 8 };
const NAV_MENU_CLASS =
  'min-w-[172px] max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto';

export type SidebarTopNavSection = 'all' | 'pinned' | 'scrollable' | 'rail';

export interface SidebarNavigationAction {
  label: string;
  tooltip?: string;
  icon: LucideIcon;
  onSelect: () => void;
  onIntent?: () => void;
  active: boolean;
  showDot: boolean;
  dotTone?: DotTone;
  count?: { value: number; label: string };
}

function EntryCountBadge({ count, className }: { count?: SidebarNavigationAction['count']; className?: string }) {
  return count ? <CountBadge count={count.value} label={count.label} className={className} /> : null;
}

function useSidebarNavigationActions(
  openSearch: () => void,
  subscribeUpdateAttention = true,
): Record<SidebarNavigationItemId, SidebarNavigationAction> {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { activeKey, navigateToView } = useActiveMainView();
  const onScheduleMatch = useMatch('/cc-agent/scheduled');
  const pendingLocation = useNavigation().location;
  const pendingPlugins = Boolean(pendingLocation && matchPath('/plugins', pendingLocation.pathname));
  const hasRetirementUnread = useInstalledGhosts().some((ghost) => ghost.retirement?.unread);
  const hasGhostUnread = useAnyGhostUnread() || hasRetirementUnread;
  const reviewUnread = usePluginReviewUpdates().updates.filter(item => item.unread);
  const hasReviewError = reviewUnread.some(item => item.status !== 'approved' && item.status !== 'enabled');
  const hasUpdateAttention = usePluginUpdateAttention(subscribeUpdateAttention);
  return {
    automations: {
      label: t('ccAgent.layout.automations'),
      icon: SIDEBAR_NAVIGATION_ITEM_ICONS.automations,
      onSelect: () => navigate('/cc-agent/scheduled'),
      active: Boolean(onScheduleMatch),
      showDot: false,
    },
    plugins: {
      label: t('sidebar.tabs.plugins'),
      tooltip: hasUpdateAttention ? t('settings.ghosts.page.updateAttention') : undefined,
      icon: SIDEBAR_NAVIGATION_ITEM_ICONS.plugins,
      onSelect: () => navigateToView('plugins'),
      onIntent: preloadPluginPage,
      active: activeKey === 'plugins' || pendingPlugins,
      showDot: hasGhostUnread || reviewUnread.length > 0 || hasUpdateAttention,
      dotTone: hasReviewError ? 'error' : (hasRetirementUnread || hasUpdateAttention) ? 'awaiting' : 'done',
    },
    search: {
      label: t('sidebar.navigation.items.search'),
      icon: SIDEBAR_NAVIGATION_ITEM_ICONS.search,
      onSelect: openSearch,
      active: false,
      showDot: false,
    },
  };
}

function useSidebarNavigationEntries(): {
  order: SidebarNavigationEntryId[];
  hidden: SidebarNavigationEntryId[];
  isVisible: (id: SidebarNavigationEntryId) => boolean;
  appFor: (id: SidebarNavigationEntryId) => GhostMainViewItem | undefined;
  unseen: ReadonlySet<SidebarNavigationEntryId>;
  markSeen: () => void;
} {
  const { dataOwnerId } = useAuth();
  const { sidebarVisible } = useGhostMainViews();
  const defaultTopAppIds = sidebarVisible.filter(item => item.defaultAtTop).map(item => appEntryId(item.instanceId));
  const defaultTopAppIdsRef = useRef(defaultTopAppIds);
  defaultTopAppIdsRef.current = defaultTopAppIds;
  const prefs = useSidebarNavigationPrefs(dataOwnerId, defaultTopAppIds);
  const appsAtTopKey = prefs.appsAtTop.join('\n');
  const rosterReady = useInstalledGhosts().length > 0;
  const sidebarGhostIds = sidebarVisible.map((item) => item.instanceId).join('\n');
  useEffect(() => {
    if (dataOwnerId) {
      reconcileSidebarAppArrivals(
        dataOwnerId,
        sidebarGhostIds ? sidebarGhostIds.split('\n') : [],
        rosterReady,
        defaultTopAppIdsRef.current,
      );
    }
  }, [dataOwnerId, sidebarGhostIds, rosterReady]);
  useEffect(() => {
    if (dataOwnerId) {
      clearTopLevelSidebarAppUnseen(
        dataOwnerId,
        appsAtTopKey ? (appsAtTopKey.split('\n') as SidebarNavigationAppEntryId[]) : [],
      );
    }
  }, [dataOwnerId, appsAtTopKey]);
  const unseenGhostIds = useSidebarUnseenApps(dataOwnerId);
  const apps = new Map(sidebarVisible.map((item) => [item.instanceId, item]));
  const order = resolveSidebarNavigationOrder(prefs.order, sidebarVisible.map((item) => item.instanceId));
  const isVisible = (id: SidebarNavigationEntryId) => ghostIdOfEntry(id) === null
    ? prefs.visible.includes(id as SidebarNavigationItemId)
    : prefs.appsAtTop.includes(id as SidebarNavigationAppEntryId);
  const appFor = (id: SidebarNavigationEntryId) => {
    const ghostId = ghostIdOfEntry(id);
    return ghostId === null ? undefined : apps.get(ghostId);
  };
  const hidden = order.filter((id) => !isVisible(id));
  const unseen = new Set(hidden.filter((id) => {
    const ghostId = ghostIdOfEntry(id);
    return ghostId !== null && unseenGhostIds.includes(ghostId);
  }));
  const markSeen = () => {
    if (dataOwnerId) markSidebarAppArrivalsSeen(dataOwnerId);
  };
  return { order, hidden, isVisible, appFor, unseen, markSeen };
}

function SidebarNavigationMoreAppItem({ app, unseen }: { app: GhostMainViewItem; unseen: boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const openDetailsRef = useRef(false);
  const unread = useGhostUnread(app.instanceId);
  const AppIcon = MAIN_VIEW_ICONS[app.icon];
  const manageLabel = t('settings.ghosts.page.manageAria', { name: app.manifest.name });
  const ghostId = encodeURIComponent(app.instanceId);
  return (
    <DropdownMenuItem
      onSelect={() => {
        const openDetails = openDetailsRef.current;
        openDetailsRef.current = false;
        if (openDetails) navigate(`/settings?tab=ghosts&ghost=${ghostId}`);
        else navigate(`/apps/${ghostId}`, { state: pluginViewNavigationState(app.instanceId, 'main-view') });
      }}
      aria-description={unread ? t('bots.avatarStatus.unread') : undefined}
      className="group/more-app gap-2.5"
    >
      <PluginNavIcon
        fallback={AppIcon}
        src={app.navIconDataUrl}
        staticSrc={app.navIconStaticDataUrl}
        playbackDurationMs={app.navIconPlaybackDurationMs}
        size={16}
        strokeWidth={1.8}
      />
      <span className="min-w-0 flex-1 truncate">{app.title}</span>
      {unread && <AttentionDot size={6} />}
      {unseen && <NewTag />}
      <Tip text={manageLabel} side="right">
        <button
          type="button"
          tabIndex={-1}
          aria-label={manageLabel}
          onClick={() => {
            openDetailsRef.current = true;
          }}
          className="-mr-1 grid size-6 shrink-0 place-items-center rounded-full text-[var(--text-secondary)] opacity-0 transition-[background-color,color,opacity] duration-150 hover:bg-[var(--surface-hover-soft)] hover:text-[var(--text-primary)] group-data-[highlighted]/more-app:opacity-100"
        >
          <SlidersHorizontal size={14} aria-hidden="true" />
        </button>
      </Tip>
    </DropdownMenuItem>
  );
}

function SidebarNavigationMoreMenu({
  trigger,
  hiddenIds,
  actions,
  appFor,
  unseen,
  onSeen,
  onCustomize,
  onCloseAutoFocus,
}: {
  trigger: (open: boolean) => React.ReactNode;
  hiddenIds: readonly SidebarNavigationEntryId[];
  actions: Record<SidebarNavigationItemId, SidebarNavigationAction>;
  appFor: (id: SidebarNavigationEntryId) => GhostMainViewItem | undefined;
  unseen: ReadonlySet<SidebarNavigationEntryId>;
  onSeen: () => void;
  onCustomize?: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useTranslation();
  const menu = useHoverOpenMenu({
    onOpenChange: (open) => { if (!open && unseen.size > 0) onSeen(); },
    onCloseAutoFocus,
  });
  if (hiddenIds.length === 0 && !onCustomize) return null;
  return (
    <DropdownMenu open={menu.open} onOpenChange={menu.onOpenChange} modal={false}>
      <DropdownMenuTrigger asChild {...menu.triggerProps}>{trigger(menu.open)}</DropdownMenuTrigger>
      <DropdownMenuContent
        side="right"
        align="start"
        sideOffset={8}
        collisionPadding={NAV_MENU_COLLISION_PADDING}
        className={NAV_MENU_CLASS}
        data-sidebar-icon-motion=""
        {...menu.contentProps}
      >
        {hiddenIds.map((id) => {
          const app = appFor(id);
          if (app) {
            return <SidebarNavigationMoreAppItem key={id} app={app} unseen={unseen.has(id)} />;
          }
          const action = isBuiltInEntry(id) ? actions[id] : null;
          if (!action) return null;
          const Icon = action.icon;
          return (
            <DropdownMenuItem key={id} onSelect={action.onSelect} onMouseEnter={action.onIntent} onFocus={action.onIntent} className="gap-2.5">
              <Icon size={16} strokeWidth={1.8} />
              {action.label}
              {action.showDot && <AttentionDot size={6} tone={action.dotTone} className="ml-auto" />}
              <EntryCountBadge count={action.count} className="ml-auto" />
            </DropdownMenuItem>
          );
        })}
        {onCustomize && (
          <>
            {hiddenIds.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem onSelect={onCustomize} className="gap-2.5">
              <SlidersHorizontal size={16} strokeWidth={1.8} />
              {t('sidebar.navigation.customize.title')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface SidebarRailSearchOptions {
  defaultOpen: boolean;
  onOpenChange: (open: boolean) => void;
}

export function SidebarRailNavigation({
  renderSearch,
  forceSearch = false,
}: {
  renderSearch: (options: SidebarRailSearchOptions) => React.ReactNode;
  forceSearch?: boolean;
}): React.ReactElement {
  const { t } = useTranslation();
  const entries = useSidebarNavigationEntries();
  const [searchOpen, setSearchOpen] = useState(false);
  const [openSearchOnMount, setOpenSearchOnMount] = useState(false);
  const pendingSearchRef = useRef(false);
  const actions = useSidebarNavigationActions(() => {
    pendingSearchRef.current = true;
  });
  const handleMoreCloseAutoFocus = (event: Event) => {
    if (!pendingSearchRef.current) return;
    pendingSearchRef.current = false;
    event.preventDefault();
    setOpenSearchOnMount(true);
    setSearchOpen(true);
  };
  const handleSearchOpenChange = (open: boolean) => {
    setSearchOpen(open);
    if (!open) setOpenSearchOnMount(false);
  };
  const showSearch = entries.isVisible('search') || forceSearch || searchOpen;
  const tiles = entries.order.filter((id) => entries.isVisible(id) || (id === 'search' && showSearch));
  const pluginNavigation = readPluginUiEntries('sidebar.navigation');
  const updateAttentionTooltip = entries.hidden.includes('plugins') && entries.unseen.size === 0
    ? actions.plugins.tooltip
    : undefined;
  const bubblePluginUpdateAttention = Boolean(updateAttentionTooltip);

  return (
    <>
      {tiles.map((id) => {
        const app = entries.appFor(id);
        if (app) return <GhostMainViewNavEntry key={id} item={app} variant="rail" />;
        if (id === 'search') {
          return (
            <Fragment key={id}>
              {renderSearch({ defaultOpen: openSearchOnMount, onOpenChange: handleSearchOpenChange })}
            </Fragment>
          );
        }
        if (!isBuiltInEntry(id)) return null;
        const action = actions[id];
        return (
          <SidebarIconButton
            key={id}
            icon={action.icon}
            label={action.label}
            title={action.tooltip}
            active={action.active}
            aria-current={action.active ? 'page' : undefined}
            aria-description={action.count?.value ? action.count.label : undefined}
            showDot={action.showDot}
            dotTone={action.dotTone}
            badge={<EntryCountBadge count={action.count} />}
            onClick={action.onSelect}
            onMouseEnter={action.onIntent}
            onFocus={action.onIntent}
          />
        );
      })}
      {pluginNavigation.length > 0 && <PluginUiSlotControls entries={pluginNavigation} appearance="rail" />}
      <SidebarNavigationMoreMenu
        hiddenIds={entries.hidden}
        actions={actions}
        appFor={entries.appFor}
        unseen={entries.unseen}
        onSeen={entries.markSeen}
        onCloseAutoFocus={handleMoreCloseAutoFocus}
        trigger={(open) => (
          <Tip
            text={updateAttentionTooltip ?? t('sidebar.navigation.more')}
            side="right"
            controlledOpen={open ? false : undefined}
          >
            <button
              type="button"
              className={cn(SIDEBAR_RAIL_ICON_BUTTON_CLASS, 'relative')}
              aria-label={entries.unseen.size > 0
                ? `${t('sidebar.navigation.more')} · ${t('sidebar.navigation.new')}`
                : t('sidebar.navigation.more')}
            >
              <Ellipsis size={18} />
              {entries.unseen.size > 0 ? (
                <AttentionDot size={6} className="absolute right-1.5 top-1.5" />
              ) : bubblePluginUpdateAttention ? (
                <AttentionDot size={6} tone="awaiting" className="absolute right-1.5 top-1.5" />
              ) : null}
            </button>
          </Tip>
        )}
      />
    </>
  );
}

function observeStickySearchRow(row: HTMLDivElement | null) {
  const scroller = row?.parentElement;
  if (!row || !scroller) return;

  const originalScrollPadding = scroller.style.scrollPaddingTop;
  const originalClips = new Map<HTMLElement, string>();
  const appliedClips = new Map<HTMLElement, string>();
  let appliedScrollPadding = originalScrollPadding;
  let appliedFadeStart: string | null = null;
  const restoreClips = () => {
    for (const [element, clip] of originalClips) element.style.clipPath = clip;
    originalClips.clear();
    appliedClips.clear();
  };
  const updateClip = () => {
    const rowRect = row.getBoundingClientRect();
    const scrollTopEdge = scroller.getBoundingClientRect().top;
    const nextScrollPadding = `${rowRect.height}px`;
    const fadeStart = rowRect.top < scrollTopEdge + 24 ? rowRect.bottom - scrollTopEdge : 0;
    const nextFadeStart = `${fadeStart}px`;
    const nextClips: Array<[HTMLElement, string]> = [];
    for (const [sibling, clip] of originalClips) {
      const overlap = Math.max(0, rowRect.bottom - sibling.getBoundingClientRect().top);
      nextClips.push([sibling, overlap > 0 ? `inset(${overlap}px 0 0)` : clip]);
    }
    if (appliedScrollPadding !== nextScrollPadding) {
      scroller.style.scrollPaddingTop = nextScrollPadding;
      appliedScrollPadding = nextScrollPadding;
    }
    for (const [sibling, nextClip] of nextClips) {
      if (appliedClips.get(sibling) !== nextClip) {
        sibling.style.clipPath = nextClip;
        appliedClips.set(sibling, nextClip);
      }
    }
    if (appliedFadeStart !== nextFadeStart) {
      scroller.style.setProperty('--sidebar-scroll-fade-start', nextFadeStart);
      appliedFadeStart = nextFadeStart;
    }
  };
  const resizeObserver = new ResizeObserver(updateClip);
  const observeRows = () => {
    resizeObserver.disconnect();
    restoreClips();
    resizeObserver.observe(scroller);
    for (const sibling of scroller.children) {
      resizeObserver.observe(sibling);
      if (sibling instanceof HTMLElement && (row.compareDocumentPosition(sibling) & Node.DOCUMENT_POSITION_FOLLOWING)) {
        originalClips.set(sibling, sibling.style.clipPath);
        appliedClips.set(sibling, sibling.style.clipPath);
      }
    }
    updateClip();
  };
  observeRows();
  scroller.addEventListener('scroll', updateClip, { passive: true });
  const mutationObserver = new MutationObserver(observeRows);
  mutationObserver.observe(scroller, { childList: true });
  return () => {
    scroller.removeEventListener('scroll', updateClip);
    resizeObserver.disconnect();
    mutationObserver.disconnect();
    scroller.style.scrollPaddingTop = originalScrollPadding;
    scroller.style.removeProperty('--sidebar-scroll-fade-start');
    restoreClips();
  };
}

export function SidebarTopNav({
  section = 'all',
}: {
  section?: SidebarTopNavSection;
} = {}): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { navigateToView } = useActiveMainView();
  const { search, allKnownProjects, openSignal } = useConversationSearchContext();
  const { dataOwnerId } = useAuth();
  const entries = useSidebarNavigationEntries();
  useSidebarIconMotion();
  const [customizing, setCustomizing] = useState(false);
  const [showHiddenSearch, setShowHiddenSearch] = useState(false);
  const [searchOpenSignal, setSearchOpenSignal] = useState(0);
  const showPinned = section !== 'scrollable' && section !== 'rail';
  const showScrollable = section !== 'pinned' && section !== 'rail';
  const actions = useSidebarNavigationActions(() => {
    setShowHiddenSearch(true);
    setSearchOpenSignal((signal) => signal + 1);
  }, showScrollable);

  const handleOpenNewInNewWindow = useCallback(() => {
    void openNewTaskInNewWindow(location.pathname, () => {
      toast.error(t('ccAgent.common.openFailed'));
    });
  }, [location.pathname, t]);

  const newTaskMenu = useNewTaskWindowContextMenu(handleOpenNewInNewWindow);

  const handleNew = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (isNewWindowClickModifier(event)) {
      event.preventDefault();
      handleOpenNewInNewWindow();
      return;
    }
    navigate('/cc-agent/new', { state: makeGenericNewMakerRouteState(location.pathname) });
  };

  const onBotsRoute = location.pathname === '/bots' || location.pathname.startsWith('/bots/');
  const ensureConversationView = useCallback(() => {
    if (!onBotsRoute) navigateToView('cc-agent');
  }, [navigateToView, onBotsRoute]);

  const newTaskShortcut = useAppShortcutDisplay('new-maker');
  const newTaskHint = t('ccAgent.layout.newHint');

  useEffect(() => {
    if (!showScrollable) return;
    return subscribeDesktopShortcutCommand((command) => {
      if (command.type !== 'search-tasks') return false;
      setShowHiddenSearch(true);
      setSearchOpenSignal((signal) => signal + 1);
      return true;
    });
  }, [showScrollable]);
  if (section === 'rail') return <></>;
  const renderActionRow = (id: Exclude<SidebarNavigationItemId, 'search'>) => {
    const action = actions[id];
    const Icon = action.icon;
    const button = (
      <button
        onClick={action.onSelect}
        onMouseEnter={action.onIntent}
        onFocus={action.onIntent}
        className={cn(ROW_CLASS, action.active && ROW_ACTIVE_CLASS)}
        {...themeDecorRowProps(action.active)}
        aria-label={action.label}
        aria-current={action.active ? 'page' : undefined}
        aria-description={action.count?.value ? action.count.label : undefined}
      >
        <Icon
          size={15}
          strokeWidth={1.8}
          className={cn(
            'shrink-0',
            action.active
              ? 'text-sidebar-item-active-foreground'
              : 'text-[var(--sidebar-nav-text)]',
          )}
        />
        <span className="leading-none">{action.label}</span>
        {action.showDot && <AttentionDot size={6} tone={action.dotTone} className="ml-auto mr-px" />}
        <EntryCountBadge count={action.count} className="ml-auto" />
      </button>
    );
    return action.tooltip ? <Tip text={action.tooltip} side="right">{button}</Tip> : button;
  };
  const searchRow = showScrollable ? (
    <SidebarInlineSearch
      search={search}
      allKnownProjects={allKnownProjects}
      openSignal={openSignal + searchOpenSignal}
      onSearchActive={ensureConversationView}
      onFocusLeave={() => setShowHiddenSearch(false)}
    />
  ) : null;
  const rowFor = (id: SidebarNavigationEntryId): React.ReactNode => {
    if (!showScrollable) return null;
    const app = entries.appFor(id);
    if (app) return <GhostMainViewNavEntry item={app} variant="row" />;
    if (id === 'search') return searchRow;
    return isBuiltInEntry(id) ? renderActionRow(id) : null;
  };
  const showSearch = entries.isVisible('search') || showHiddenSearch ||
    search.query.length > 0 || Boolean(search.lockedProjectKey);
  const orderedIds = entries.order.filter((id) =>
    entries.isVisible(id) || (id === 'search' && showSearch),
  );
  const renderRows = (ids: readonly SidebarNavigationEntryId[]) => ids
    .map((id) => <Fragment key={id}>{rowFor(id)}</Fragment>);
  const orderedNavigationRows = renderRows(orderedIds);
  const pluginNavigation = readPluginUiEntries('sidebar.navigation');
  const pluginRows = pluginNavigation.length ? <PluginUiSlotControls entries={pluginNavigation} sessionId={null} appearance="navigation" /> : null;
  const updateAttentionTooltip = entries.hidden.includes('plugins') && entries.unseen.size === 0
    ? actions.plugins.tooltip
    : undefined;
  const bubblePluginUpdateAttention = Boolean(updateAttentionTooltip);
  const customizeRow = showScrollable ? (
    <SidebarNavigationMoreMenu
      hiddenIds={entries.hidden}
      actions={actions}
      appFor={entries.appFor}
      unseen={entries.unseen}
      onSeen={entries.markSeen}
      onCustomize={() => setCustomizing(true)}
      trigger={(open) => (
        <Tip
          text={updateAttentionTooltip}
          side="right"
          controlledOpen={open ? false : undefined}
        >
          <button
            type="button"
            className={cn(ROW_CLASS, 'data-[state=open]:bg-sidebar-item-hover')}
            {...themeDecorRowProps(false)}
            aria-label={entries.unseen.size > 0
              ? `${t('sidebar.navigation.more')} · ${t('sidebar.navigation.new')}`
              : t('sidebar.navigation.more')}
          >
            <Ellipsis
              size={15}
              strokeWidth={1.8}
              className="shrink-0 text-[var(--sidebar-nav-text)]"
            />
            <span className="leading-none">{t('sidebar.navigation.more')}</span>
            {entries.unseen.size > 0 ? (
              <NewTag className="ml-auto" />
            ) : bubblePluginUpdateAttention ? (
              <AttentionDot size={6} tone="awaiting" className="ml-auto mr-px" />
            ) : null}
          </button>
        </Tip>
      )}
    />
  ) : null;

  if (section === 'scrollable') {
    const searchIndex = orderedIds.indexOf('search');
    const rowsBeforeSearch = renderRows(orderedIds.slice(0, searchIndex));
    const rowsAfterSearch = renderRows(orderedIds.slice(searchIndex + 1));
    return (
      <>
        {customizing ? (
          <SidebarNavigationCustomize
            key={dataOwnerId ?? ''}
            onDone={() => setCustomizing(false)}
          />
        ) : !showSearch ? (
          <div data-sidebar-icon-motion="" className="flex flex-col gap-0.5 pr-0 pl-3">
            {orderedNavigationRows}
            {pluginRows}
            {customizeRow}
          </div>
        ) : (
          <>
            {searchIndex > 0 && (
              <div data-sidebar-icon-motion="" className="flex flex-col gap-0.5 pr-0 pl-3">{rowsBeforeSearch}</div>
            )}
            <div
              className={cn(
                'sticky top-0 z-page-overlay shrink-0 pr-0 pl-3',
                searchIndex > 0 && '-mt-1.5',
              )}
              ref={observeStickySearchRow}
            >
              {searchRow}
            </div>
            <div data-sidebar-icon-motion="" className="-mt-1.5 flex flex-col gap-0.5 pr-0 pl-3">
              {rowsAfterSearch}
              {pluginRows}
                {customizeRow}
            </div>
          </>
        )}
      </>
    );
  }

  return (
    <div
      data-sidebar-icon-motion=""
      className={cn(
        'flex flex-col gap-0.5 pt-1 pr-3 pl-3',
        section === 'pinned' ? 'pb-0.5' : 'pb-2.5',
      )}
    >
      {showPinned && (
        <>
          <Tip text={newTaskHint} side="right">
            <button
              type="button"
              onClick={handleNew}
              onContextMenu={newTaskMenu.onContextMenu}
              onKeyDown={newTaskMenu.onKeyDown}
              aria-haspopup="menu"
              aria-description={newTaskHint}
              className={cn('group', ROW_CLASS, newTaskMenu.menuOpen && 'bg-sidebar-item-hover')}
              {...themeDecorRowProps(false)}
              aria-label={t('ccAgent.layout.new')}
            >
              <CirclePlus
                size={15}
                strokeWidth={1.8}
                className="shrink-0 text-[var(--sidebar-nav-text)]"
              />
              <span className="leading-none">{t('ccAgent.layout.new')}</span>
              {newTaskShortcut ? (
                <span
                  aria-hidden="true"
                  className="ml-auto text-12 font-normal tracking-widest text-[var(--cmd-palette-item-meta)] opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                >
                  {newTaskShortcut}
                </span>
              ) : null}
            </button>
          </Tip>
          {newTaskMenu.contextMenu}
        </>
      )}
      {showScrollable &&
        (customizing ? (
          <SidebarNavigationCustomize
            key={dataOwnerId ?? ''}
            onDone={() => setCustomizing(false)}
          />
        ) : (
          orderedNavigationRows
        ))}
      {showScrollable && !customizing && customizeRow}
      {showScrollable && !customizing && pluginRows}
    </div>
  );
}
