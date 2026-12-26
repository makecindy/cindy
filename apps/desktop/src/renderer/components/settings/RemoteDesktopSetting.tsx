import { startVisibleInterval } from '@/hooks/useWindowVisible';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DesktopLocalState, WindowsDesktopSupport } from '../../../shared/remoteDesktop';
import { Button } from '@/components/ui/button';
import { SettingsRow } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { extractIpcError } from '../../utils/ipcError';
import { RemoteDesktopPermissions } from './RemoteDesktopPermissions';
import { remoteControlSettings } from './RemoteControlSection.settings-search';

const SETUP_DETAIL = /^[a-z-]+(?:\/[a-z-]+)? -?\d+$/;

export function RemoteDesktopSetting() {
  const { t } = useTranslation();
  const [windowsSupport, setWindowsSupport] = useState<WindowsDesktopSupport>();
  const [serviceFailure, setServiceFailure] = useState<'enable' | 'remove' | 'verifyRemoval'>();
  const [checkFailed, setCheckFailed] = useState(false);
  const [serviceErrorDetail, setServiceErrorDetail] = useState<string>();
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [background, setBackground] = useState(false);
  const [daemonSession, setDaemonSession] = useState<DesktopLocalState['daemonSession']>();
  const [disconnectFailed, setDisconnectFailed] = useState(false);
  const revision = useRef(0);
  const changing = useRef(false);
  const refreshStatus = useRef<() => void>(undefined);
  const isWindows = window.electronAPI?.platform === 'win32';
  useEffect(() => {
    const api = window.electronAPI?.remoteDesktop;
    if (!api) return;
    let reading: number | undefined;
    const refresh = () => {
      const current = revision.current;
      if (reading === current || changing.current) return;
      reading = current;
      void api
        .state(true)
        .then((state) => {
          if (current === revision.current) {
            setCheckFailed(false);
            setEnabled(state.enabled);
            setServiceFailure((previous) => {
              if (!state.enabled) return undefined;
              if (previous === 'enable' && state.windowsSupport === 'ready') return undefined;
              if (previous === 'verifyRemoval' && state.windowsSupport === 'missing') return undefined;
              return previous;
            });
            setWindowsSupport(state.windowsSupport);
            setDaemonSession(state.daemonSession);
            setBackground(state.backgroundService === true);
            if (!state.daemonSession) setDisconnectFailed(false);
          }
        })
        .catch(() => {
          if (current !== revision.current) return;
          setCheckFailed(true);
          if (isWindows) setWindowsSupport('unavailable');
        })
        .finally(() => {
          if (reading === current) reading = undefined;
        });
    };
    refreshStatus.current = refresh;
    const stopPolling = startVisibleInterval(refresh, 2000, { immediate: true, triggerOnResume: true });
    return () => {
      revision.current++;
      refreshStatus.current = undefined;
      stopPolling();
    };
  }, [isWindows]);
  if (!window.electronAPI?.remoteDesktop) return null;
  const inactive = windowsSupport === 'stopped' || windowsSupport === 'mismatch' || windowsSupport === 'refused';
  const removeService = inactive || windowsSupport === 'ready' || serviceFailure === 'remove';
  const retryRemovalOnly = serviceFailure === 'remove' && !inactive;
  const canAuthorize = !retryRemovalOnly &&
    (inactive || windowsSupport === 'missing' || windowsSupport === 'installRequired');
  const configureService = (removing: boolean) => {
    if (changing.current) return;
    const current = ++revision.current;
    changing.current = true;
    setBusy(true);
    setServiceFailure(undefined);
    setServiceErrorDetail(undefined);
    void window.electronAPI.remoteDesktop
      .windowsSupport(!removing)
      .then(async () => {
        if (revision.current !== current) return;
        const state = await window.electronAPI.remoteDesktop.state(true).catch(() => undefined);
        if (revision.current !== current) return;
        setWindowsSupport(state?.windowsSupport ?? 'unavailable');
        if (state?.windowsSupport !== (removing ? 'missing' : 'ready'))
          setServiceFailure(removing ? 'verifyRemoval' : 'enable');
      })
      .catch((err: unknown) => {
        if (revision.current !== current) return;
        const message = extractIpcError(err)?.message;
        setServiceErrorDetail(
          message && SETUP_DETAIL.test(message) ? message : undefined,
        );
        setServiceFailure(removing ? 'remove' : 'enable');
      })
      .finally(() => {
        changing.current = false;
        setBusy(false);
      });
  };
  return (
    <section
      id={remoteControlSettings.desktop.targetId}
      aria-label={t('remoteDesktop.allow')}
      className="flex flex-col gap-3 rounded-lg bg-[var(--settings-input-bg)] p-3"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="flex flex-col gap-1">
          <p className="text-13 font-medium text-[var(--text-primary)]">
            {t('remoteDesktop.allow')}
          </p>
          <p className="text-12 text-[var(--text-tertiary)]">{t('remoteDesktop.allowHint')}</p>
          {enabled && background && (
            <p className="text-12 text-[var(--text-secondary)]">{t('remoteDesktop.backgroundService')}</p>
          )}
          {(error || (checkFailed && (!isWindows || !enabled))) && (
            <p role="alert" className="text-12 text-[var(--settings-error-text)]">
              {t(isWindows ? 'remoteDesktop.windowsSettingsError' : 'remoteDesktop.permissionHint')}
            </p>
          )}
        </div>
        {isWindows && checkFailed && !enabled ? (
          <Button
            data-settings-search-action="Retry reading the Windows remote desktop setting"
            onClick={() => refreshStatus.current?.()}
          >
            {t('remoteDesktop.retry')}
          </Button>
        ) : (
          <Switch
            data-setting-id={remoteControlSettings.desktop.id}
            aria-label={t('remoteDesktop.allow')}
            disabled={busy}
            checked={enabled}
            onCheckedChange={(next) => {
              const current = ++revision.current;
              changing.current = true;
              setBusy(true);
              setError(false);
              void window.electronAPI.remoteDesktop
                .enable(next)
                .finally(() => {
                  changing.current = false;
                  setBusy(false);
                })
                .then(() => {
                  if (revision.current !== current) return;
                  setEnabled(next);
                  setServiceFailure(undefined);
                  setCheckFailed(false);
                  if (!next) setWindowsSupport(undefined);
                  else if (isWindows) refreshStatus.current?.();
                })
                .catch(() => setError(true));
            }}
          />
        )}
      </div>
      {daemonSession && (
        <SettingsRow
          title={t(daemonSession === 'controlling' ? 'remoteDesktop.beingControlled' : 'remoteDesktop.beingViewed')}
          hint={disconnectFailed ? <span role="alert">{t('remoteDesktop.viewer.disconnectFailed')}</span> : undefined}
          trailing={
            <Button
              variant="secondary"
              disabled={busy}
              data-settings-search-action="Disconnect the active remote desktop session without changing settings"
              onClick={() => {
                if (changing.current) return;
                const current = ++revision.current;
                changing.current = true;
                setBusy(true);
                setDisconnectFailed(false);
                void window.electronAPI.remoteDesktop.stop()
                  .catch(() => {
                    if (revision.current === current) setDisconnectFailed(true);
                  })
                  .finally(() => {
                    if (revision.current !== current) return;
                    changing.current = false;
                    setBusy(false);
                    refreshStatus.current?.();
                  });
              }}
            >
              {t('remoteDesktop.disconnect')}
            </Button>
          }
        />
      )}
      {enabled && isWindows && !windowsSupport && (
        <p role="status" className="text-12 text-[var(--text-secondary)]">
          {t('remoteDesktop.permissionChecking')}
        </p>
      )}
      {enabled && windowsSupport && (
        <div className="flex items-center justify-between gap-4 border-t border-[var(--border-default)] pt-3">
          <div className="flex flex-col gap-1">
            <p className="text-13 font-medium text-[var(--text-primary)]">
              {t('remoteDesktop.windowsTitle')}
            </p>
            {!retryRemovalOnly && (
              <p role="status" className="text-12 text-[var(--text-tertiary)]">
                {t(`remoteDesktop.windows${windowsSupport}`)}
              </p>
            )}
            {canAuthorize && (
              <p className="text-12 text-[var(--text-tertiary)]">
                {t('remoteDesktop.windowsSessionHint')}
              </p>
            )}
            {serviceFailure && (
              <p role="alert" className="text-12 text-[var(--settings-error-text)]">
                {t(serviceFailure === 'enable' ? 'remoteDesktop.windowsError' : 'remoteDesktop.windowsRemovalError')}
                {serviceErrorDetail && (
                  <span className="text-[var(--text-tertiary)]">
                    {' '}
                    {t('remoteDesktop.windowsErrorDetail', { code: serviceErrorDetail })}
                  </span>
                )}
              </p>
            )}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            {canAuthorize && (
              <Button
                data-settings-search-action="Authorize Windows lock-screen control on this device"
                disabled={busy}
                onClick={() => configureService(false)}
              >
                {t('remoteDesktop.windowsEnable')}
              </Button>
            )}
            {removeService && (
              <Button
                data-settings-search-action="Remove the Windows lock-screen service on this device"
                disabled={busy}
                onClick={() => configureService(true)}
              >
                {t('remoteDesktop.windowsDisable')}
              </Button>
            )}
            {!canAuthorize && !removeService && (
              <Button
                data-settings-search-action="Check Windows lock-screen control on this device"
                disabled={busy}
                onClick={() => refreshStatus.current?.()}
              >
                {t('remoteDesktop.recheckPermissions')}
              </Button>
            )}
          </div>
        </div>
      )}
      {enabled && !isWindows && !windowsSupport && <RemoteDesktopPermissions />}
    </section>
  );
}
