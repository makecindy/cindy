import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { partitionTabs, useTabPins } from './tabPins';
import { ChevronLeft, ChevronRight, Activity, MessagesSquare, Bot, FolderTree, Globe, ImagePlay, Terminal, GitPullRequestArrow, UsersRound, LayoutGrid, ListTodo, Pin, Plus, Puzzle, X, Maximize2, Minimize2, PictureInPicture2, Wrench } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { RightSidebarToggle } from '@/components/layout/RightSidebarToggle';
import { Tip } from '@/components/ui/tooltip';
import { SortableList } from '@/components/sidebar/SortableList';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { cn } from '@/lib/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { AddTabDropdown } from './AddTabDropdown';
import { subscribeRevealSessionTab } from './globalTabs';
import { useBrowserTabControlled } from './lib/browserAutomationFeedback';
import type { TabCreationMenu } from './lib/useTabCreationMenu';
import { getTabKind, hydrateTabState, isTabKindDetachable } from './registry';
import { TAB_GROUP_IDS, tabGroupLabelKey, type TabGroupId } from './tabGroups';
import type { BuiltinTabKindId, TabKindId, TabState } from './types';

export interface PopoutWindowOption {
  windowId: string;
  label: ReactNode;
}

interface TabBarProps {
  tabs: TabState[];
  pinnedTabs?: TabState[];
  activeTabId: string | null;
  sessionId?: string | null;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (orderedIds: string[]) => void;
  creationMenu: TabCreationMenu;
  showWindowControls: boolean;
  onMaximize?: () => void;
  onCloseSidebar?: () => void;
  onShowSidebar?: () => void;
  panelSide?: 'left' | 'right';
  isMaximized?: boolean;
  onCloseOthers?: (keepTabId: string) => void;
  onCloseAll?: () => void;
  onDetach?: () => void;
  onDetachTab?: (tabId: string, targetWindowId?: string) => void;
  popoutWindows?: PopoutWindowOption[];
  onMergeBackTab?: (tabId: string) => void;
  groupId?: TabGroupId;
  onMoveTab?: (tabId: string, groupId: TabGroupId) => void;
  onGlobalTabSelected?: (tabId: string, existed: boolean) => void;
  chromeWindowDrag?: boolean;
}

interface TabStripProps {
  tabs: TabState[];
  pinnedTabs?: TabState[];
  activeTabId: string | null;
  sessionId?: string | null;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (orderedIds: string[]) => void;
  creationMenu: TabCreationMenu;
  onCloseOthers?: (keepTabId: string) => void;
  onCloseAll?: () => void;
  onDetachTab?: (tabId: string, targetWindowId?: string) => void;
  popoutWindows?: PopoutWindowOption[];
  onMergeBackTab?: (tabId: string) => void;
  groupId?: TabGroupId;
  onMoveTab?: (tabId: string, groupId: TabGroupId) => void;
  onGlobalTabSelected?: (tabId: string, existed: boolean) => void;
  className?: string;
  pillVariant?: 'flush' | 'chip';
  addButtonWrapperClassName?: string;
  addButtonClassName?: string;
}

const KIND_ICON: Record<BuiltinTabKindId, LucideIcon> = {
  'file-browser': FolderTree,
  'web-browser': Globe,
  'mail-preview': Globe,
  'media-preview': ImagePlay,
  'retired-feature': Puzzle,
  terminal: Terminal,
  review: GitPullRequestArrow,
  'orca-workers': UsersRound,
  subagents: Bot,
  'side-chat': MessagesSquare,
  'group-thread': MessagesSquare,
  'group-thread-list': MessagesSquare,
  'dm-thread': MessagesSquare,
  'bot-glance': LayoutGrid,
  'background-tasks': ListTodo,
  'resource-usage': Activity,
  'cindy-make': Wrench,
  'plugin-view': Puzzle,
  'plugin-task': Puzzle,
};

