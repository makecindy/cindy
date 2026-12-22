import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { DeviceInfoTooltip, useDeviceInfoName } from '@/features/remote-device/DeviceInfoTooltip';
import type { DeviceLinkConnectionStatus } from '@/lib/ccAgent.types';
import { RemoteProjectIcon } from './sidebar/RemoteProjectIcon';

export function SessionDeviceIndicator({
  deviceId,
  fallbackName,
  connectionStatus,
}: {
  deviceId: string;
  fallbackName?: string;
  connectionStatus?: DeviceLinkConnectionStatus;
}) {
  const name = useDeviceInfoName(deviceId, fallbackName);
  return (
    <DeviceInfoTooltip deviceId={deviceId} fallbackName={fallbackName} connectionStatus={connectionStatus}>
      <span
        role="img"
        tabIndex={0}
        aria-label={name}
        style={WINDOW_NO_DRAG_STYLE}
        className="mr-1 inline-flex size-5 shrink-0 items-center justify-center rounded text-[var(--cmd-palette-item-meta)]"
      >
        <span aria-hidden className="pointer-events-none inline-flex">
          <RemoteProjectIcon kind="device-link" deviceId={deviceId} connectionStatus={connectionStatus} />
        </span>
      </span>
    </DeviceInfoTooltip>
  );
}
