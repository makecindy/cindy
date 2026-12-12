import { cn } from '@/lib/utils';
import { useDeviceLinkDeviceIconInputs } from '@/features/device-link/useDeviceLinkDeviceList';

import { DeviceIcon } from './DeviceIcon';

export function LinkedDeviceIcon({
  deviceId,
  size = 12,
  className,
}: {
  deviceId: string | 'self';
  size?: number;
  className?: string;
}) {
  const inputs = useDeviceLinkDeviceIconInputs(deviceId);
  const resolvedId = deviceId === 'self' ? (inputs?.deviceId ?? null) : deviceId;
  return (
    <span
      aria-hidden
      className={cn('inline-flex shrink-0 items-center justify-center', className)}
      style={{ width: size, height: size }}
    >
      <DeviceIcon
        deviceId={resolvedId}
        platform={inputs?.platform ?? (deviceId === 'self' ? fallbackSelfPlatform() : null)}
        modelLabel={inputs?.modelLabel}
        osVersion={inputs?.osVersion}
        name={inputs?.name}
        app={inputs?.app}
        size={size}
      />
    </span>
  );
}

function fallbackSelfPlatform(): string | null {
  if (typeof navigator === 'undefined') return null;
  const ua = navigator.userAgent;
  if (/Mac/i.test(ua)) return 'darwin';
  if (/Win/i.test(ua)) return 'win32';
  if (/Linux/i.test(ua)) return 'linux';
  return null;
}
