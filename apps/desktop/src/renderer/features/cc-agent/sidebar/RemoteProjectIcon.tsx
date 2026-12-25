import { Globe, MonitorOff, MonitorSmartphone } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { DeviceInfoTooltip } from '@/features/remote-device/DeviceInfoTooltip';
import { LinkedDeviceIcon } from '@/features/remote-device/LinkedDeviceIcon';
import type { DeviceLinkConnectionStatus } from '@/lib/ccAgent.types';

type RemoteProjectIconKind = 'device-link' | 'ssh';

interface RemoteProjectIconProps {
  kind: RemoteProjectIconKind;
  size?: number;
  strokeWidth?: number;
  connectionStatus?: DeviceLinkConnectionStatus | null;
  deviceId?: string | null;
  deviceInfo?: { fallbackName?: string | null } | boolean;
  className?: string;
}

export function RemoteProjectIcon({
  kind,
  size = 14,
  strokeWidth = 2,
  connectionStatus,
  deviceId,
  deviceInfo,
  className,
}: RemoteProjectIconProps) {
  const { t } = useTranslation();
  const disconnected = kind !== 'ssh' && connectionStatus === 'disconnected';
  const connecting = kind !== 'ssh' && connectionStatus === 'connecting';
  const Icon = disconnected ? MonitorOff : kind === 'device-link' ? MonitorSmartphone : Globe;
  const icon =
    kind === 'device-link' && deviceId && !disconnected ? (
      <LinkedDeviceIcon
        deviceId={deviceId}
        size={size}
        className={cn(connecting && 'opacity-75', className)}
      />
    ) : (
      <Icon
        size={size}
        strokeWidth={strokeWidth}
        className={cn('shrink-0', (disconnected || connecting) && 'opacity-75', className)}
        aria-hidden
      />
    );
  const statusLabel =
    disconnected || connecting ? t('ccAgent.remoteSession.actionsUnavailable') : null;
  if (deviceInfo && kind === 'device-link' && deviceId) {
    return (
      <DeviceInfoTooltip
        deviceId={deviceId}
        fallbackName={typeof deviceInfo === 'object' ? deviceInfo.fallbackName : null}
        connectionStatus={connectionStatus}
        side="right"
        align="center"
      >
        <span
          data-device-info-trigger=""
          {...(statusLabel ? { role: 'img', 'aria-label': statusLabel } : { 'aria-hidden': true })}
          className="inline-flex shrink-0"
        >
          {icon}
        </span>
      </DeviceInfoTooltip>
    );
  }
  if (!statusLabel) return icon;
  return (
    <span role="img" aria-label={statusLabel} title={statusLabel} className="inline-flex shrink-0">
      {icon}
    </span>
  );
}
