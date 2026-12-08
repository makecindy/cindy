import { Menu } from 'lucide-react';
import { openPerformanceTrace } from '@/components/performance-trace/PerformanceTrace';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { cn } from '@/lib/utils';
import { activatePrivacyScreenFromUi } from '@/lib/activatePrivacyScreen';
import { checkForUpdateWithToast } from '@/lib/checkForUpdateWithToast';
import { createLogger } from '@/lib/logger';
import { isAwayGuardManualSupportedPlatform } from '../../../shared/awayGuard';

const log = createLogger('MenuButton');
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { dispatchDesktopShortcutCommand } from '@/lib/desktopShortcutCommands';
import { useSharedTaskTasks } from '@/features/device-link/useSharedTaskTasks';
import { SharedTaskEndedNotice } from '@/features/device-link/SharedTaskEndedNotice';

export function MenuButton({ onExitFullscreen }: { onExitFullscreen?: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const settingsShortcut = useAppShortcutDisplay('open-settings');
  const commandPaletteShortcut = useAppShortcutDisplay('command-palette');
  const cheatSheetShortcut = useAppShortcutDisplay('shortcut-cheatsheet');
  const showPrivacyScreenAction = isAwayGuardManualSupportedPlatform(
    window.electronAPI?.platform,
    window.electronAPI?.osRelease,
  );
  useSharedTaskTasks();

  return (
    <><DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        <Tip text={t('titleBar.menu')} side="bottom" controlledOpen={menuOpen ? false : undefined}>
          <button
            data-menu-open={menuOpen ? 'true' : 'false'}
            className={cn(
              'flex items-center justify-center',
              'h-7 w-7 rounded-full',
              'text-titlebar-icon',
              'transition-colors',
              'hover:bg-titlebar-button-hover',
              'data-[menu-open=true]:bg-titlebar-button-hover',
              'focus-visible:outline-none',
            )}
            aria-label={t('titleBar.menu')}
          >
            <Menu size={15} />
          </button>
        </Tip>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {onExitFullscreen && (
          <DropdownMenuItem onSelect={onExitFullscreen}>
            {t('contentHeader.exitFullscreen')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          onSelect={() => {
            log.info('Settings clicked');
            if (`${location.pathname}${location.search}` !== '/settings') {
              navigate('/settings');
            }
          }}
        >
          {t('titleBar.menuItems.settings')}
          {settingsShortcut ? (
            <DropdownMenuShortcut aria-hidden>{settingsShortcut}</DropdownMenuShortcut>
          ) : null}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            dispatchDesktopShortcutCommand({ type: 'open-command-palette', mode: 'all' });
          }}
        >
          {t('settings.shortcuts.items.command-palette.label')}
          {commandPaletteShortcut ? (
            <DropdownMenuShortcut aria-hidden>{commandPaletteShortcut}</DropdownMenuShortcut>
          ) : null}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            dispatchDesktopShortcutCommand({ type: 'open-shortcut-cheatsheet' });
          }}
        >
          {t('settings.shortcuts.items.shortcut-cheatsheet.label')}
          {cheatSheetShortcut ? (
            <DropdownMenuShortcut aria-hidden>{cheatSheetShortcut}</DropdownMenuShortcut>
          ) : null}
        </DropdownMenuItem>
        {showPrivacyScreenAction && (
          <DropdownMenuItem
            onSelect={() => {
              void activatePrivacyScreenFromUi({
                t,
                onOpenSettings: () => {
                  if (`${location.pathname}${location.search}` !== '/settings') {
                    navigate('/settings');
                  }
                },
              });
            }}
          >
            {t('awayGuard.quickAction.label')}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            void window.electronAPI.resourceUsageWindow
              .open()
              .catch((err: unknown) => {
                log.error('Failed to open resource usage window', err);
              });
          }}
        >
          {t('titleBar.menuItems.resourceUsage')}
        </DropdownMenuItem>
        {!isSecondaryWindow() && <DropdownMenuItem onSelect={openPerformanceTrace}>
          {t('performanceTrace.title')}
        </DropdownMenuItem>}
        <DropdownMenuItem
          onSelect={() => {
            log.info('Help clicked');
            navigate('/settings?tab=help');
          }}
        >
          {t('titleBar.menuItems.help')}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            log.info('Issues clicked');
            navigate('/issues');
          }}
        >
          {t('titleBar.menuItems.issues')}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => { void checkForUpdateWithToast(t); }}
        >
          {t('titleBar.menuItems.checkForUpdates')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <SharedTaskEndedNotice onReturnToTasks={() => navigate('/')} />
    </>
  );
}
