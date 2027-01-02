import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { SettingsRow } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { RemoteDesktopPermissions } from './RemoteDesktopPermissions';
import { remoteControlSettings } from './RemoteControlSection.settings-search';
import { useRemoteDesktopSetting } from './useRemoteDesktopSetting';

export function RemoteDesktopSetting() {
  const { t } = useTranslation();
  const hintId = useId();
  const {
    supported,
    isWindows,
    enabled,
    busy,
    error,
    checkFailed,
    standbyHintKey,
    daemonSession,
    disconnectFailed,
    windowsSupport,
    persistentApproval,
    serviceFailure,
    serviceErrorDetail,
    removeService,
    retryRemovalOnly,
    canAuthorize,
    refresh,
    changeEnabled,
    configureService,
    endSession,
  } = useRemoteDesktopSetting();
  if (!supported) return null;
  return (
    <section
      aria-label={t('remoteDesktop.allow')}
      className="flex flex-col gap-3 rounded-lg bg-[var(--settings-input-bg)] p-3"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="flex flex-col gap-1">
          <p className="text-13 font-medium text-[var(--text-primary)]">
            {t('remoteDesktop.allow')}
          </p>
          <p className="text-12 text-[var(--text-tertiary)]">{t('remoteDesktop.allowHint')}</p>
          {standbyHintKey && (
            <p id={hintId} className="text-12 text-[var(--text-secondary)]">{t(standbyHintKey)}</p>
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
            onClick={refresh}
          >
            {t('remoteDesktop.retry')}
          </Button>
        ) : (
          <Switch
            data-setting-id={remoteControlSettings.devices.id}
            aria-label={t('remoteDesktop.allow')}
            aria-describedby={standbyHintKey ? hintId : undefined}
            disabled={busy}
            checked={enabled}
            onCheckedChange={changeEnabled}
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
              onClick={endSession}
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
      {(enabled || removeService || serviceFailure === 'verifyRemoval') && windowsSupport && (
        <div className="flex items-center justify-between gap-4 border-t border-[var(--border-default)] pt-3">
          <div className="flex flex-col gap-1">
            <p className="text-13 font-medium text-[var(--text-primary)]">
              {t('remoteDesktop.windowsTitle')}
            </p>
            {!retryRemovalOnly && (
              <p role="status" className="text-12 text-[var(--text-tertiary)]">
                {t(!enabled && windowsSupport === 'ready'
                  ? 'remoteDesktop.windowsRegistered'
                  : persistentApproval && windowsSupport === 'ready'
                    ? 'remoteDesktop.windowsPersistentReady'
                    : `remoteDesktop.windows${windowsSupport}`)}
              </p>
            )}
            {canAuthorize && (
              <p className="text-12 text-[var(--text-tertiary)]">
                {t(persistentApproval ? 'remoteDesktop.windowsPersistentHint' : 'remoteDesktop.windowsSessionHint')}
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
                onClick={refresh}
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
