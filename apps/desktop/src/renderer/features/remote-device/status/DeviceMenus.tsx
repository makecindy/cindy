import {
  ChevronDown,
  Image,
  Lock,
  Moon,
  Pencil,
  Power,
  PowerOff,
  RefreshCw,
  RotateCw,
  SlidersHorizontal,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { DeviceLinkWolPowerAction } from '../../../../shared/deviceLinkIpc';
import { DeviceActionsMenu, DeviceMenuRow } from '../DeviceActionsMenu';
import { useStatus, type StatusView } from './statusContext';
import { deviceAbilities, type StatusDevice } from './statusModel';

const POWER_ROWS: readonly { action: DeviceLinkWolPowerAction; icon: LucideIcon; label: string }[] = [
  { action: 'sleep', icon: Moon, label: 'settings.devices.wol.sleepButton' },
  { action: 'restart', icon: RotateCw, label: 'settings.devices.wol.restartButton' },
  { action: 'shutdown', icon: PowerOff, label: 'settings.devices.wol.shutdownButton' },
];

function PowerButton({ device, onOpen, children }: { device: StatusDevice; onOpen?: () => void; children: ReactNode }) {
  const { t } = useTranslation();
  const { wol } = useStatus();
  return (
    <DropdownMenu onOpenChange={(open) => (open ? onOpen?.() : undefined)}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="secondary"
          compact
          loading={wol.powerBusyById[device.id] === true || device.cloud?.submitting}
          aria-label={t('settings.devices.actions.powerAria', { name: device.actionName })}
        >
          <Power size={15} aria-hidden />
          {t('settings.devices.actions.power')}
          <ChevronDown size={13} aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[180px]">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function hasPowerMenu(device: StatusDevice, wol: StatusView['wol']): boolean {
  const { cloud } = device;
  if (cloud) return cloud.kind === 'running' && Boolean(cloud.reboot || cloud.stop);
  const { ready, desktop } = deviceAbilities(device);
  if (!ready || device.managedCloud) return false;
  return desktop
    || wol.remotePowerActionsOf(device.id).length > 0
    || wol.remotePowerUnavailableReasonOf(device.id) !== null;
}

export function PowerMenu({ device }: { device: StatusDevice }) {
  const { t } = useTranslation();
  const { wol, control, actions: go } = useStatus();
  const { desktop } = deviceAbilities(device);
  const { cloud } = device;
  if (cloud) {
    return (
      <PowerButton device={device}>
        {cloud.reboot ? (
          <DeviceMenuRow icon={RotateCw} label={t('cloudComputer.menu.reboot')} onSelect={cloud.reboot} />
        ) : null}
        {cloud.stop ? (
          <DeviceMenuRow icon={PowerOff} label={t('cloudComputer.menu.stop')} danger onSelect={cloud.stop} />
        ) : null}
      </PowerButton>
    );
  }
  const supported = wol.remotePowerActionsOf(device.id);
  const reason = wol.remotePowerUnavailableReasonOf(device.id);
  const lockUnsupported = control.activityById[device.id]?.controlUnsupported === true;
  return (
    <PowerButton device={device} onOpen={supported.length === 0 ? wol.refreshIfStale : undefined}>
      {desktop ? (
        <DeviceMenuRow
          icon={Lock}
          label={t('settings.devices.control.lockButton')}
          disabled={lockUnsupported || Boolean(control.actionBusyById[device.id])}
          reason={lockUnsupported ? t('settings.devices.wol.powerUpdateMenuHint') : null}
          onSelect={() => go.lock(device)}
        />
      ) : null}
      {POWER_ROWS.filter(({ action }) => supported.includes(action)).map(({ action, icon, label }) => (
        <DeviceMenuRow
          key={action}
          icon={icon}
          label={t(label)}
          danger={action === 'shutdown'}
          onSelect={() => go.askPower(device, action)}
        />
      ))}
      {reason ? (
        <>
          {desktop ? <DropdownMenuSeparator /> : null}
          <div className="max-w-64 px-2.5 py-1.5 text-12 text-[var(--text-secondary)]">
            {t(`settings.devices.wol.${reason === 'update-required' ? 'powerUpdateMenuTitle' : 'powerOffMenuTitle'}`)}
            <span className="block text-11 leading-[1.5] text-[var(--text-tertiary)]">
              {t(`settings.devices.wol.${reason === 'update-required' ? 'powerUpdateMenuHint' : 'powerOffMenuHint'}`)}
            </span>
          </div>
        </>
      ) : null}
    </PowerButton>
  );
}

export function DeviceMoreMenu({ device, onRename }: { device: StatusDevice; onRename: () => void }) {
  const { t } = useTranslation();
  const { actions: go } = useStatus();
  const [open, setOpen] = useState(false);
  const { source, cloud } = device;
  const removable = source !== null && !device.managedCloud;
  if (!source && !cloud) return null;
  return (
    <DeviceActionsMenu
      size="header"
      label={t('settings.devices.actions.menuAria', { name: device.actionName })}
      open={open}
      onOpenChange={setOpen}
    >
      {(handOffFocus) => (
        <>
          {source ? (
            <>
              <DeviceMenuRow
                icon={Pencil}
                label={t('settings.devices.rename')}
                onSelect={() => {
                  handOffFocus();
                  onRename();
                }}
              />
              <DeviceMenuRow
                icon={Image}
                label={t('remoteDevice.iconEditor.edit')}
                onSelect={() => {
                  handOffFocus();
                  go.editIcon({
                    deviceId: device.id,
                    name: device.title,
                    platform: source.platform,
                    isMobile: device.mobile,
                    isCloudHost: device.managedCloud,
                    modelLabel: source.deviceInfo?.modelLabel,
                    osVersion: source.deviceInfo?.osVersion,
                    app: source.app,
                  });
                }}
              />
            </>
          ) : null}
          {source && (cloud || removable) ? <DropdownMenuSeparator /> : null}
          {cloud?.reconnect ? (
            <DeviceMenuRow icon={RefreshCw} label={t('cloudComputer.menu.reconnect')} onSelect={cloud.reconnect} />
          ) : null}
          {cloud?.manage ? (
            <DeviceMenuRow icon={SlidersHorizontal} label={t('cloudComputer.menu.resize')} onSelect={cloud.manage} />
          ) : null}
          {cloud?.reinstall ? (
            <DeviceMenuRow icon={RotateCw} label={t('cloudComputer.menu.reinstall')} onSelect={cloud.reinstall} />
          ) : null}
          {cloud?.manage ? (
            <DeviceMenuRow icon={Trash2} label={t('cloudComputer.menu.delete')} danger onSelect={cloud.manage} />
          ) : null}
          {removable ? (
            <DeviceMenuRow
              icon={Trash2}
              label={t('settings.devices.delete')}
              danger
              disabled={source.online}
              reason={source.online ? t('settings.devices.actions.deleteOnlineReason') : null}
              onSelect={() => go.requestRemove(device)}
            />
          ) : null}
        </>
      )}
    </DeviceActionsMenu>
  );
}
