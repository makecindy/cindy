import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity } from 'lucide-react';

import { ResourceUsageBody } from '@/features/right-sidebar/plugins/resource-usage/ResourceUsageBody';
import type { ResourceUsageState } from '@/features/right-sidebar/plugins/resource-usage';
import type { TabKindHostContext } from '@/features/right-sidebar/types';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { ThemeProvider } from '@/hooks/useTheme';
import { FontSettingsProvider } from '@/hooks/useFontSettings';
import { WallpaperSettingsProvider } from '@/hooks/useWallpaperSettings';
import { LocaleProvider, useLocale } from '@/hooks/useLocale';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { ToastContainer } from '@/components/ui/toast';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { useMacFullscreen } from '@/hooks/useMacFullscreen';
import { createLogger } from '@/lib/logger';

const log = createLogger('ResourceUsageWindowLayout');

const STUB_CTX: TabKindHostContext = {
  tabId: 'resource-usage-window',
  sessionId: '',
  workdir: '',
  remoteHostId: null,
  deviceLinkDeviceId: null,
  patchState: () => {},
  onVisibilityChange: () => {},
  setCloseInterceptor: () => () => {},
};

const EMPTY_STATE: ResourceUsageState = {};

export function ResourceUsageWindowLayout() {
  const { t } = useTranslation();
  const { setDisplayLocale } = useLocale();
  const { isMac, isFullscreen } = useMacFullscreen();
  const presentationReadySentRef = useRef(false);
  const presentationReadyInFlightRef = useRef(false);
  const presentationReadyAttemptRef = useRef(0);
  const presentationReadyRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const presentationReadyDisposedRef = useRef(false);
  const [samplingActive, setSamplingActive] = useState(
    window.electronAPI.platform !== 'win32',
  );
  const [windowChromeRevision, setWindowChromeRevision] = useState(0);

  useEffect(() => {
    presentationReadyDisposedRef.current = false;
    const offSamplingActive = window.electronAPI.resourceUsageWindow.onSamplingActiveChanged(
      (active) => {
        setSamplingActive(active);
        if (active) return;
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        setWindowChromeRevision((revision) => revision + 1);
      },
    );
    const offLocaleChanged = window.electronAPI.resourceUsageWindow.onLocaleChanged(setDisplayLocale);
    void window.electronAPI.resourceUsageWindow.rendererReady().catch((err) => {
      log.warn('report renderer ready failed', err);
    });
    return () => {
      presentationReadyDisposedRef.current = true;
      offSamplingActive();
      offLocaleChanged();
      if (presentationReadyRetryRef.current) {
        clearTimeout(presentationReadyRetryRef.current);
        presentationReadyRetryRef.current = null;
      }
    };
  }, [setDisplayLocale]);

  const handleFirstSample = useCallback(() => {
    if (
      presentationReadySentRef.current ||
      presentationReadyInFlightRef.current ||
      presentationReadyRetryRef.current
    )
      return;

    const report = (): void => {
      presentationReadyInFlightRef.current = true;
      presentationReadyAttemptRef.current += 1;
      void window.electronAPI.resourceUsageWindow
        .presentationReady()
        .then(() => {
          presentationReadyInFlightRef.current = false;
          presentationReadySentRef.current = true;
        })
        .catch((err) => {
          presentationReadyInFlightRef.current = false;
          log.warn('report presentation ready failed', err);
          if (
            presentationReadyDisposedRef.current ||
            presentationReadyAttemptRef.current >= 3
          )
            return;
          presentationReadyRetryRef.current = setTimeout(() => {
            presentationReadyRetryRef.current = null;
            report();
          }, 500);
        });
    };

    report();
  }, []);

  const closeWindow = useCallback(() => {
    void window.electronAPI.resourceUsageWindow.close().catch((err) => {
      log.warn('close window failed', err);
    });
  }, []);

  useAppShortcut('close-tab-or-window', () => {
    closeWindow();
    return true;
  });

  return (
    <div className="flex h-screen flex-col bg-content-area text-foreground">
      <div
        className="relative flex h-[46px] shrink-0 items-center border-b border-[var(--border-default)] bg-[var(--panel-bg)]"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        <div
          data-testid="resource-window-title-spacer"
          className={isMac && !isFullscreen ? 'w-20 shrink-0' : 'w-3 shrink-0'}
        />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Activity size={14} className="shrink-0 text-[var(--text-tertiary)]" />
          <span className="truncate text-13 text-[var(--text-secondary)]">
            {t('titleBar.menuItems.resourceUsage')}
          </span>
        </div>
        {!isMac && (
          <div
            className="flex h-full shrink-0 items-center"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            <WindowControls key={windowChromeRevision} onClose={closeWindow} />
          </div>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--panel-bg)]">
        <ResourceUsageBody
          state={EMPTY_STATE}
          ctx={STUB_CTX}
          active={samplingActive}
          shellVisible={samplingActive}
          onFirstSample={handleFirstSample}
        />
      </div>
    </div>
  );
}

export function ResourceUsageWindowRoot() {
  return (
    <ThemeProvider>
      <FontSettingsProvider>
        <LocaleProvider>
          <WallpaperSettingsProvider desktopBackground={false}>
            <ConfirmDialogProvider>
              <ResourceUsageWindowLayout />
              <ToastContainer />
            </ConfirmDialogProvider>
          </WallpaperSettingsProvider>
        </LocaleProvider>
      </FontSettingsProvider>
    </ThemeProvider>
  );
}
