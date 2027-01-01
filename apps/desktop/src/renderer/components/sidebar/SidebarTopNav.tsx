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
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { CountBadge } from '@/components/ui/badge';
import { useAuth } from '@/contexts/AuthContext';
import { usePluginReviewUpdates } from '@/contexts/PluginReviewUpdatesContext';
import { AttentionDot, type DotTone } from '@/components/sidebar/AttentionDot';
import { useAnyGhostUnread, useGhostBadgeTone } from '@/cindy-brain/ghostUnreadStore';
import { useGhostMainViews, type GhostMainViewItem } from '@/cindy-brain/ghostMainViews';
import { pluginViewNavigationState } from '@/cindy-brain/pluginViewUsage';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { readPluginUiEntries, PluginUiSlotControls } from '@/cindy-brain/PluginUiContributions';
import { useActiveMainView } from '@/hooks/useActiveMainView';
import { preloadPluginPage } from '@/features/plugin/GhostPluginRoute';
import { SidebarIconButton, SIDEBAR_RAIL_ICON_BUTTON_CLASS } from './SidebarIconButton';
import { Tip } from '@/components/ui/tooltip';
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

function useSidebarNavigationActions(): Record<SidebarNavigationItemId, SidebarNavigationAction> {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { activeKey, navigateToView } = useActiveMainView();
  const onScheduleMatch = useMatch('/cc-agent/scheduled');
  const pendingLocation = useNavigation().location;
  const pendingPlugins = Boolean(pendingLocation && matchPath('/plugins', pendingLocation.pathname));
  const hasRetirementUnread = useInstalledGhosts().some((ghost) => ghost.retirement?.unread);
  const hasGhostUnread = useAnyGhostUnread() || hasRetirementUnread;
  const reviewUpdates = usePluginReviewUpdates();
  const reviewUnread = reviewUpdates.updates.filter(item => item.unread);
  const feedbackUnread = reviewUpdates.feedback?.some(item => item.kind === 'review') ?? false;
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
      icon: SIDEBAR_NAVIGATION_ITEM_ICONS.plugins,
      onSelect: () => navigateToView('plugins'),
      onIntent: preloadPluginPage,
      active: activeKey === 'plugins' || pendingPlugins,
      showDot: hasGhostUnread || reviewUnread.length > 0 || feedbackUnread,
      dotTone: reviewUnread.some(item => item.status !== 'approved' && item.status !== 'enabled') ? 'error' : hasRetirementUnread ? 'awaiting' : 'done',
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
  const tone = useGhostBadgeTone([app.instanceId]);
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
      aria-description={tone ? t('bots.avatarStatus.unread') : undefined}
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
      {tone && <AttentionDot tone={tone} size={6} />}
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
}: {
  trigger: (open: boolean, tone: DotTone | undefined) => React.ReactNode;
  hiddenIds: readonly SidebarNavigationEntryId[];
  actions: Record<SidebarNavigationItemId, SidebarNavigationAction>;
  appFor: (id: SidebarNavigationEntryId) => GhostMainViewItem | undefined;
  unseen: ReadonlySet<SidebarNavigationEntryId>;
  onSeen: () => void;
  onCustomize?: () => void;
}) {
  const { t } = useTranslation();
  const menu = useHoverOpenMenu({
    onOpenChange: (open) => { if (!open && unseen.size > 0) onSeen(); },
  });
  const tone = useGhostBadgeTone(hiddenIds.flatMap((id) => {
    const app = appFor(id);
    return app ? [app.instanceId] : [];
  }));
  if (hiddenIds.length === 0 && !onCustomize) return null;
  return (
    <DropdownMenu open={menu.open} onOpenChange={menu.onOpenChange} modal={false}>
      <DropdownMenuTrigger asChild {...menu.triggerProps}>{trigger(menu.open, tone)}</DropdownMenuTrigger>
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

export function SidebarRailNavigation(): React.ReactElement {
  const { t } = useTranslation();
  const entries = useSidebarNavigationEntries();
  const actions = useSidebarNavigationActions();
  const tiles = entries.order.filter((id) => entries.isVisible(id));
  const pluginNavigation = readPluginUiEntries('sidebar.navigation');

  return (
    <>
      {tiles.map((id) => {
        const app = entries.appFor(id);
        if (app) return <GhostMainViewNavEntry key={id} item={app} variant="rail" />;
        if (!isBuiltInEntry(id)) return null;
        const action = actions[id];
        return (
          <SidebarIconButton
            key={id}
            icon={action.icon}
            label={action.label}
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
        trigger={(open, tone) => (
          <Tip text={t('sidebar.navigation.more')} side="right" controlledOpen={open ? false : undefined}>
            <button
              type="button"
              className={cn(SIDEBAR_RAIL_ICON_BUTTON_CLASS, 'relative')}
              aria-description={tone ? t('bots.avatarStatus.unread') : undefined}
              aria-label={entries.unseen.size > 0
                ? `${t('sidebar.navigation.more')} · ${t('sidebar.navigation.new')}`
                : t('sidebar.navigation.more')}
            >
              <Ellipsis size={18} />
              {(tone || entries.unseen.size > 0) && (
                <AttentionDot tone={tone} size={6} className="absolute right-1.5 top-1.5" />
              )}
            </button>
          </Tip>
        )}
      />
    </>
  );
}

export function SidebarTopNav({
  section = 'all',
}: {
  section?: SidebarTopNavSection;
} = {}): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { dataOwnerId } = useAuth();
  const entries = useSidebarNavigationEntries();
  useSidebarIconMotion();
  const [customizing, setCustomizing] = useState(false);
  const actions = useSidebarNavigationActions();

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

  const showPinned = section !== 'scrollable' && section !== 'rail';
  const showScrollable = section !== 'pinned' && section !== 'rail';
  const newTaskShortcut = useAppShortcutDisplay('new-maker');
  const newTaskHint = t('ccAgent.layout.newHint');

  if (section === 'rail') return <></>;
  const renderActionRow = (id: SidebarNavigationItemId) => {
    const action = actions[id];
    const Icon = action.icon;
    return (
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
  };
  const rowFor = (id: SidebarNavigationEntryId): React.ReactNode => {
    if (!showScrollable) return null;
    const app = entries.appFor(id);
    if (app) return <GhostMainViewNavEntry item={app} variant="row" />;
    return isBuiltInEntry(id) ? renderActionRow(id) : null;
  };
  const orderedIds = entries.order.filter((id) => entries.isVisible(id));
  const orderedNavigationRows = orderedIds.map((id) => <Fragment key={id}>{rowFor(id)}</Fragment>);
  const pluginNavigation = readPluginUiEntries('sidebar.navigation');
  const pluginRows = pluginNavigation.length ? <PluginUiSlotControls entries={pluginNavigation} sessionId={null} appearance="navigation" /> : null;
  const customizeRow = showScrollable ? (
    <SidebarNavigationMoreMenu
      hiddenIds={entries.hidden}
      actions={actions}
      appFor={entries.appFor}
      unseen={entries.unseen}
      onSeen={entries.markSeen}
      onCustomize={() => setCustomizing(true)}
      trigger={(_, tone) => (
        <button
          type="button"
          className={cn(ROW_CLASS, 'data-[state=open]:bg-sidebar-item-hover')}
          {...themeDecorRowProps(false)}
          aria-description={tone ? t('bots.avatarStatus.unread') : undefined}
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
          {tone && <AttentionDot tone={tone} size={6} className="ml-auto" />}
          {entries.unseen.size > 0 && <NewTag className={tone ? undefined : 'ml-auto'} />}
        </button>
      )}
    />
  ) : null;

  if (section === 'scrollable') {
    return (
      <>
        {customizing ? (
          <SidebarNavigationCustomize
            key={dataOwnerId ?? ''}
            onDone={() => setCustomizing(false)}
          />
        ) : (
          <div data-sidebar-icon-motion="" className="flex flex-col gap-0.5 pr-0 pl-3">
            {orderedNavigationRows}
            {pluginRows}
            {customizeRow}
          </div>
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
