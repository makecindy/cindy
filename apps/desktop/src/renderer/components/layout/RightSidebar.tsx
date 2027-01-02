import {
  type CSSProperties,
  forwardRef,
  useEffect,
  useContext,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { RightSidebarShell } from '@/features/right-sidebar/RightSidebarShell';
import { usePaneFill } from '@/layout/panePlacement';
import { SidebarPresentationContext } from '@/layout/sidebarPresentation';
import { usePanelWidth } from '@/layout/paneWidths';
import { CHAT_AREA_MIN_WIDTH } from '@/hooks/useRightSidebarResize';
import { CHROME_ACTIONS_GEOMETRY } from './chromeActionsGeometry';

export interface RightSidebarHandle {
  requestAnimateNextChange: () => void;
}

interface RightSidebarProps {
  isCollapsed: boolean;
  width: number;
  isMac: boolean;
  onCloseSidebar?: () => void;
  onShowSidebar?: () => void;
  onMaximize?: () => void;
  sessionId: string | null;
  workdir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  subagentsAvailable?: boolean;
  isMaximized?: boolean;
  reserveLeftChromeActions?: boolean;
  railChromeActionsHitHole?: boolean;
  onDetachTab?: (tabId: string, targetWindowId?: string) => void;
  panelSide?: 'left' | 'right';
  onAllTabsClosed?: () => void;
  onActiveTabChange?: (tabId: string | null) => void;
}

export const RightSidebar = forwardRef<RightSidebarHandle, RightSidebarProps>(function RightSidebar(
  {
    isCollapsed: requestedCollapsed,
    width,
    isMac,
    onCloseSidebar,
    onShowSidebar,
    onMaximize,
    isMaximized,
    reserveLeftChromeActions = false,
    railChromeActionsHitHole = false,
    sessionId,
    workdir,
    remoteHostId,
    deviceLinkDeviceId,
    subagentsAvailable,
    onDetachTab,
    panelSide,
    onAllTabsClosed,
    onActiveTabChange,
  },
  ref,
) {
  const { t } = useTranslation();
  const presentation = useContext(SidebarPresentationContext);
  const fill = usePaneFill();
  const isCollapsed = presentation?.collapsed ?? requestedCollapsed;
  const instant = presentation?.instant ?? false;
  const skipWidthAnimation = instant || fill;

  const [displayCollapsed, setDisplayCollapsed] = useState(isCollapsed);
  const [animating, setAnimating] = useState(false);
  const [animationWidthSnapshot, setAnimationWidthSnapshot] = useState<
    CSSProperties['width'] | null
  >(null);
  const animateNextRef = useRef(false);
  const asideRef = useRef<HTMLElement | null>(null);
  const engineWidth = usePanelWidth('right-tabs');
  const effectiveWidth = engineWidth ?? width;
  const widthRef = useRef(effectiveWidth);
  widthRef.current = effectiveWidth;

  useImperativeHandle(
    ref,
    () => ({
      requestAnimateNextChange: () => {
        animateNextRef.current = true;
      },
    }),
    [],
  );

  useEffect(() => {
    if (skipWidthAnimation || !animateNextRef.current) {
      animateNextRef.current = false;
      setAnimating(false);
      setAnimationWidthSnapshot(null);
      setDisplayCollapsed(isCollapsed);
      return;
    }
    animateNextRef.current = false;
    const measuredWidth = asideRef.current?.getBoundingClientRect().width ?? 0;
    setAnimationWidthSnapshot(measuredWidth > 0 ? measuredWidth : widthRef.current);
    setAnimating(true);
    const raf = window.requestAnimationFrame(() => setDisplayCollapsed(isCollapsed));
    const timer = window.setTimeout(() => {
      setAnimating(false);
      setAnimationWidthSnapshot(null);
    }, 280);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [isCollapsed, skipWidthAnimation]);

  const fillCell = fill || Boolean(isMaximized);
  const visibleCollapsed = skipWidthAnimation ? isCollapsed : displayCollapsed;
  const visibleAnimating = !skipWidthAnimation && animating;

  const expandedSidebarStyle: CSSProperties | undefined =
    !visibleCollapsed && !fillCell
      ? {
          width: effectiveWidth,
          flexShrink: 1,
          maxWidth: `max(0px, calc(100% - var(--layout-chat-min, ${CHAT_AREA_MIN_WIDTH}px)))`,
        }
      : undefined;
  const contentStyle: CSSProperties | undefined =
    !fillCell && visibleAnimating && animationWidthSnapshot !== null
      ? { width: animationWidthSnapshot }
      : undefined;

  return (
    <aside
      ref={asideRef}
      aria-label={t('rightSidebar.ariaLabel')}
      data-panel-drag-root="right-tabs"
      data-plugin-ui-element="tools"
      data-pane-collapsed={visibleCollapsed ? '' : undefined}
      className={cn(
        'relative flex flex-col bg-content-area',
        visibleAnimating &&
          'transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:duration-0',
        fill
          ? visibleCollapsed
            ? 'h-0 w-0 flex-none'
            : 'h-full w-full flex-1'
          : isMaximized
            ? 'flex-1'
            : 'shrink',
        'min-w-0 max-w-full',
        'overflow-hidden',
        !fill && visibleCollapsed && 'w-0',
      )}
      style={expandedSidebarStyle}
      aria-hidden={isCollapsed || undefined}
      inert={fill && isCollapsed ? true : undefined}
    >
      <div
        className="flex h-full min-h-0 min-w-0 w-full flex-col overflow-hidden"
        style={contentStyle}
      >
        {!isMac && (
          <div
            aria-hidden
            data-testid="right-sidebar-titlebar-spacer"
            className="h-[46px] shrink-0 flex-none border-b border-[var(--border-default)] bg-[var(--panel-bg)]"
            style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
          >
            {panelSide === 'left' && (
              <div
                aria-hidden
                data-testid="right-sidebar-chrome-actions-hit-hole"
                className="h-full shrink-0"
                style={
                  {
                    width: CHROME_ACTIONS_GEOMETRY.clusterWidth,
                    marginLeft: CHROME_ACTIONS_GEOMETRY.defaultLeft,
                    WebkitAppRegion: 'no-drag',
                  } as React.CSSProperties
                }
              />
            )}
          </div>
        )}
        <RightSidebarShell
          sessionId={sessionId}
          workdir={workdir}
          remoteHostId={remoteHostId}
          deviceLinkDeviceId={deviceLinkDeviceId}
          subagentsAvailable={subagentsAvailable}
          shellVisible={!visibleCollapsed}
          showCreationShortcuts
          isMac={isMac}
          unifiedTopbar={isMac}
          onCloseSidebar={onCloseSidebar}
          onShowSidebar={onShowSidebar}
          onMaximize={onMaximize}
          isMaximized={isMaximized}
          reserveLeftChromeActions={reserveLeftChromeActions}
          railChromeActionsHitHole={railChromeActionsHitHole}
          onDetachTab={onDetachTab}
          chromeWindowDrag={false}
          panelSide={panelSide}
          onAllTabsClosed={onAllTabsClosed}
          onActiveTabChange={onActiveTabChange}
        />
      </div>

    </aside>
  );
});
