import { invalidateProjectFolderPick, useHeaderProjectMenu, useProjectFolderRegistration, useProjectSettings } from '@/state/headerProjectMenu';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import type { SidebarPeekDrawerProps, SidebarPeekState } from '@/hooks/useSidebarPeek';
import { useMacFullscreen } from '@/hooks/useMacFullscreen';
import { useSidebarMaterial } from '@/hooks/useSidebarMaterial';
import { useFeatureSidebarUpper, useOwnsTopNavScrollableRows } from '@/features/feature-context';
import {
  ConversationSearchProvider,
  useOptionalConversationSearchContext,
} from '@/features/cc-agent/sidebar/conversationSearchContext';
import { SidebarSearchButton } from './SidebarSearchButton';
import {
  settleUnfulfilledSidebarProjectRestoreRequests,
  usePendingSidebarProjectRestore,
} from '@/features/cc-agent/lib/sidebarProjectRestore';
import { CHROME_ACTIONS_GEOMETRY } from '@/components/layout/chromeActionsGeometry';
import { SidebarTopNav } from './SidebarTopNav';
import { InboxUnreadReporter } from '@/hooks/useTaskListMode';
import { TaskListModeToggle } from './TaskListModeToggle';
import { PeerInboxBell } from '@/features/peer-inbox/PeerInboxBell';
import { PluginUiSidebarSections, type PluginUiEntry } from '@/cindy-brain/PluginUiContributions';
import { UpdateBanner } from './UpdateBanner';
import { DatabaseSizeWarningBanner } from './DatabaseSizeWarningBanner';
import { NativeBuildBanner } from './NativeBuildBanner';
import { LocalNetworkBanner } from './LocalNetworkBanner';
import { UserInfoSection } from './UserInfoSection';
import { SectionErrorBoundary } from '@/components/error/SectionErrorBoundary';
import { THEME_DECOR_PANE_PROPS } from '@/themes/decorationHooks';

const RAIL_WIDTH = 78;

function SidebarHeaderSearchTrigger() {
  const ctx = useOptionalConversationSearchContext();
  if (!ctx) return null;
  return (
    <SidebarSearchButton
      open={ctx.modalOpen}
      onClick={() => ctx.openModal({ clearLock: true })}
    />
  );
}

interface SidebarProps {
  pluginSections?: readonly PluginUiEntry[];
  pluginSessionId?: string | null;
  isCollapsed: boolean;
  isRail?: boolean;
  width?: number;
  isDragging?: boolean;
  forceMountFeatureContent?: boolean;
  onDragStart?: (e: React.PointerEvent, renderedWidth?: number) => void;
  onResetWidth?: () => void;
  onOpenUpdateNotice?: () => void;
  onOpenVersionNotice?: (version: string) => void;
  onOpenStorage?: () => void;
  peekState?: SidebarPeekState | null;
  peekDrawerProps?: SidebarPeekDrawerProps;
  contentErrorResetKey?: string;
}

