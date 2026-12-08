import { memo } from 'react';
import { MonitorOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { DeviceInfoTooltip, useDeviceInfoName } from '@/features/remote-device/DeviceInfoTooltip';
import { LinkedDeviceIcon } from '@/features/remote-device/LinkedDeviceIcon';
import type { DeviceLinkConnectionStatus } from '@/lib/ccAgent.types';

export const SidebarDeviceNameMark = memo(function SidebarDeviceNameMark({
  deviceId,
  fallbackName,
  connectionStatus,
  isActive = false,
}: {
  deviceId: string;
  fallbackName?: string | null;
  connectionStatus?: DeviceLinkConnectionStatus | null;
  isActive?: boolean;
}) {
  const { t } = useTranslation();
  const name = useDeviceInfoName(deviceId, fallbackName);
  const disconnected = connectionStatus === 'disconnected';
  return (
    <DeviceInfoTooltip
      deviceId={deviceId}
      fallbackName={fallbackName}
      connectionStatus={connectionStatus}
      side="right"
      align="center"
    >
      <span
        data-device-info-trigger=""
        data-sidebar-device-name=""
        className={cn(
          'inline-flex min-w-0 shrink-0 items-center gap-1 text-11 font-normal leading-none',
          isActive
            ? 'text-sidebar-item-active-foreground/70'
            : disconnected
              ? 'text-[var(--text-tertiary)]'
              : 'text-[var(--cmd-palette-item-meta)]',
        )}
      >
        {disconnected ? (
          <MonitorOff size={12} strokeWidth={1.8} aria-hidden className="shrink-0" />
        ) : (
          <LinkedDeviceIcon deviceId={deviceId} size={12} />
        )}
        <span data-sidebar-device-name-text="" className="min-w-0 max-w-[76px] truncate">
          {name}
        </span>
        {disconnected && (
          <span className="sr-only">{t('ccAgent.remoteSession.actionsUnavailable')}</span>
        )}
      </span>
    </DeviceInfoTooltip>
  );
});