const KIND_LABEL_KEY: Record<BuiltinTabKindId, string> = {
  'file-browser': 'rightSidebar.tabs.kinds.fileBrowser',
  'web-browser': 'rightSidebar.tabs.kinds.browser',
  'mail-preview': 'mailReader.title',
  'media-preview': 'attachmentPreview.open',
  'retired-feature': 'settings.ghosts.retirement.status',
  terminal: 'rightSidebar.tabs.kinds.terminal',
  review: 'rightSidebar.tabs.kinds.review',
  'orca-workers': 'rightSidebar.tabs.kinds.collaboration',
  subagents: 'rightSidebar.tabs.kinds.subagents',
  'side-chat': 'chat.sideChat.title',
  'group-thread': 'bots.groupChat.server.topic',
  'group-thread-list': 'bots.groupChat.server.thread.indexTitle',
  'dm-thread': 'bots.groupChat.server.topic',
  'bot-glance': 'bots.glance.tabTitle',
  'background-tasks': 'rightSidebar.tabs.kinds.backgroundTasks',
  'resource-usage': 'rightSidebar.tabs.kinds.resourceUsage',
  'cindy-make': 'settings.cindyMake.title',
  'plugin-view': 'rightSidebar.tabs.kinds.pluginView',
  'plugin-task': 'rightSidebar.tabs.kinds.pluginTask',
};

export function iconForTabKind(kind: TabKindId): LucideIcon {
  return (KIND_ICON as Partial<Record<string, LucideIcon>>)[kind] ?? Puzzle;
}

export function labelKeyForTabKind(kind: TabKindId): string {
  if (kind.startsWith('ghost:')) return 'rightSidebar.tabs.kinds.ghostPanel';
  return (
    (KIND_LABEL_KEY as Partial<Record<string, string>>)[kind] ?? 'rightSidebar.tabs.kinds.unknown'
  );
}

function scrollTabIntoContainerView(
  container: HTMLElement | null,
  tab: HTMLElement | null,
  behavior: ScrollBehavior = 'smooth',
): void {
  if (!container || !tab) return;
  const containerRect = container.getBoundingClientRect();
  const tabRect = tab.getBoundingClientRect();
  const padding = 16;

  if (tabRect.left < containerRect.left + padding) {
    container.scrollTo({
      left: container.scrollLeft + tabRect.left - containerRect.left - padding,
      behavior,
    });
    return;
  }
  if (tabRect.right > containerRect.right - padding) {
    container.scrollTo({
      left: container.scrollLeft + tabRect.right - containerRect.right + padding,
      behavior,
    });
  }
}

export function TabBar({
  tabs,
  pinnedTabs,
  activeTabId,
  sessionId,
  onActivate,
  onClose,
  onReorder,
  creationMenu,
  showWindowControls,
  onMaximize,
  onCloseSidebar,
  onShowSidebar,
  panelSide = 'right',
  isMaximized,
  onCloseOthers,
  onCloseAll,
  onDetach,
  onDetachTab,
  popoutWindows,
  onMergeBackTab,
  groupId,
  onMoveTab,
  onGlobalTabSelected,
  chromeWindowDrag = true,
}: TabBarProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="right-sidebar-tab-bar"
      data-panel-drag-handle=""
      className="relative flex h-[36px] shrink-0 flex-none items-end justify-between border-b border-[var(--border-default)] bg-[var(--panel-bg)] px-2"
      style={{ WebkitAppRegion: chromeWindowDrag ? 'drag' : 'no-drag' } as React.CSSProperties}
    >
      <TabStrip
        tabs={tabs}
        pinnedTabs={pinnedTabs}
        activeTabId={activeTabId}
        sessionId={sessionId}
        onActivate={onActivate}
        onClose={onClose}
        onReorder={onReorder}
        creationMenu={creationMenu}
        onCloseOthers={onCloseOthers}
        onCloseAll={onCloseAll}
        onDetachTab={onDetachTab}
        popoutWindows={popoutWindows}
        onMergeBackTab={onMergeBackTab}
        groupId={groupId}
        onMoveTab={onMoveTab}
        onGlobalTabSelected={onGlobalTabSelected}
        addButtonWrapperClassName="h-[36px]"
        addButtonClassName="mt-[3px]"
      />

      {showWindowControls && (
        <div
          className="flex h-full shrink-0 items-center gap-0.5"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          {onDetach && (
            <ChromeIconButton
              aria-label={t('rightSidebar.tabs.controls.detachAria')}
              onClick={onDetach}
            >
              <PictureInPicture2 size={14} />
            </ChromeIconButton>
          )}
          {onMaximize && (
            <ChromeIconButton
              aria-label={t(
                isMaximized
                  ? 'rightSidebar.tabs.controls.restoreAria'
                  : 'rightSidebar.tabs.controls.maximizeAria',
              )}
              onClick={onMaximize}
            >
              {isMaximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </ChromeIconButton>
          )}
          {onCloseSidebar && (
            <ChromeIconButton
              aria-label={t('rightSidebar.tabs.controls.closeAria')}
              onClick={onCloseSidebar}
            >
              <X size={15} />
            </ChromeIconButton>
          )}
          {onShowSidebar && (
            <RightSidebarToggle
              action="show"
              collapsed={false}
              onToggle={onShowSidebar}
              side={panelSide}
            />
          )}
        </div>
      )}
    </div>
  );
}