export function Sidebar({
  isCollapsed,
  isRail = false,
  width,
  isDragging,
  forceMountFeatureContent = false,
  onDragStart,
  onResetWidth,
  onOpenUpdateNotice,
  onOpenVersionNotice,
  onOpenStorage,
  peekState = null,
  peekDrawerProps,
  contentErrorResetKey,
  pluginSections,
  pluginSessionId = null,
}: SidebarProps) {
  const sidebarRef = useRef<HTMLElement>(null);
  useSidebarMaterial(sidebarRef);
  const upperContent = useFeatureSidebarUpper();
  const ownsTopNavScrollableRows = useOwnsTopNavScrollableRows();
  const { t } = useTranslation();
  const [inboxUnread, setInboxUnread] = useState(false);
  const { isMac, isFullscreen } = useMacFullscreen();
  const chromeClusterX =
    isMac && !isFullscreen
      ? CHROME_ACTIONS_GEOMETRY.macTrafficLightLeft
      : CHROME_ACTIONS_GEOMETRY.defaultLeft;

  const isPeek = peekState != null;
  const [retainDockedContent, setRetainDockedContent] = useState(!isCollapsed && !isPeek);
  useLayoutEffect(() => {
    if (!isCollapsed || isPeek) {
      setRetainDockedContent(!isPeek);
      return;
    }
    if (!retainDockedContent) return;
    const collapse = sidebarRef.current?.getAnimations?.().find(
      (animation) => 'transitionProperty' in animation && animation.transitionProperty === 'width',
    );
    if (!collapse) {
      setRetainDockedContent(false);
      return;
    }
    let current = true;
    const release = () => {
      if (current) setRetainDockedContent(false);
    };
    void collapse.finished.then(release, release);
    return () => {
      current = false;
    };
  }, [isCollapsed, isPeek, retainDockedContent]);

  const headerProjectMenu = useHeaderProjectMenu();
  const projectSettings = useProjectSettings();
  const projectFolderRegistration = useProjectFolderRegistration();
  const pendingProjectRestoreSeq = usePendingSidebarProjectRestore();
  useLayoutEffect(() => invalidateProjectFolderPick, []);
  const shouldMountFeatureContent =
    forceMountFeatureContent ||
    !!headerProjectMenu ||
    !!projectSettings ||
    !!projectFolderRegistration ||
    pendingProjectRestoreSeq > 0 ||
    retainDockedContent ||
    !isCollapsed ||
    isPeek;

  useEffect(() => {
    if (pendingProjectRestoreSeq > 0 && shouldMountFeatureContent) {
      settleUnfulfilledSidebarProjectRestoreRequests();
    }
  }, [pendingProjectRestoreSeq, shouldMountFeatureContent]);

  const prevIsPeekRef = useRef(isPeek);
  const justLeftPeek = prevIsPeekRef.current && !isPeek;
  useEffect(() => {
    prevIsPeekRef.current = isPeek;
  });

  const visualWidth = isPeek
    ? (width ?? 260)
    : isCollapsed
      ? 0
      : isDragging
        ? (width ?? 260)
        : isRail
          ? RAIL_WIDTH
          : (width ?? 260);

  const contentWidth = isPeek
    ? (width ?? 260)
    : isDragging
      ? (width ?? 260)
      : isRail
        ? RAIL_WIDTH
        : (width ?? 260);

  const maxWidth = isPeek && peekState !== 'pinning' ? '100vw' : 'var(--docked-sidebar-max-width)';
  return (
    <aside
      ref={sidebarRef}
      {...THEME_DECOR_PANE_PROPS}
      {...(isPeek ? peekDrawerProps : undefined)}
      aria-label={t('sidebar.ariaLabel')}
      aria-hidden={isCollapsed && !isPeek}
      inert={isCollapsed && !isPeek}
      className={cn(
        'flex flex-col bg-sidebar overflow-hidden',
        isPeek
          ? cn(
              'fixed inset-y-0 left-0 z-[15]',
              'pr-px shadow-[shadow:var(--shadow-menu)]',
              peekState === 'peeking' &&
                'animate-[sidebar-peek-in_200ms_cubic-bezier(0.22,1,0.36,1)] motion-reduce:animate-none',
              peekState === 'peekClosing' &&
                '-translate-x-full opacity-0 transition-[transform,opacity] duration-200 ease-[cubic-bezier(0.4,0,0.2,1)] motion-reduce:duration-0',
            )
          : cn(
              'relative shrink-0',
              !isCollapsed && 'pr-px',
              !isDragging &&
                !justLeftPeek &&
                'transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:duration-0',
            ),
      )}
      style={{ width: visualWidth, maxWidth }}
    >
      <div
        aria-hidden="true"
        className={cn(
          'sidebar-frost pointer-events-none absolute inset-0',
          (!isCollapsed || isPeek) && 'border-r border-sidebar-border',
        )}
      />
      <div
        className={cn(
          'absolute inset-y-0 left-0 flex flex-col [contain:size_layout_style]',
          'transition-[opacity,visibility] duration-[200ms] ease-[cubic-bezier(0.4,0,0.2,1)] motion-reduce:duration-0',
          isCollapsed && !isPeek ? 'invisible opacity-0' : 'visible opacity-100',
        )}
        style={{ width: contentWidth, maxWidth }}
      >
        {shouldMountFeatureContent ? (
          <ConversationSearchProvider isRail={isRail} isHidden={isCollapsed && !isPeek}>
            <div
              className="flex w-full shrink-0 flex-wrap items-center"
              style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
            >
              <div
                aria-hidden
                className="h-[46px] shrink-0"
                style={
                  {
                    width: CHROME_ACTIONS_GEOMETRY.clusterWidth,
                    marginLeft: chromeClusterX,
                    WebkitAppRegion: 'no-drag',
                  } as React.CSSProperties
                }
              />
              {!isRail && (
                <div
                  className="ml-auto flex min-h-8 shrink-0 items-center pr-2"
                  style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
                >
                  <SidebarHeaderSearchTrigger />
                  {ownsTopNavScrollableRows && (
                    <>
                      <PeerInboxBell />
                      <TaskListModeToggle hasUnread={inboxUnread} />
                    </>
                  )}
                </div>
              )}
            </div>

            {isRail ? (
              !ownsTopNavScrollableRows && <SidebarTopNav section="rail" />
            ) : (
              <SidebarTopNav section={ownsTopNavScrollableRows ? 'pinned' : 'all'} />
            )}

            <div className="flex flex-1 flex-col overflow-hidden">
              <SectionErrorBoundary
                source="sidebar-upper"
                resetKey={contentErrorResetKey ?? (isRail ? 'rail' : 'full')}
                compact
              >
                <InboxUnreadReporter.Provider value={setInboxUnread}>{upperContent}</InboxUnreadReporter.Provider>
              </SectionErrorBoundary>
            </div>
            {!!pluginSections?.length && !isRail && (!isCollapsed || isPeek) &&
              <PluginUiSidebarSections entries={pluginSections} sessionId={pluginSessionId} />}
          </ConversationSearchProvider>
        ) : (
          <div
            className="flex w-full shrink-0 flex-wrap items-center"
            style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
          >
            <div
              aria-hidden
              className="h-[46px] shrink-0"
              style={
                {
                  width: CHROME_ACTIONS_GEOMETRY.clusterWidth,
                  marginLeft: chromeClusterX,
                  WebkitAppRegion: 'no-drag',
                } as React.CSSProperties
              }
            />
          </div>
        )}

        <UpdateBanner
          isCollapsed={(isCollapsed && !isPeek) || isRail}
          onOpenVersionNotice={onOpenVersionNotice}
        />
        <DatabaseSizeWarningBanner
          isCollapsed={(isCollapsed && !isPeek) || isRail}
          onOpenStorage={onOpenStorage}
        />
        <NativeBuildBanner isCollapsed={(isCollapsed && !isPeek) || isRail} />
        <LocalNetworkBanner isCollapsed={(isCollapsed && !isPeek) || isRail} />

        <UserInfoSection isCollapsed={isRail} onOpenUpdateNotice={onOpenUpdateNotice} />
      </div>

      {!isCollapsed && !isPeek && (
        <div
          className="absolute right-0 top-0 z-raised h-full w-[4px] cursor-col-resize group/handle"
          onPointerDown={(event) => onDragStart?.(event, sidebarRef.current?.getBoundingClientRect().width)}
          onDoubleClick={onResetWidth}
        >
          <div className="absolute right-0 top-0 h-full w-px bg-transparent transition-colors group-hover/handle:bg-sidebar-action-icon" />
        </div>
      )}
    </aside>
  );
}
