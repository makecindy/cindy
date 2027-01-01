import { Check, ChevronRight, FolderOpen, MousePointer2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { DesktopPermission } from '@cindy/device-link';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import accessibilityIcon from '@/assets/system-settings/accessibility-icon.webp';
import screenRecordingIcon from '@/assets/system-settings/screen-recording-icon.png';
import remoteDesktopIcon from '@/assets/system-settings/remote-desktop.png';
import { usesMacProtectionOverride } from '../../../shared/macControlPermission';
import {
  DESKTOP_PERMISSIONS,
  useRemoteDesktopPermissions,
  type RemoteDesktopPermissionsController,
} from './useRemoteDesktopPermissions';

export function RemoteDesktopPermissions() {
  return <RemoteDesktopPermissionsPanel controller={useRemoteDesktopPermissions()} />;
}

export function RemoteDesktopPermissionsPanel({
  controller,
  embedded = false,
}: {
  controller: RemoteDesktopPermissionsController;
  embedded?: boolean;
}) {
  const { t } = useTranslation();
  const { status, notRequired, missing, pending, opened, error, open, revealApp, recheck } = controller;
  if (notRequired) return null;

  const modern = usesMacProtectionOverride(
    window.electronAPI.platform,
    status?.macSystemVersion ?? window.electronAPI.osRelease,
  );
  const kde = window.electronAPI.platform === 'linux';
  const bundle = status?.appBundlePath;
  const service = status?.permissionAppName;
  const app = service ?? window.electronAPI.macPermissionAppName ?? 'Cindy';
  const icon =
    status?.permissionAppIcon ??
    (service && service !== 'CindyRemoteDaemon' ? remoteDesktopIcon : undefined);
  const active = opened && missing.includes(opened) ? opened : missing[0];
  const ready = status && !missing.length;
  const help = (key: DesktopPermission) => {
    if (kde) return t('remoteDesktop.kdePermissionHelp');
    if (key === 'screenRecording') return t('remoteDesktop.screenRecordingHelp', { app });
    if (!modern) return t('remoteDesktop.accessibilityHelp', { app });
    return t(
      status?.accessibilityChosenAppsOnly
        ? 'macControlPermission.chosenAppsOnly'
        : 'macControlPermission.reviewWholeMac',
      { app },
    );
  };

  return (
    <div
      className={cn(
        'flex min-w-0 flex-col gap-3 text-12 leading-relaxed text-[var(--settings-section-desc)]',
        !embedded && 'border-t border-[var(--border-default)] pt-3',
      )}
    >
      {status ? (
        <div className="flex items-center gap-3" data-testid="permission-listed-app">
          {icon && <img src={icon} alt="" draggable={false} className="size-12 shrink-0" />}
          <div className="min-w-0">
            {(service || (!ready && bundle)) && (
              <p className="text-14 font-medium text-[var(--text-primary)] [overflow-wrap:anywhere]">
                {app}
              </p>
            )}
            <p role="status" className="text-balance">
              {ready
                ? t('remoteDesktop.permissionsReady')
                : service
                  ? t('remoteDesktop.standbyIntro')
                  : t(kde ? 'remoteDesktop.kdePermissionIntro' : 'remoteDesktop.permissionsIntro', {
                      app,
                    })}
            </p>
          </div>
        </div>
      ) : (
        !error && (
          <div role="status" className="flex items-center gap-2">
            <Spinner size={14} />
            {t('remoteDesktop.permissionChecking')}
          </div>
        )
      )}
      {status && (
        <div className="divide-y divide-[var(--border-default)]">
          {(kde ? DESKTOP_PERMISSIONS.slice(0, 1) : DESKTOP_PERMISSIONS).map((key) => {
            if (status[key] === 'notRequired') return null;
            const screen = key === 'screenRecording';
            const granted = status[key] === 'granted';
            const label = t(
              kde
                ? 'remoteDesktop.title'
                : screen
                  ? 'remoteDesktop.screenRecording'
                  : 'remoteDesktop.accessibility',
            );
            const action = t(
              status.separateWindowRetries?.includes(key)
                ? 'remoteDesktop.openPermissionInNewWindow'
                : service
                  ? 'regionScreenshot.permission.openSettings'
                  : 'remoteDesktop.openPermissionSettings',
            );
            return (
              <div key={key} className="py-2.5 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                  <img
                    src={kde ? remoteDesktopIcon : screen ? screenRecordingIcon : accessibilityIcon}
                    alt=""
                    className="size-5 shrink-0 object-contain grayscale"
                  />
                  <div className="min-w-0 flex-1 basis-[138px] [overflow-wrap:anywhere]">
                    <p className="text-13 font-medium text-[var(--text-primary)]">{label}</p>
                    {status[key] === 'unknown' && <p>{t('remoteDesktop.permissionUnknown')}</p>}
                    {service && !granted && (
                      <p>
                        {t(
                          screen
                            ? 'remoteDesktop.standbyScreenPurpose'
                            : modern
                              ? 'remoteDesktop.standbyFullControl'
                              : 'remoteDesktop.standbyControlPurpose',
                        )}
                      </p>
                    )}
                  </div>
                  {granted ? (
                    <span className="inline-flex items-center gap-1 font-medium text-[var(--status-success)]">
                      <Check size={15} aria-hidden />
                      {t('remoteDesktop.permissionGranted')}
                    </span>
                  ) : (
                    <Button
                      variant={key === active ? 'primary' : 'secondary'}
                      palette={key === active ? 'confirmation' : 'default'}
                      compact
                      disabled={pending !== null}
                      loading={pending === key}
                      className="ml-auto h-auto min-h-8 max-w-full whitespace-normal py-1 text-12 [overflow-wrap:anywhere]"
                      aria-label={`${label} ${action}`}
                      data-settings-search-action="Open the selected remote desktop permission in System Settings"
                      onClick={() => void open(key)}
                    >
                      {action}
                    </Button>
                  )}
                </div>
                {!granted && !service && <p className="mt-1 whitespace-pre-line">{help(key)}</p>}
              </div>
            );
          })}
        </div>
      )}
      {!ready && service && (
        <div className="flex items-start gap-2 rounded-xl bg-[var(--surface-chip)] p-3">
          <MousePointer2 size={16} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0">
            {bundle && (
              <p>
                {t(
                  !modern
                    ? 'remoteDesktop.standbyDragHint'
                    : active === 'screenRecording'
                      ? 'remoteDesktop.standbyPickerHint'
                      : 'remoteDesktop.standbyControlHint',
                  { app },
                )}
              </p>
            )}
            <details
              className="group mt-1"
              onToggle={({ currentTarget }) => {
                if (currentTarget.open) currentTarget.scrollIntoView?.({ block: 'nearest' });
              }}
            >
              <summary className="inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-lg font-medium text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
                <ChevronRight size={14} className="group-open:rotate-90" aria-hidden />
                {t('remoteDesktop.standbySteps')}
              </summary>
              {missing.map((key) => (
                <p key={key} className="mt-1.5 whitespace-pre-line">
                  {help(key)}
                </p>
              ))}
            </details>
          </div>
        </div>
      )}
      {!ready && (service || bundle) && (
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          {bundle && (
            <Button
              variant="secondary"
              size="sm"
              compact
              tone="quiet"
              className="max-w-full self-start px-1 text-12"
              data-settings-search-action="Reveal the running remote desktop application in Finder"
              title={bundle}
              onClick={() => void revealApp(bundle)}
            >
              <FolderOpen size={15} aria-hidden />
              <span className="truncate">
                {service
                  ? t('remoteDesktop.revealCurrentApp', { app })
                  : t('remoteDesktop.revealInFinder')}
              </span>
            </Button>
          )}
          {service && (
            <p className="text-[var(--text-secondary)]">{t('remoteDesktop.standbyAutoCheck')}</p>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-[var(--text-primary)]">
          {t(
            error === 'check'
              ? 'remoteDesktop.permissionCheckFailed'
              : 'remoteDesktop.permissionActionFailed',
          )}
        </p>
      )}
      {(error || missing.some((key) => status?.[key] === 'unknown')) && (
        <Button
          variant="secondary"
          size="sm"
          compact
          className="self-start"
          data-settings-search-action="Check remote desktop permissions again after a failed read"
          onClick={recheck}
        >
          {t('remoteDesktop.recheckPermissions')}
        </Button>
      )}
    </div>
  );
}