function ScrollableTabs({
  sessionId,
  tabsScrollRef,
  pillVariant,
  fixed,
  className,
  children,
}: {
  sessionId: string | null;
  tabsScrollRef: React.RefObject<HTMLDivElement | null>;
  pillVariant: TabStripProps['pillVariant'];
  fixed?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const dimensions = useRef({ width: 0, contentWidth: 0 });
  const [edgeFade, setEdgeFade] = useState({ left: false, right: false });
  const updateEdgeFade = useCallback(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    const overflow = el.scrollWidth > (el.parentElement?.clientWidth || el.clientWidth) + 1;
    const left = overflow && el.scrollLeft > 1;
    const right = overflow && el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdgeFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, [tabsScrollRef]);
  useEffect(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    updateEdgeFade();
    el.addEventListener('scroll', updateEdgeFade, { passive: true });
    const reveal = (requestedId?: string) => {
      if (!el.clientWidth || el.scrollWidth <= el.clientWidth) return;
      const pill = el.querySelector('[data-keep-tab-visible]')?.closest<HTMLElement>('[data-tab-pill]');
      if (!pill || (requestedId !== undefined && requestedId !== pill.dataset.tabPill)) return;
      scrollTabIntoContainerView(el, pill, 'instant');
    };
    const onResize = () => {
      const { width, contentWidth } = dimensions.current;
      const next = el.clientWidth;
      const nextContentWidth = el.scrollWidth;
      if (next < width || !width || (next === width && nextContentWidth !== contentWidth)) reveal();
      dimensions.current = { width: next, contentWidth: nextContentWidth };
      updateEdgeFade();
    };
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
    ro?.observe(el);
    if (el.parentElement) ro?.observe(el.parentElement);
    for (const child of el.children) ro?.observe(child);
    const unsubscribe = subscribeRevealSessionTab((target, id) => {
      if (target === sessionId) reveal(id);
    });
    return () => {
      unsubscribe();
      el.removeEventListener('scroll', updateEdgeFade);
      ro?.disconnect();
    };
  }, [sessionId, tabsScrollRef, updateEdgeFade, children]);
  useEffect(() => {
    function wheel(event: WheelEvent) {
      const el = event.currentTarget as HTMLElement;
      if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      if (el.scrollWidth <= el.clientWidth) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientWidth : 1;
      event.preventDefault();
      el.scrollLeft += event.deltaY * unit;
      updateEdgeFade();
    }
    const el = tabsScrollRef.current;
    el?.addEventListener('wheel', wheel, { passive: false });
    return () => el?.removeEventListener('wheel', wheel);
  }, [tabsScrollRef, updateEdgeFade]);
  function arrow(left: boolean) {
    if (!edgeFade.left && !edgeFade.right) return null;
    const Icon = left ? ChevronLeft : ChevronRight;
    const label = left ? t('rightSidebar.tabs.scrollLeft') : t('rightSidebar.tabs.scrollRight');
    return (
      <Tip text={label} side="bottom">
        <button
          type="button"
          aria-label={label}
          disabled={left ? !edgeFade.left : !edgeFade.right}
          className="inline-flex h-7 w-5 shrink-0 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] disabled:text-[var(--text-tertiary)] disabled:hover:bg-transparent"
          onClick={() => {
            const el = tabsScrollRef.current;
            if (!el) return;
            el.scrollBy({
              left: (left ? -1 : 1) * Math.max(48, el.clientWidth * 0.8),
              behavior: reducedMotion ? 'instant' : 'smooth',
            });
          }}
        >
          <Icon size={14} />
        </button>
      </Tip>
    );
  }

  const fadeMaskImage =
    edgeFade.left || edgeFade.right
      ? `linear-gradient(to right, ${
          edgeFade.left ? 'transparent 0, black 24px' : 'black 0'
        }, ${edgeFade.right ? 'black calc(100% - 24px), transparent 100%' : 'black 100%'})`
      : undefined;

  return (
    <div
      className={cn('flex min-w-0 items-center', className)}
      data-testid={fixed ? 'right-sidebar-fixed-tabs' : undefined}
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      {arrow(true)}
      <div
        ref={tabsScrollRef}
        className={cn(
          'flex min-w-0 gap-1 overflow-x-auto scrollbar-hide',
          pillVariant === 'chip' ? 'items-center' : 'items-end',
        )}
        style={
          {
            WebkitAppRegion: 'no-drag',
            scrollPaddingInline: 16,
            WebkitMaskImage: fadeMaskImage,
            maskImage: fadeMaskImage,
          } as React.CSSProperties
        }
      >
        {children}
      </div>
      {arrow(false)}
    </div>
  );
}

