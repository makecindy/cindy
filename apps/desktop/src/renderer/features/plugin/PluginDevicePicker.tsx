import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Check, ChevronDown, Monitor } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { cn } from '@/lib/utils';
import { useCompactPluginControl } from './lib/useCompactPluginControl';
import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc';

export function eligiblePluginDevices(
  devices: readonly DeviceLinkDeviceView[],
  revoked: ReadonlySet<string>,
) {
  return devices.filter(
    (d) =>
      !d.isSelf &&
      d.controlEnabled &&
      d.remoteControlEnabled &&
      !revoked.has(d.deviceId) &&
      d.platform !== 'ios' &&
      d.platform !== 'android',
  );
}
export function usePluginDeviceDirectory(selected: { deviceId: string; name: string } | null) {
  const devices = useDeviceLinkDeviceList();
  const revoked = useSyncExternalStore(
    revokedDevicesStore.subscribe,
    revokedDevicesStore.getSnapshot,
  );
  const [relayOnline, setRelayOnline] = useState(false);
  const [directDataDeviceIds, setDirectDataDeviceIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    let disposed = false,
      revision = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const off = window.electronAPI.deviceLink.onStatusChanged((state) => {
      revision++;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      setRelayOnline(state.status === 'online');
      setDirectDataDeviceIds(new Set(state.directDataDeviceIds ?? []));
    });
    const loadState = (attempt: number) => {
      const start = revision;
      void window.electronAPI.deviceLink
        .getState()
        .then((state) => {
          if (disposed || revision !== start) return;
          setRelayOnline(state.linkStatus === 'online');
          setDirectDataDeviceIds(new Set(state.directDataDeviceIds ?? []));
        })
        .catch(() => {
          if (disposed || revision !== start || attempt >= 3) return;
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (!disposed && revision === start) loadState(attempt + 1);
          }, 500 * 2 ** attempt);
        });
    };
    loadState(0);
    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      off();
    };
  }, []);
  const candidates = eligiblePluginDevices(devices ?? [], revoked);
  const target = candidates.find((d) => d.deviceId === selected?.deviceId);
  const online = !!target?.online && (relayOnline || directDataDeviceIds.has(target.deviceId));
  return { candidates, target, online: !selected || online, relayOnline, directDataDeviceIds };
}

export type CatalogDeviceControl = {
  selected: { deviceId: string; name: string } | null;
  onSelect(device: { deviceId: string; name: string } | null): void;
  directory: Omit<ReturnType<typeof usePluginDeviceDirectory>, 'directDataDeviceIds'> & {
    directDataDeviceIds?: ReadonlySet<string>;
  };
  fixed?: boolean;
};

export function PluginDevicePicker({
  selected,
  onSelect,
  directory: { candidates, target, online, relayOnline, directDataDeviceIds },
  fixed,
  projectMenu,
  projectLabel,
  disabled,
}: CatalogDeviceControl & { projectMenu?: ReactNode; projectLabel?: string; disabled?: boolean }) {
  const { t } = useTranslation();
  const computerName = selected
    ? (target?.name ?? selected.name)
    : t('settings.ghosts.remote.thisComputer');
  const scopeLabel = projectLabel ?? t('settings.ghosts.scopePicker.globalScope');
  const label = projectMenu ? (fixed ? scopeLabel : `${computerName} / ${scopeLabel}`) : computerName;
  const offlineLabel = selected && !online ? t('settings.ghosts.remote.offline') : undefined;
  const [trigger, iconOnly] = useCompactPluginControl(360, '.plugin-management-content-frame');
  if (fixed && !projectMenu) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Tip
          ref={trigger}
          text={offlineLabel ? `${label} · ${offlineLabel}` : label}
          controlledOpen={iconOnly ? undefined : false}
          resetHoverOnControlChange
        >
          <Button
            disabled={disabled}
            variant="secondary"
            size="lg"
            compact
            className={cn('max-w-[280px] [&>svg]:shrink-0', iconOnly ? 'w-9 px-0' : 'min-w-[200px] justify-start')}
            aria-label={t('settings.ghosts.remote.device')}
            title={iconOnly ? undefined : label}
          >
            <Monitor size={14} aria-hidden="true" />
            {!iconOnly && (
              <span className={cn('min-w-0 flex-1 truncate text-left', projectMenu && 'text-[var(--text-secondary)]')}>
                {label}
              </span>
            )}
            {!iconOnly && offlineLabel && <span className="text-[var(--text-tertiary)]">{offlineLabel}</span>}
            <ChevronDown size={13} aria-hidden="true" />
          </Button>
        </Tip>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className={cn('w-[var(--radix-dropdown-menu-trigger-width)] max-w-[calc(100vw-32px)]', iconOnly && 'min-w-48')}
      >
        {fixed ? null : (
          <>
        <DropdownMenuLabel>{t('settings.ghosts.scopePicker.computers')}</DropdownMenuLabel>
        <DropdownMenuItem className="gap-2" onSelect={() => onSelect(null)}>
          <Monitor size={14} />
          <span className="flex-1">{t('settings.ghosts.remote.thisComputer')}</span>
          {!selected ? <Check size={14} /> : null}
        </DropdownMenuItem>
        {candidates.map((device) => (
          <DropdownMenuItem
            key={device.deviceId}
            className="gap-2"
            title={device.name}
            onSelect={() => onSelect({ deviceId: device.deviceId, name: device.name })}
          >
            <Monitor size={14} />
            <span className="min-w-0 flex-1 truncate">{device.name}</span>
            {!device.online || (!relayOnline && !directDataDeviceIds?.has(device.deviceId)) ? (
              <span className="text-12 text-[var(--text-tertiary)]">
                {t('settings.ghosts.remote.offline')}
              </span>
            ) : null}
            {selected?.deviceId === device.deviceId ? <Check size={14} /> : null}
          </DropdownMenuItem>
        ))}
          </>
        )}
        {projectMenu ? (
          <>
            {fixed ? null : <DropdownMenuSeparator />}
            {projectMenu}
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
