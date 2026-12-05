import { Globe, MonitorOff, MonitorSmartphone } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { DeviceInfoTooltip } from '@/features/remote-device/DeviceInfoTooltip';
import { LinkedDeviceIcon } from '@/features/remote-device/LinkedDeviceIcon';
import type { DeviceLinkConnectionStatus } from '@/lib/ccAgent.types';

/**
 * 整件任务在远端(device-link 设备 / SSH 主机)。任务在本机、只有 Agent 在另一台电脑
 * 运行的不走这里:标识画在 Agent 图标上(VendorIcon remote 的信号波纹)。
 */
type RemoteProjectIconKind = 'device-link' | 'ssh';

interface RemoteProjectIconProps {
  kind: RemoteProjectIconKind;
  size?: number;
  strokeWidth?: number;
  connectionStatus?: DeviceLinkConnectionStatus | null;
  /** device-link 任务所在设备；传入后画这台电脑自己的图标（硬件形态 / 自定义 / 云主机）。 */
  deviceId?: string | null;
  /**
   * 悬停时弹出设备信息卡（与任务标题栏的设备指示器同一张卡）。仅 device-link 且已知 deviceId
   * 时生效；侧栏行本身可点击，触发器只响应悬停、不进 Tab 序，避免在行内嵌套可聚焦元素。
   */
  deviceInfo?: { fallbackName?: string | null } | boolean;
  className?: string;
}

/** Sidebar remote-project icon shared by project headers and remote session rows. */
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
  // 检测中(冷启动缓存 / relay 重连,尚未拿到权威快照):保留普通设备图标,只压低一档,
  // 不画 MonitorOff —— 那是「确认离线」的意思,启动头几秒画它会把每台电脑都画成掉线。
  const connecting = kind !== 'ssh' && connectionStatus === 'connecting';
  const Icon = disconnected ? MonitorOff : kind === 'device-link' ? MonitorSmartphone : Globe;
  // 已知设备时画它自己的图标，与设备菜单、设备分组标题一致；确认离线仍用 MonitorOff 表达状态。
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
  // 连接态不是 connected 时,同一行的收件箱快捷操作已被写保护收起(isRemoteSessionWriteBlocked),
  // 图标是这行唯一还在表达状态的东西:补一条读屏与悬停都读得到的说明,而不是纯装饰。
  const statusLabel =
    disconnected || connecting ? t('ccAgent.remoteSession.actionsUnavailable') : null;
  if (deviceInfo && kind === 'device-link' && deviceId) {
    // 信息卡已含连接状态，不再叠浏览器原生 title；读屏说明仍挂在触发器上。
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
