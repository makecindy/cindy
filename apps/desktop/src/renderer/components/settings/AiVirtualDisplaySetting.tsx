import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AiVirtualDisplayStatus } from '@cindy/device-link';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { remoteControlSettings } from './RemoteControlSection.settings-search';

export function AiVirtualDisplaySetting() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<AiVirtualDisplayStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const mounted = useRef(true);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const inFlight = useRef(false);
  const pendingRefresh = useRef(false);
  const tRef = useRef(t);
  tRef.current = t;

  const refresh = useCallback(async () => {
    const api = window.electronAPI?.aiVirtualDisplay;
    if (!api) return;
    if (inFlight.current) {
      pendingRefresh.current = true;
      return;
    }
    inFlight.current = true;
    try {
      const next = await api.status();
      if (mounted.current) {
        setStatus(next);
        setErrorMessage(null);
      }
    } catch {
      if (mounted.current) {
        setErrorMessage(tRef.current('aiVirtualDisplay.errorGeneric'));
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setLoading(false);
      if (pendingRefresh.current && mounted.current) {
        pendingRefresh.current = false;
        void refresh();
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const api = window.electronAPI?.aiVirtualDisplay;
    if (!api) {
      setLoading(false);
      return;
    }
    void refresh();
    const unsubscribe = api.onChanged((next) => {
      if (mounted.current) {
        setStatus(next);
        setErrorMessage(null);
      }
    });
    const refreshOnForeground = () => {
      if (document.visibilityState === 'hidden' || busyRef.current) return;
      void refresh();
    };
    window.addEventListener('focus', refreshOnForeground);
    document.addEventListener('visibilitychange', refreshOnForeground);
    return () => {
      mounted.current = false;
      unsubscribe();
      window.removeEventListener('focus', refreshOnForeground);
      document.removeEventListener('visibilitychange', refreshOnForeground);
    };
  }, [refresh]);

  if (!window.electronAPI?.aiVirtualDisplay) return null;

  const isActive = status?.active === true && status.display !== null;
  const isSupported = status?.supported === true;
  const isWindowsUnsupported = status?.backend === 'windows-unsupported';
  const isLinuxMissingDeps =
    status?.platform === 'linux' && status?.unsupportedCode === 'VIRTUAL_DISPLAY_DEPENDENCY_MISSING';

  const handleToggle = async () => {
    const api = window.electronAPI?.aiVirtualDisplay;
    if (!api || busy) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const res = isActive ? await api.destroy() : await api.create();
      if (mounted.current) setStatus(res.status);
    } catch (err) {
      const detail = extractIpcError(err)?.message ?? '';
      if (mounted.current) {
        if (detail.includes('VIRTUAL_DISPLAY_DEPENDENCY_MISSING')) {
          setErrorMessage(t('aiVirtualDisplay.linuxDependencyHint'));
        } else if (detail.includes('VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM')) {
          setErrorMessage(t('aiVirtualDisplay.windowsHint'));
        } else {
          setErrorMessage(t('aiVirtualDisplay.errorGeneric'));
        }
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const handleRouteBrowser = async () => {
    const api = window.electronAPI?.aiVirtualDisplay;
    if (!api || busy || !isActive) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const res = await api.routeWindow({ target: 'browser' });
      if (res.moved) {
        toast.success(t('aiVirtualDisplay.routeBrowserSuccess'));
      } else if (res.x11Display) {
        toast.success(t('aiVirtualDisplay.routeBrowserXvfbHint', { display: res.x11Display }));
      } else {
        setErrorMessage(t('aiVirtualDisplay.routeBrowserMissing'));
      }
    } catch (err) {
      const detail = extractIpcError(err)?.message ?? '';
      if (mounted.current) {
        if (detail.includes('VIRTUAL_DISPLAY_WINDOW_NOT_FOUND')) {
          setErrorMessage(t('aiVirtualDisplay.routeBrowserMissing'));
        } else if (detail.includes('VIRTUAL_DISPLAY_PERMISSION_REQUIRED')) {
          setErrorMessage(t('aiVirtualDisplay.permissionRequired'));
        } else {
          setErrorMessage(t('aiVirtualDisplay.errorGeneric'));
        }
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const badgeTone = isActive ? 'accent' : isSupported ? 'neutral' : 'outline';
  const badgeLabel = isActive
    ? t('aiVirtualDisplay.statusRunning')
    : isSupported
      ? t('aiVirtualDisplay.statusIdle')
      : t('aiVirtualDisplay.statusUnsupported');

  return (
    <section
      id={remoteControlSettings.aiVirtualDisplay.targetId}
      data-setting-id={remoteControlSettings.aiVirtualDisplay.id}
      aria-label={t('aiVirtualDisplay.title')}
      className="flex flex-col gap-3 rounded-lg bg-[var(--settings-input-bg)] p-3"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-13 font-medium text-[var(--text-primary)]">
              {t('aiVirtualDisplay.title')}
            </p>
            {loading ? (
              <Spinner size={12} />
            ) : (
              <Badge tone={badgeTone} size="xs">
                {badgeLabel}
              </Badge>
            )}
          </div>
          <p className="text-12 text-[var(--text-tertiary)]">
            {t('aiVirtualDisplay.description')}
          </p>
          {status ? (
            <p className="text-11 text-[var(--text-tertiary)]">
              {t(`aiVirtualDisplay.backend.${status.backend}`)}
              {isActive && status.display
                ? ` · ${t('aiVirtualDisplay.metaGeometry', {
                    width: status.display.geometry.width,
                    height: status.display.geometry.height,
                    id: status.display.displayId,
                  })}`
                : ''}
              {isActive && status.display?.x11Display
                ? ` · ${t('aiVirtualDisplay.metaX11', { display: status.display.x11Display })}`
                : ''}
            </p>
          ) : null}
          {isWindowsUnsupported ? (
            <p className="text-12 text-[var(--text-tertiary)]">
              {t('aiVirtualDisplay.windowsHint')}
            </p>
          ) : null}
          {isLinuxMissingDeps ? (
            <p className="text-12 text-[var(--text-tertiary)]">
              {t('aiVirtualDisplay.linuxDependencyHint')}
            </p>
          ) : null}
          {errorMessage ? (
            <p role="alert" className="text-12 text-[var(--error-fg)]">
              {errorMessage}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {isActive && status?.capabilities.routeBrowser ? (
            <Button
              size="sm"
              variant="secondary"
              data-settings-search-action="Move the Agent browser onto the AI virtual display"
              disabled={busy}
              onClick={() => void handleRouteBrowser()}
            >
              {t('aiVirtualDisplay.routeBrowser')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant={isActive ? 'secondary' : 'primary'}
            data-settings-search-action="Start or stop the persistent AI virtual display on this computer"
            disabled={loading || busy || (!isActive && !isSupported)}
            onClick={() => void handleToggle()}
          >
            {isActive ? t('aiVirtualDisplay.stop') : t('aiVirtualDisplay.start')}
          </Button>
        </div>
      </div>
    </section>
  );
}
