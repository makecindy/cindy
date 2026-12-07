/**
 * LinkedDeviceIcon —— 按设备 ID（或本机）从设备目录读取图标输入后渲染 DeviceIcon。
 * 侧栏任务行尾、项目行尾和设备分组标题共用，保证同一台电脑在各处是同一个图标
 * （含用户自定义图标与官方云主机的 Cindy 图标）。
 */

import { cn } from '@/lib/utils';
import { useDeviceLinkDeviceIconInputs } from '@/features/device-link/useDeviceLinkDeviceList';

import { DeviceIcon } from './DeviceIcon';

export function LinkedDeviceIcon({
  deviceId,
  size = 12,
  className,
}: {
  /** 远程设备 ID；传 'self' 表示本机。 */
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

/** 设备目录尚未就绪时，本机按 UA 先给出平台图标，避免分组标题图标跳变。 */
function fallbackSelfPlatform(): string | null {
  if (typeof navigator === 'undefined') return null;
  const ua = navigator.userAgent;
  if (/Mac/i.test(ua)) return 'darwin';
  if (/Win/i.test(ua)) return 'win32';
  if (/Linux/i.test(ua)) return 'linux';
  return null;
}
