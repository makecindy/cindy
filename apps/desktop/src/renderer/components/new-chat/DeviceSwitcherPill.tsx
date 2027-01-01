import { useMemo } from 'react';
import { Check, ChevronDown, Laptop } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Badge } from '@/components/ui/badge';
import { useAppNotRunningDevices } from '@/features/device-link/appNotRunningDevicesStore';
import { deviceInstanceSuffixes, isDevelopmentDevice } from '@/features/device-link/deviceInstanceIdentity';
import { sortDevicesByOnlineAndRecency } from '@/features/device-link/deviceSort';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { DeviceInstanceLabel } from '@/features/remote-device/DeviceInstanceLabel';
import type { SelectableDevice } from '@/hooks/useControllableDevices';
import type { DeviceShareView } from '../../../shared/deviceShare';

export type DeviceSwitcherValue = string | null;

interface Props {
  devices: readonly SelectableDevice[];
  shared?: readonly DeviceShareView[];
  selectedShare?: { shareId: string; deviceName: string };
  onSelectShare?: (share: DeviceShareView) => void;
  lastUsedAtByDeviceId?: Readonly<Record<string, number>>;
  value: DeviceSwitcherValue;
  onChange: (deviceId: DeviceSwitcherValue, deviceName: string | null) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  compact?: boolean;
  disabled?: boolean;
}

export function resolveDeviceLabel(
  devices: readonly SelectableDevice[],
  value: DeviceSwitcherValue,
  localLabel: string,
): string {
  if (value == null) return localLabel;
  return devices.find((d) => d.deviceId === value)?.name ?? value;
}

