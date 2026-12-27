import { usePaneAtWindowLeft, usePaneAtWindowTop } from '@/layout/panePlacement';
import { DockedSidebarChromeSpacer } from './DockedSidebarChromeSpacer';
import { createContext, useContext, type ReactNode } from 'react';

import { useFeatureContentHeader } from '@/features/feature-context';
import { useMacFullscreen } from '@/hooks/useMacFullscreen';
import { cn } from '@/lib/utils';
import {
  CHROME_ACTIONS_GEOMETRY,
  CHROME_ACTIONS_MAC_RIGHT_EDGE,
  chromeActionsHitHoleWidth,
} from './chromeActionsGeometry';
import { WINDOW_DRAG_STYLE } from './windowDrag';

export const CONTENT_HEADER_HEIGHT_PX = 46;

const ContentHeaderHiddenContext = createContext(false);

export function useIsContentHeaderHidden(): boolean {
  return useContext(ContentHeaderHiddenContext);
}

const WIN_CONTROLS_WIDTH = 138;

const MAC_RIGHT_TOGGLE_WIDTH = 36;

export function useContentHeaderHidden(args: {
  sidebarVisible: boolean;
  rightSidebarAvailable: boolean;
}): boolean {
  const { isMac } = useMacFullscreen();
  const headerContent = useFeatureContentHeader();
  return isMac && args.sidebarVisible && headerContent == null && !args.rightSidebarAvailable;
}

interface ContentHeaderProps {
  sidebarVisible: boolean;
  showCollapsedActions: boolean;
  isSidebarRail: boolean;
  sidebarWidth?: number;
  rightSidebarAvailable: boolean;
  hidden: boolean;
  reserveDragBand?: boolean;
  trailing?: ReactNode;
}

export function ContentHeader({
  sidebarVisible,
  showCollapsedActions,
  isSidebarRail,
  sidebarWidth,
  rightSidebarAvailable,
  hidden,
  reserveDragBand,
  trailing,
}: ContentHeaderProps) {
  const { isMac, isFullscreen } = useMacFullscreen();
  const headerContent = useFeatureContentHeader();

  const atLeft = usePaneAtWindowLeft();
  const atTop = usePaneAtWindowTop();
  const needsTrafficLightInset = isMac && !isFullscreen && !sidebarVisible;
  const chromeActionsHitHole =
    isMac && !isFullscreen && (isSidebarRail || sidebarVisible)
      ? chromeActionsHitHoleWidth(
          isSidebarRail
            ? CHROME_ACTIONS_GEOMETRY.macTrafficLightLeft
            : (sidebarWidth ?? CHROME_ACTIONS_MAC_RIGHT_EDGE),
        )
      : 0;

  const isInvisibleChrome = !sidebarVisible && !showCollapsedActions;

  if (hidden) {
    if (reserveDragBand) {
      if (isFullscreen) return null;
      return (
        <div
          aria-hidden="true"
          data-testid="content-header-drag-band"
          className="shrink-0"
          style={{
            height: CONTENT_HEADER_HEIGHT_PX,
            marginLeft: atLeft && atTop ? 'var(--docked-sidebar-chrome-overlap, 0px)' : undefined,
            ...WINDOW_DRAG_STYLE,
          }}
        />
      );
    }
    return atLeft && atTop ? (
      <div aria-hidden className="shrink-0" style={{
        height: `calc(${CONTENT_HEADER_HEIGHT_PX}px * sign(var(--docked-sidebar-chrome-overlap, 0px)))`,
      }} />
    ) : null;
  }

  return (
    <header
      data-plugin-ui-element="header"
      className={cn(
        'group/content-header relative flex h-[46px] w-full shrink-0 items-center select-none',
        !isInvisibleChrome && 'border-b border-titlebar-border',
        'transition-[padding] duration-[var(--motion-base)] ease-[var(--motion-ease-move)]',
        needsTrafficLightInset ? 'pl-[78px]' : 'pl-2',
      )}
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
    >
      {sidebarVisible && <DockedSidebarChromeSpacer />}
      {chromeActionsHitHole > 0 && (
        <div
          aria-hidden
          data-testid="content-header-rail-chrome-actions-hit-hole"
          className="absolute left-0 top-0 h-full"
          style={
            {
              width: chromeActionsHitHole,
              WebkitAppRegion: 'no-drag',
            } as React.CSSProperties
          }
        />
      )}
      <div
        aria-hidden
        className="h-full shrink-0 overflow-hidden transition-[max-width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)]"
        style={
          {
            WebkitAppRegion: 'no-drag',
            width: CHROME_ACTIONS_GEOMETRY.clusterWidth + 8,
            maxWidth: showCollapsedActions ? CHROME_ACTIONS_GEOMETRY.clusterWidth + 8 : 0,
          } as React.CSSProperties
        }
      />

      <div className="flex h-full min-w-0 flex-1 items-center">{headerContent}</div>

      {trailing}

      {isMac ? (
        rightSidebarAvailable && (
          <div aria-hidden className="h-full shrink-0" style={{ width: MAC_RIGHT_TOGGLE_WIDTH }} />
        )
      ) : (
        <div
          aria-hidden
          className="h-full shrink-0 group-has-[[data-titlebar-prs]]/content-header:max-w-[6.5rem]"
          style={{ width: WIN_CONTROLS_WIDTH }}
        />
      )}
    </header>
  );
}

export function ContentHeaderSlot({
  sidebarVisible,
  showCollapsedActions,
  isSidebarRail,
  sidebarWidth,
  rightSidebarAvailable,
  reserveDragBand,
  trailing,
  children,
}: Omit<ContentHeaderProps, 'hidden'> & { children: ReactNode }) {
  const hidden = useContentHeaderHidden({ sidebarVisible, rightSidebarAvailable }) && !trailing;
  return (
    <>
      <ContentHeader
        sidebarVisible={sidebarVisible}
        showCollapsedActions={showCollapsedActions}
        isSidebarRail={isSidebarRail}
        sidebarWidth={sidebarWidth}
        rightSidebarAvailable={rightSidebarAvailable}
        reserveDragBand={reserveDragBand}
        hidden={hidden}
        trailing={trailing}
      />
      <div
        style={{
          display: 'contents',
          ['--content-header-h' as string]: hidden ? '0px' : `${CONTENT_HEADER_HEIGHT_PX}px`,
        }}
      >
        <ContentHeaderHiddenContext.Provider value={hidden}>
          {children}
        </ContentHeaderHiddenContext.Provider>
      </div>
    </>
  );
}
