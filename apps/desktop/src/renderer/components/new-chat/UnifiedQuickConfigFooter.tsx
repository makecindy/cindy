import { Laptop, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Tip } from '@/components/ui/tooltip';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { deviceDisplayName } from '@/lib/deviceName';
import { cn } from '@/lib/utils';

export type UnifiedQuickConfigLeading =
  | {
      kind: 'connect';
      disabled?: boolean;
      onClick: () => void;
      browsing?: { deviceId: string; name: string | null };
    }
  | {
      kind: 'device';
      deviceId: string;
      name: string | null;
      manage?: { disabled?: boolean; onClick: () => void };
    };

export function UnifiedQuickConfigFooter({ leading }: { leading: UnifiedQuickConfigLeading | null }) {
  const connect = leading?.kind === 'connect' ? leading : null;
  return (
    <div
      data-model-quick-config
      className={cn(
        'relative flex h-10 shrink-0 items-center gap-2 border-t border-[var(--model-dropdown-border)] px-3.5',
        'w-0 min-w-full',
      )}
    >
      {connect && (
        <ConfigureModelsButton
          disabled={connect.disabled}
          onClick={connect.onClick}
          className={cn('-ml-1.5', connect.browsing ? 'shrink-0' : 'min-w-0')}
        />
      )}
      {connect?.browsing && (
        <BrowsedDeviceNote deviceId={connect.browsing.deviceId} name={connect.browsing.name} />
      )}
      {leading?.kind === 'device' && (
        <DeviceLabel deviceId={leading.deviceId} name={leading.name} manage={leading.manage} />
      )}
    </div>
  );
}

function ConfigureModelsButton({
  disabled,
  onClick,
  label,
  className,
  ...rest
}: {
  disabled?: boolean;
  onClick: () => void;
  label?: string;
  className?: string;
  'data-quick-config-manage-providers'?: boolean;
}) {
  const { t } = useTranslation();
  const button = (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      aria-label={label}
      className={cn(
        'flex h-7 items-center gap-2 whitespace-nowrap rounded-full pl-1.5 pr-2 text-13 font-medium text-[var(--text-secondary)]',
        'transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
        'hover:bg-[var(--model-item-hover)] hover:text-[var(--text-primary)]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent',
        className,
      )}
      {...rest}
    >
      <Plus size={14} aria-hidden className="shrink-0" />
      <span className="truncate">{t('newChat.modelSelector.source.connect')}</span>
    </button>
  );
  return label ? <Tip text={label} side="top">{button}</Tip> : button;
}

function DeviceLabel({
  deviceId,
  name: knownName,
  manage,
}: {
  deviceId: string;
  name: string | null;
  manage?: { disabled?: boolean; onClick: () => void };
}) {
  const { t } = useTranslation();
  const { name, offline } = useFooterDevice(deviceId, knownName);
  return (
    <div data-quick-config-device-group className="flex min-w-0 items-center gap-2">
      <DeviceName name={name} offline={offline} />
      {manage && (
        <>
          <span aria-hidden className="h-3.5 w-px shrink-0 bg-[var(--model-dropdown-border)]" />
          <ConfigureModelsButton
            data-quick-config-manage-providers
            disabled={manage.disabled || offline}
            onClick={manage.onClick}
            label={t('newChat.modelSelector.unified.manageDeviceProvidersAria', { device: name })}
            className="-ml-1 shrink-0"
          />
        </>
      )}
    </div>
  );
}

function BrowsedDeviceNote({ deviceId, name: knownName }: { deviceId: string; name: string | null }) {
  const { name, offline } = useFooterDevice(deviceId, knownName);
  return <DeviceName name={name} offline={offline} className="ml-auto" data-quick-config-browsing-device />;
}

function useFooterDevice(deviceId: string, knownName: string | null) {
  const devices = useDeviceLinkDeviceList();
  const device = devices?.find((candidate) => candidate.deviceId === deviceId);
  return {
    name: deviceDisplayName(deviceId, knownName ?? device?.name, devices ?? []),
    offline: device ? !device.online : false,
  };
}

function DeviceName({
  name,
  offline,
  className,
  ...rest
}: {
  name: string;
  offline: boolean;
  className?: string;
  'data-quick-config-browsing-device'?: boolean;
}) {
  const { t } = useTranslation();
  const hint = t('newChat.modelSelector.unified.deviceCatalog', { device: name });
  const offlineLabel = t('taskMove.offline');
  return (
    <span
      data-quick-config-device
      title={hint}
      aria-label={offline ? `${hint} · ${offlineLabel}` : hint}
      role="note"
      className={cn(
        'flex h-7 min-w-[14px] shrink items-center gap-1.5 whitespace-nowrap text-13 font-medium text-[var(--text-secondary)]',
        className,
      )}
      {...rest}
    >
      <Laptop size={14} aria-hidden className={cn('shrink-0', offline && 'text-[var(--text-tertiary)]')} />
      <span className={cn('min-w-0 truncate', offline && 'text-[var(--text-tertiary)]')}>{name}</span>
      {offline && (
        <span className="shrink-0 font-normal text-[var(--text-tertiary)]">· {offlineLabel}</span>
      )}
    </span>
  );
}
