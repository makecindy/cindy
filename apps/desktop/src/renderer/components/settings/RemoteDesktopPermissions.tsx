import { usesMacProtectionOverride } from '../../../shared/macControlPermission';
import { Button } from '@/components/ui/button';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, RefreshCw } from 'lucide-react';
import {
  desktopPermissionReady,
  type DesktopPermission,
} from '@cindy/device-link';
import { cn } from '@/lib/utils';
import accessibilityIcon from '@/assets/system-settings/accessibility-icon.webp';
import screenRecordingIcon from '@/assets/system-settings/screen-recording-icon.png';
import type { LocalDesktopPermissions } from '../../../shared/remoteDesktop';
import { ComputerPermissionList, ComputerPermissionRow, PermissionAppIdentity } from './ComputerPermissionRow';

const PERMISSIONS = ['screenRecording', 'accessibility'] as const;

export function RemoteDesktopPermissions() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<LocalDesktopPermissions | null>(null);
  const [pending, setPending] = useState<DesktopPermission | null>(null);
  const [error, setError] = useState<'check' | 'action' | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const mounted = useRef(false);
  const reading = useRef(false);
  const refresh = useCallback(async () => {
    if (reading.current) return;
    reading.current = true;
    try {
      const next = await window.electronAPI.remoteDesktop.permissions();
      if (mounted.current) {
        setStatus(next);
        setError((previous) => (previous === 'check' ? null : previous));
      }
    } catch {
      if (mounted.current) setError((previous) => (previous === 'action' ? previous : 'check'));
    } finally {
      reading.current = false;
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 1500);
    window.addEventListener('focus', refresh);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [refresh]);
  if (status?.screenRecording === 'notRequired' && status.accessibility === 'notRequired')
    return null;
  const modernPermissions = usesMacProtectionOverride(window.electronAPI.platform, window.electronAPI.osRelease);
  const ready =
    status &&
    desktopPermissionReady(status.screenRecording) &&
    desktopPermissionReady(status.accessibility);
  const open = async (permission: DesktopPermission) => {
    if (pending) return;
    setPending(permission);
    setError(null);
    try {
      await window.electronAPI.remoteDesktop.openPermission(permission);
      if (mounted.current) await refresh();
    } catch {
      if (mounted.current) setError('action');
    } finally {
      if (mounted.current) setPending(null);
    }
  };
  const reveal = async (filePath: string) => {
    try {
      const result = await window.electronAPI.showItemInFolder({ filePath });
      if (!result.success) setError('action');
    } catch {
      setError('action');
    }
  };
  const bundle = status?.appBundlePath;
  const app = status?.permissionAppName ?? window.electronAPI.macPermissionAppName ?? 'Cindy';
  const missing = PERMISSIONS.filter((permission) => status && status[permission] !== 'granted');
  const accessibilityMissing = missing.includes('accessibility');
  const keyNote = modernPermissions && accessibilityMissing
    ? t(status?.accessibilityChosenAppsOnly ? 'macControlPermission.chosenAppsOnly' : 'macControlPermission.reviewWholeMac', { app })
    : null;
  const details = missing.map((permission) => {
    if (permission === 'accessibility' && modernPermissions) return null;
    const unknown = status?.[permission] === 'unknown' ? `${t('remoteDesktop.permissionUnknown')} · ` : '';
    return { permission, text: unknown + t(`remoteDesktop.${permission}Help`, { app }) };
  }).filter((detail) => detail !== null);
  const dragHint = !ready && bundle && status?.permissionAppName ? t('remoteDesktop.standbyDragHint', { app }) : null;
  const hasDetails = details.length > 0 || dragHint !== null;
  return (
    <div className="flex flex-col gap-2 border-t border-[var(--border-default)] pt-3">
      <div className="flex items-start justify-between gap-3">
        <p role="status" className="min-w-0 flex-1 text-12 leading-[1.5] text-[var(--text-secondary)]">
          {ready ? t('remoteDesktop.permissionsReady') : t('remoteDesktop.permissionsIntro', { app })}
        </p>
        <Button
          variant="secondary"
          size="xs"
          compact
          type="button"
          data-settings-search-action="Recheck the current remote desktop permission status"
          className="gap-1 px-2.5 text-12"
          onClick={() => {
            setError(null);
            void refresh();
          }}
        >
          <RefreshCw size={12} aria-hidden="true" />
          {t('remoteDesktop.recheckPermissions')}
        </Button>
      </div>
      <ComputerPermissionList>
        {PERMISSIONS.map((permission) => {
          const value = status?.[permission];
          return (
            <ComputerPermissionRow
              key={permission}
              label={t(modernPermissions && permission === 'accessibility' ? 'macControlPermission.pane' : `remoteDesktop.${permission}`)}
              iconSrc={permission === 'screenRecording' ? screenRecordingIcon : accessibilityIcon}
              granted={value === 'granted'}
              pending={!status || pending !== null}
              actionLabel={t(
                !status
                  ? 'remoteDesktop.permissionChecking'
                  : value === 'granted'
                    ? 'remoteDesktop.permissionGranted'
                    : status.separateWindowRetries?.includes(permission)
                      ? 'remoteDesktop.openPermissionInNewWindow'
                      : 'remoteDesktop.openPermissionSettings',
              )}
              onAction={() => {
                void open(permission);
              }}
            />
          );
        })}
      </ComputerPermissionList>
      {!ready && bundle && (
        <PermissionAppIdentity name={app} icon={status?.permissionAppIcon} path={bundle} onReveal={() => void reveal(bundle)} />
      )}
      {keyNote && (
        <p className="whitespace-pre-line text-12 leading-[1.5] text-[var(--text-secondary)]">{keyNote}</p>
      )}
      {!ready && hasDetails && (
        <div className="flex flex-col gap-1.5">
          <button
            type="button"
            data-settings-search-action="Show or hide instructions for granting remote desktop permissions"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((value) => !value)}
            className={cn(
              'inline-flex h-6 items-center gap-1 self-start rounded-full px-1.5 -ml-1.5 text-12 font-medium text-[var(--text-secondary)]',
              'transition-colors duration-[var(--motion-fast)] hover:bg-[var(--surface-hover-soft)] hover:text-[var(--text-primary)]',
              'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            )}
          >
            {t(detailsOpen
              ? 'settings.computerUse.directControl.permissions.hideDetails'
              : 'settings.computerUse.directControl.permissions.moreDetails')}
            <ChevronDown size={12} aria-hidden="true" className={cn('transition-transform duration-[var(--motion-base)]', detailsOpen && 'rotate-180')} />
          </button>
          {detailsOpen && (
            <div className="flex flex-col gap-1.5">
              {details.map((detail) => (
                <p key={detail.permission} className="whitespace-pre-line text-12 leading-[1.5] text-[var(--text-secondary)]">
                  {detail.text}
                </p>
              ))}
              {dragHint && <p className="text-12 leading-[1.5] text-[var(--text-secondary)]">{dragHint}</p>}
            </div>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-12 text-[var(--settings-error-text)]">
          {t(
            error === 'check'
              ? 'remoteDesktop.permissionCheckFailed'
              : 'remoteDesktop.permissionActionFailed',
          )}
        </p>
      )}
    </div>
  );
}
