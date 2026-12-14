import { ArrowLeft, ArrowRight, PanelLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { MenuButton } from '@/components/title-bar/MenuButton';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { Tip } from '@/components/ui/tooltip';
import { useMacFullscreen } from '@/hooks/useMacFullscreen';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import type { SessionBrowseNavigation } from '@/features/cc-agent/useSessionBrowseHistory';
import { cn } from '@/lib/utils';

import type { SidebarPeekTriggerProps } from '@/hooks/useSidebarPeek';
import { useSidebarIconMotion } from '@/components/sidebar/sidebarIconMotion';
import { CHROME_ACTIONS_GEOMETRY } from './chromeActionsGeometry';

interface ChromeActionsProps {
  isSidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  browseHistory: SessionBrowseNavigation;
  peekTriggerProps?: SidebarPeekTriggerProps;
}

export function ChromeActions({
  isSidebarCollapsed,
  onToggleSidebar,
  browseHistory,
  peekTriggerProps,
}: ChromeActionsProps) {
  const { t } = useTranslation();
  const { isMac, isFullscreen } = useMacFullscreen();
  useSidebarIconMotion();

  const x =
    isMac && !isFullscreen
      ? CHROME_ACTIONS_GEOMETRY.macTrafficLightLeft
      : CHROME_ACTIONS_GEOMETRY.defaultLeft;
  const sidebarToggleLabel = t(
    isSidebarCollapsed ? 'contentHeader.expandSidebar' : 'contentHeader.collapseSidebar',
  );
  const sidebarToggleShortcut = useAppShortcutDisplay('toggle-sidebar');

  return (
    <div
      className="absolute top-0 z-page-float flex h-[46px] items-center gap-1"
      data-plugin-ui-element="header"
      data-sidebar-icon-motion=""
      style={
        {
          left: x,
          transition: 'left var(--motion-base) var(--motion-ease-move)',
          WebkitAppRegion: 'no-drag',
        } as React.CSSProperties
      }
    >
      <Tip text={sidebarToggleLabel} shortcut={sidebarToggleShortcut} side="bottom">
        <button
          {...peekTriggerProps}
          className={cn(
            'flex items-center justify-center',
            'h-7 w-7 rounded-full',
            'text-titlebar-icon',
            'transition-colors',
            'hover:bg-titlebar-button-hover',
          )}
          onClick={onToggleSidebar}
          aria-label={sidebarToggleLabel}
          aria-expanded={!isSidebarCollapsed}
        >
          <PanelLeft size={15} />
        </button>
      </Tip>
      <MenuButton
        onExitFullscreen={
          isMac && isFullscreen ? () => window.electronAPI?.windowExitFullscreen() : undefined
        }
      />
      <SessionHistoryButtons {...browseHistory} />
    </div>
  );
}

export function SessionHistoryButtons({
  canBack,
  canForward,
  goBack,
  goForward,
}: SessionBrowseNavigation): React.ReactElement {
  const { t } = useTranslation();
  const backShortcut = useAppShortcutDisplay('session-history-back');
  const forwardShortcut = useAppShortcutDisplay('session-history-forward');

  return (
    <>
      <ChromeIconButton
        className="disabled:opacity-40"
        disabled={!canBack}
        onClick={goBack}
        tooltip={t('titleBar.historyBack')}
        tooltipShortcut={backShortcut}
        disabledTooltip={t('titleBar.historyBackUnavailable')}
        tooltipSide="bottom"
        aria-label={t('titleBar.historyBack')}
      >
        <ArrowLeft size={15} />
      </ChromeIconButton>
      <ChromeIconButton
        className="disabled:opacity-40"
        disabled={!canForward}
        onClick={goForward}
        tooltip={t('titleBar.historyForward')}
        tooltipShortcut={forwardShortcut}
        disabledTooltip={t('titleBar.historyForwardUnavailable')}
        tooltipSide="bottom"
        aria-label={t('titleBar.historyForward')}
      >
        <ArrowRight size={15} />
      </ChromeIconButton>
    </>
  );
}