export function TabStrip({
  tabs,
  pinnedTabs = [],
  activeTabId,
  sessionId = null,
  onActivate,
  onClose,
  onReorder,
  creationMenu,
  onCloseOthers,
  onCloseAll,
  onDetachTab,
  popoutWindows,
  onMergeBackTab,
  groupId = 'right',
  onMoveTab,
  onGlobalTabSelected,
  className,
  pillVariant = 'flush',
  addButtonWrapperClassName,
  addButtonClassName,
}: TabStripProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const closeTabShortcut = useAppShortcutDisplay('close-tab-or-window');
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const closeDropdown = useCallback(() => setDropdownOpen(false), []);
  const pins = useTabPins(sessionId);
  const { fixedTabs, regularTabs } = useMemo(() => partitionTabs(tabs, pins.ids), [tabs, pins.ids]);
  const fixedRef = useRef<HTMLDivElement | null>(null);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const addButtonWrapperRef = useRef<HTMLDivElement | null>(null);
  const existingKinds = useMemo(() => new Set<TabKindId>(tabs.map((t) => t.kind)), [tabs]);
  const [contextMenu, setContextMenu] = useState<{
    pos: { x: number; y: number };
    tabId: string;
    pinned: boolean;
  } | null>(null);
  const closeContextMenu = () => setContextMenu(null);
  const contextTab = contextMenu
    ? (tabs.find((tab) => tab.id === contextMenu.tabId) ??
        pinnedTabs.find((tab) => tab.id === contextMenu.tabId) ??
        null)
    : null;
  const canDetachContextTab = Boolean(
    onDetachTab && contextTab && isTabKindDetachable(contextTab.kind),
  );

  const locked = contextMenu && !contextMenu.pinned && pins.ids.has(contextMenu.tabId);
  const canCloseOthers = regularTabs.some((tab) => tab.id !== contextMenu?.tabId);
  return (
    <div
      data-testid="right-sidebar-tab-strip"
      data-tab-group-strip={groupId}
      className={cn(
        'relative flex min-w-0 flex-1 gap-1',
        pillVariant === 'chip' ? 'items-center' : 'items-end',
        className,
      )}
    >
      {fixedTabs.length > 0 && (
        <ScrollableTabs
          sessionId={sessionId}
          tabsScrollRef={fixedRef}
          pillVariant={pillVariant}
          fixed
          className={regularTabs.length || pinnedTabs.length ? 'max-w-[45%] shrink-0' : 'max-w-full'}
        >
          {fixedTabs.map((tab) => (
            <TabPill
              key={tab.id}
              tab={tab}
              active={tab.id === activeTabId}
              locked
              pillVariant={pillVariant}
              sessionId={sessionId}
              fallbackLabel={t(labelKeyForTabKind(tab.kind))}
              t={t}
              onActivate={() => onActivate(tab.id)}
              onClose={() => pins.toggle(tab.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setContextMenu({ pos: { x: e.clientX, y: e.clientY }, tabId: tab.id, pinned: false });
              }}
              scrollContainerRef={fixedRef}
              closeAriaLabel={t('rightSidebar.tabs.unpin')}
            />
          ))}
        </ScrollableTabs>
      )}
      <ScrollableTabs sessionId={sessionId} tabsScrollRef={tabsScrollRef} pillVariant={pillVariant}>
        {pinnedTabs.length > 0 && (
          <div
            data-testid="right-sidebar-pinned-tabs"
            className={cn(
              'flex w-max shrink-0 gap-1',
              pillVariant === 'chip' ? 'items-center' : 'items-end',
            )}
          >
            {pinnedTabs.map((tab) => (
              <TabPill
                key={tab.id}
                tab={tab}
                active={tab.id === activeTabId}
                pinned
                pillVariant={pillVariant}
                sessionId={sessionId}
                fallbackLabel={t(labelKeyForTabKind(tab.kind))}
                t={t}
                onActivate={() => onActivate(tab.id)}
                onClose={() => onClose(tab.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setContextMenu({ pos: { x: e.clientX, y: e.clientY }, tabId: tab.id, pinned: true });
                }}
                scrollContainerRef={tabsScrollRef}
                closeAriaLabel={t('rightSidebar.tabs.tabCloseAria')}
                closeShortcut={tab.id === activeTabId ? closeTabShortcut : undefined}
              />
            ))}
          </div>
        )}
        <SortableList
          items={regularTabs}
          getId={(tab) => tab.id}
          onReorder={(ids) => onReorder([...fixedTabs.map((tab) => tab.id), ...ids])}
          reducedMotion={reducedMotion}
          fallbackTolerance={8}
          filter="input, textarea, select, a, [data-no-drag]"
          className={cn('flex w-max gap-1', pillVariant === 'chip' ? 'items-center' : 'items-end')}
          rowClassName="right-sidebar-tab-sortable-row shrink-0"
          renderItem={(tab) => (
            <TabPill
              tab={tab}
              active={tab.id === activeTabId}
              pillVariant={pillVariant}
              sessionId={sessionId}
              fallbackLabel={t(labelKeyForTabKind(tab.kind))}
              t={t}
              onActivate={() => onActivate(tab.id)}
              onClose={() => onClose(tab.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setContextMenu({ pos: { x: e.clientX, y: e.clientY }, tabId: tab.id, pinned: false });
              }}
              scrollContainerRef={tabsScrollRef}
              closeAriaLabel={t('rightSidebar.tabs.tabCloseAria')}
              closeShortcut={tab.id === activeTabId ? closeTabShortcut : undefined}
            />
          )}
        />
      </ScrollableTabs>
      <div
        ref={addButtonWrapperRef}
        className={cn('relative flex shrink-0 items-center', addButtonWrapperClassName)}
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        <DropdownMenu open={dropdownOpen} onOpenChange={setDropdownOpen} modal={false}>
          <DropdownMenuTrigger asChild>
            <Tip text={t('rightSidebar.tabs.addAria')} side="bottom">
              <button
                type="button"
                aria-label={t('rightSidebar.tabs.addAria')}
                className={cn(
                  'inline-flex h-6 w-6 items-center justify-center rounded-full transition-colors',
                  addButtonClassName,
                  dropdownOpen
                    ? 'bg-[var(--surface-chip)] text-[var(--text-primary)]'
                    : 'text-[hsl(var(--titlebar-icon))] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                <Plus size={13} />
              </button>
            </Tip>
          </DropdownMenuTrigger>
          <AddTabDropdown
            open={dropdownOpen}
            anchorRef={addButtonWrapperRef}
            menu={creationMenu}
            groupId={groupId}
            onGlobalTabSelected={onGlobalTabSelected}
            onClose={closeDropdown}
            existingKinds={existingKinds}
          />
        </DropdownMenu>
      </div>

      <DropdownMenu
        open={contextMenu !== null}
        onOpenChange={(open) => {
          if (!open) closeContextMenu();
        }}
      >
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            style={{
              position: 'fixed',
              left: contextMenu?.pos.x ?? 0,
              top: contextMenu?.pos.y ?? 0,
              width: 0,
              height: 0,
              pointerEvents: 'none',
            }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          sideOffset={2}
        >
          {contextMenu && (
            <>
              {!contextMenu.pinned && (
                <DropdownMenuItem
                  onClick={() => {
                    pins.toggle(contextMenu.tabId);
                    closeContextMenu();
                  }}
                >
                  {locked ? t('rightSidebar.tabs.unpin') : t('rightSidebar.tabs.pin')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                disabled={Boolean(locked)}
                onClick={() => {
                  const id = contextMenu.tabId;
                  closeContextMenu();
                  onClose(id);
                }}
              >
                {t('rightSidebar.tabs.contextMenu.close')}
                {contextMenu.tabId === activeTabId && closeTabShortcut ? (
                  <DropdownMenuShortcut aria-hidden>{closeTabShortcut}</DropdownMenuShortcut>
                ) : null}
              </DropdownMenuItem>
              {!contextMenu.pinned && (
                <DropdownMenuItem
                  disabled={!canCloseOthers}
                  onClick={() => {
                    if (!canCloseOthers) return;
                    const id = contextMenu.tabId;
                    closeContextMenu();
                    onCloseOthers?.(id);
                  }}
                >
                  {t('rightSidebar.tabs.contextMenu.closeOthers')}
                </DropdownMenuItem>
              )}
              {!contextMenu.pinned && (
                <DropdownMenuItem
                  disabled={regularTabs.length === 0}
                  onClick={() => {
                    closeContextMenu();
                    onCloseAll?.();
                  }}
                >
                  {t('rightSidebar.tabs.contextMenu.closeAll')}
                </DropdownMenuItem>
              )}
              {onMoveTab &&
                TAB_GROUP_IDS.filter((target) => target !== groupId).map((target) => (
                  <DropdownMenuItem
                    key={target}
                    data-testid={`right-sidebar-tab-move-${target}`}
                    onClick={() => {
                      const id = contextMenu.tabId;
                      closeContextMenu();
                      onMoveTab(id, target);
                    }}
                  >
                    {t('rightSidebar.tabs.contextMenu.moveTo', {
                      target: t(tabGroupLabelKey(target)),
                    })}
                  </DropdownMenuItem>
                ))}
              {canDetachContextTab && onDetachTab && (
                <DropdownMenuItem
                  onClick={() => {
                    const id = contextMenu.tabId;
                    closeContextMenu();
                    onDetachTab(id);
                  }}
                >
                  {t('rightSidebar.tabs.contextMenu.openInWindow')}
                </DropdownMenuItem>
              )}
              {canDetachContextTab &&
                onDetachTab &&
                popoutWindows?.map((option) => (
                  <DropdownMenuItem
                    key={option.windowId}
                    data-testid={`right-sidebar-tab-move-window-${option.windowId}`}
                    onClick={() => {
                      const id = contextMenu.tabId;
                      closeContextMenu();
                      onDetachTab(id, option.windowId);
                    }}
                  >
                    <span className="flex min-w-0 items-center gap-1">
                      <span className="shrink-0">
                        {t('rightSidebar.tabs.contextMenu.moveToWindow')}
                      </span>
                      <span className="truncate">{option.label}</span>
                    </span>
                  </DropdownMenuItem>
                ))}
              {onMergeBackTab && (
                <DropdownMenuItem
                  data-testid="right-sidebar-tab-merge-back"
                  onClick={() => {
                    const id = contextMenu.tabId;
                    closeContextMenu();
                    onMergeBackTab(id);
                  }}
                >
                  {t('rightSidebar.tabWindow.mergeBack')}
                </DropdownMenuItem>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

export function TabTitleLabel({ tab, sessionId }: { tab: TabState; sessionId: string | null }) {
  const { t } = useTranslation();
  const plugin = getTabKind(tab.kind);
  const TitleNode = plugin?.TabPillTitle;
  const hydratedState = hydrateTabState(plugin, tab.state);
  return TitleNode ? (
    <TitleNode state={hydratedState} sessionId={sessionId} active={false} t={t} />
  ) : (
    <>{t(labelKeyForTabKind(tab.kind))}</>
  );
}

function TabPill({
  tab,
  active,
  pinned = false,
  locked = false,
  pillVariant,
  sessionId,
  fallbackLabel,
  t,
  onActivate,
  onClose,
  onContextMenu,
  scrollContainerRef,
  closeAriaLabel,
  closeShortcut,
}: {
  tab: TabState;
  active: boolean;
  pinned?: boolean;
  locked?: boolean;
  pillVariant: 'flush' | 'chip';
  sessionId: string | null;
  fallbackLabel: string;
  t: TFunction;
  onActivate: () => void;
  onClose: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  closeAriaLabel: string;
  closeShortcut?: string;
}) {
  const plugin = getTabKind(tab.kind);
  const FallbackIcon = iconForTabKind(tab.kind);
  const TitleNode = plugin?.TabPillTitle;
  const IconNode = plugin?.TabPillIcon;
  const hydratedState = hydrateTabState(plugin, tab.state);
  const agentControlling = useBrowserTabControlled(tab.kind === 'web-browser' ? tab.id : null);
  const pillRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active) return;
    scrollTabIntoContainerView(scrollContainerRef.current, pillRef.current);
  }, [active, scrollContainerRef]);
  return (
    <div
      ref={pillRef}
      data-pinned={pinned || locked || undefined}
      data-tab-pill={tab.id}
      data-agent-controlling={agentControlling ? 'true' : undefined}
      onContextMenu={onContextMenu}
      onAuxClick={(e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        e.stopPropagation();
        if (!locked) onClose();
      }}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
      className={cn(
        'group flex h-[30px] shrink-0 items-center gap-1.5 px-2.5 text-12 transition-colors',
        pillVariant === 'chip' ? 'rounded-lg' : 'rounded-t-lg',
        active
          ? cn(
              'border-[var(--border-default)] bg-[var(--surface)] font-medium text-[var(--text-primary)]',
              pillVariant === 'chip' ? 'border' : 'border-l border-r border-t',
            )
          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
        agentControlling && 'rsb-browser-tab-pill-controlling',
      )}
    >
      <button
        type="button"
        data-browser-shortcut-tab={active && tab.kind === 'web-browser' ? tab.id : undefined}
        onClick={onActivate}
        className="flex items-center gap-1.5 max-w-[160px]"
      >
        {pinned && (
          <Pin
            size={10}
            aria-label={t('rightSidebar.tabs.pinnedAria')}
            className="shrink-0 text-[var(--text-tertiary)]"
          />
        )}
        <span
          className={cn(
            'shrink-0',
            active ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]',
          )}
        >
          {IconNode ? (
            <IconNode state={hydratedState} sessionId={sessionId} active={active} />
          ) : (
            <FallbackIcon size={13} />
          )}
        </span>
        <span className="truncate">
          {TitleNode ? (
            <TitleNode state={hydratedState} sessionId={sessionId} active={active} t={t} />
          ) : (
            fallbackLabel
          )}
        </span>
      </button>
      <Tip text={closeAriaLabel} shortcut={closeShortcut}>
        <button
          type="button"
          data-no-drag
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          aria-label={closeAriaLabel}
          className={cn(
            'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-opacity hover:text-[var(--text-primary)]',
            !locked && pillVariant === 'flush' && 'opacity-0 group-hover:opacity-100',
          )}
        >
          {locked ? <Pin size={12} /> : <X size={10} />}
        </button>
      </Tip>
    </div>
  );
}