export function DeviceSwitcherPill({
  devices,
  shared = [],
  selectedShare,
  onSelectShare,
  lastUsedAtByDeviceId,
  value,
  onChange,
  open,
  onOpenChange,
  compact = false,
  disabled = false,
}: Props) {
  const { t } = useTranslation();
  const directory = useDeviceLinkDeviceList();
  const appNotRunning = useAppNotRunningDevices();
  const identities = useMemo(() => {
    const known = new Map((directory ?? []).map((device) => [device.deviceId, device] as const));
    const suffixes = deviceInstanceSuffixes([
      ...known.values(),
      ...devices.filter((device) => !known.has(device.deviceId)),
    ]);
    return { known, suffixes, self: directory?.find((device) => device.isSelf) };
  }, [devices, directory]);
  const sortedDevices = useMemo(
    () => sortDevicesByOnlineAndRecency(devices, lastUsedAtByDeviceId),
    [devices, lastUsedAtByDeviceId],
  );

  if (devices.length === 0 && !shared.length && !selectedShare) return null;

  const localLabel = t('ccAgent.sidebar.machineSwitcher.localMachine');
  const label = selectedShare?.deviceName ?? resolveDeviceLabel(devices, value, localLabel);
  const current = value == null ? null : devices.find((d) => d.deviceId === value);
  const showDot = current != null;
  const identityOf = (device: SelectableDevice | DeviceLinkDeviceView | null | undefined) => ({
    suffix: device ? identities.suffixes.get(device.deviceId) : undefined,
    development: device ? isDevelopmentDevice(identities.known.get(device.deviceId) ?? device) : false,
  });
  const localIdentity = identityOf(identities.self);
  const triggerIdentity = selectedShare ? identityOf(null) : value == null ? localIdentity : identityOf(current);
  const displayLabel = [label, triggerIdentity.suffix, triggerIdentity.development ? 'DEV' : undefined].filter(Boolean).join(' · ');
  const triggerLabel = `${t('newChat.deviceSwitcher.label')}: ${displayLabel}`;

  const select = (deviceId: DeviceSwitcherValue, deviceName: string | null) => {
    onChange(deviceId, deviceName);
    onOpenChange(false);
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="create-agent-device-pill"
          disabled={disabled}
          title={compact ? displayLabel : undefined}
          aria-label={triggerLabel}
          className={cn(
            'inline-flex h-[30px] items-center justify-center gap-1.5 rounded-full',
            'border border-[var(--create-agent-control-border)] bg-[var(--create-agent-control-bg)]',
            'text-12 font-medium leading-[1.167] text-[var(--create-agent-control-text)]',
            'transition-colors hover:bg-[var(--create-agent-control-bg-hover)]',
            'active:bg-[var(--create-agent-control-bg-pressed)]',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--create-agent-focus-ring)]',
            'disabled:cursor-not-allowed disabled:opacity-60',
            compact ? 'px-2.5' : 'min-w-20 max-w-[200px] px-3',
          )}
        >
          <Laptop
            size={12}
            strokeWidth={2}
            className="shrink-0 text-[var(--create-agent-control-icon)]"
          />
          {showDot && (
            <span
              aria-hidden
              className={cn(
                'size-1.5 shrink-0 rounded-full',
                current?.online ? 'bg-[var(--remote-status-ready)]' : 'bg-[var(--text-tertiary)]',
              )}
            />
          )}
          {compact
            ? triggerIdentity.development && <Badge size="xs">DEV</Badge>
            : <DeviceInstanceLabel name={label} {...triggerIdentity} />}
          <ChevronDown
            size={12}
            strokeWidth={2}
            className="shrink-0 text-[var(--create-agent-control-icon)]"
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={6}
        collisionPadding={8}
        className={cn(
          'flex max-h-[var(--radix-popover-content-available-height)] flex-col overflow-y-auto overscroll-contain',
          'w-auto min-w-[200px] max-w-[320px] rounded-xl p-2',
          'bg-[var(--folder-picker-bg)]',
          'border border-[var(--folder-picker-border)]',
        )}
      >
        <div className="px-3 py-2">
          <span className="text-xs font-normal text-[var(--folder-label)]">
            {t('newChat.deviceSwitcher.label')}
          </span>
        </div>

        <DeviceRow
          icon={<Laptop size={20} strokeWidth={2} className="shrink-0 text-[var(--folder-item-icon)]" />}
          name={localLabel}
          {...localIdentity}
          hint={t('newChat.deviceSwitcher.localHint')}
          selected={!selectedShare && value == null}
          onSelect={() => select(null, null)}
        />

        <div className="mx-2 my-1 h-px shrink-0 bg-[var(--folder-picker-border)]" />

        <div
          className={cn(
            'pending-queue-scroll -mr-2 max-h-[216px] overflow-x-hidden overflow-y-auto overscroll-contain pr-2',
            sortedDevices.length > 1 && 'min-h-[66px]',
          )}
        >
          {sortedDevices.map((device) => (
            <DeviceRow
              key={device.deviceId}
              icon={
                <Laptop size={20} strokeWidth={2} className="shrink-0 text-[var(--folder-item-icon)]" />
              }
              name={device.name}
              {...identityOf(device)}
              hint={
                !device.online
                  ? t('newChat.deviceSwitcher.offlineHint')
                  : appNotRunning.has(device.deviceId)
                    ? t('settings.devices.status.appNotRunning')
                    : t('newChat.deviceSwitcher.onlineHint')
              }
              online={device.online}
              disabled={!device.online}
              selected={value === device.deviceId}
              onSelect={() => select(device.deviceId, device.name)}
            />
          ))}
          {shared.length > 0 && <div className="px-3 py-2 text-xs text-[var(--folder-label)]">
            {t('deviceShare.received')}
          </div>}
          {shared.map((share) => (
            <DeviceRow
              key={share.shareId}
              icon={<Laptop size={20} strokeWidth={2} className="shrink-0 text-[var(--folder-item-icon)]" />}
              name={share.deviceName}
              hint={share.online ? share.policy?.directories[0] ?? t('deviceShare.unavailable') : t('newChat.deviceSwitcher.offlineHint')}
              online={share.online}
              disabled={!share.online || !share.policy?.directories.length || !onSelectShare}
              selected={selectedShare?.shareId === share.shareId}
              onSelect={() => { onOpenChange(false); onSelectShare?.(share); }}
            />
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface RowProps {
  icon: React.ReactNode;
  name: string;
  suffix?: string;
  development?: boolean;
  hint: string;
  online?: boolean;
  disabled?: boolean;
  selected: boolean;
  onSelect: () => void;
}

function DeviceRow({ icon, name, suffix, development, hint, online, disabled, selected, onSelect }: RowProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      data-testid="create-agent-device-option"
      onClick={onSelect}
      className={cn(
        'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left',
        'transition-colors outline-none',
        'focus-visible:ring-2 focus-visible:ring-[var(--create-agent-focus-ring)]',
        disabled ? 'cursor-not-allowed opacity-50' : 'hover:bg-[var(--folder-item-hover)]',
      )}
    >
      {icon}
      <div className="flex min-w-0 flex-1 flex-col items-start">
        <span className="flex w-full items-center gap-1.5">
          {online !== undefined && (
            <span
              aria-hidden
              className={cn(
                'size-1.5 shrink-0 rounded-full',
                online ? 'bg-[var(--remote-status-ready)]' : 'bg-[var(--text-tertiary)]',
              )}
            />
          )}
          <DeviceInstanceLabel name={name} suffix={suffix} development={development}
            className="text-sm font-medium text-[var(--folder-item-name)]" />
        </span>
        <span className="w-full truncate text-xs text-[var(--folder-item-path)]">{hint}</span>
      </div>
      {selected && (
        <Check size={16} strokeWidth={2.2} className="shrink-0 text-[var(--folder-item-name)]" />
      )}
    </button>
  );
}
