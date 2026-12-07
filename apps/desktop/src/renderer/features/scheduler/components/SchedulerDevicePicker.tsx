/**
 * SchedulerDevicePicker — 自动化页顶栏的「设备范围」选择器。
 * ---------------------------------------------------------------------------
 * 仅在存在可控远程设备（或当前作用域停在远程设备）时渲染；纯单机用户零额外噪音。
 * 外观对齐插件管理页的 PluginDevicePicker（secondary lg compact 胶囊 + DropdownMenu）：
 *   - 全部设备（聚合本机 + 所有在线可控远程设备）
 *   - 在线设备：本机 + 在线远程设备（图标 + 在线点 + 设备名 + 数量 / 同步态 / 失败）
 *   - 离线设备：独立分区、默认折叠，点击分组行展开（含离线与被拒设备），展开不关闭菜单
 */

import { useState } from 'react';
import { Ban, Check, ChevronDown, ChevronRight, Layers } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { DeviceIcon } from '@/features/remote-device/DeviceIcon';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import type { SchedulerRemoteDeviceInfo } from '../hooks/useMultiDeviceSchedules';
import {
  ALL_SCHEDULE_DEVICES,
  LOCAL_SCHEDULE_DEVICE,
  type SchedulerDeviceScope,
} from '../lib/schedulerTransport';

interface Props {
  scope: SchedulerDeviceScope;
  onSelect: (scope: SchedulerDeviceScope) => void;
  localDevice: { deviceId: string | null; name: string | null; platform: string | null };
  localCount: number;
  remoteDevices: readonly SchedulerRemoteDeviceInfo[];
  disabled?: boolean;
  /** inline：贴紧顶栏标题做面包屑式轻切换（默认）；pill：独立次级胶囊。 */
  variant?: 'inline' | 'pill';
}

export function SchedulerDevicePicker({
  scope,
  onSelect,
  localDevice,
  localCount,
  remoteDevices,
  disabled = false,
  variant = 'inline',
}: Props) {
  const { t } = useTranslation();
  const [offlineExpanded, setOfflineExpanded] = useState(false);

  // 无任何远程设备且当前在本机：不占位、不渲染。
  if (remoteDevices.length === 0 && scope === LOCAL_SCHEDULE_DEVICE) {
    return null;
  }

  const onlineRemoteDevices = remoteDevices.filter((d) => d.online && !d.revoked);
  const offlineRemoteDevices = remoteDevices.filter((d) => !d.online || d.revoked);

  const selectedRemote =
    scope !== LOCAL_SCHEDULE_DEVICE && scope !== ALL_SCHEDULE_DEVICES
      ? remoteDevices.find((d) => d.deviceId === scope) ?? null
      : null;

  const isAll = scope === ALL_SCHEDULE_DEVICES;
  const isLocal = scope === LOCAL_SCHEDULE_DEVICE;
  const localLabel = t('scheduler.devicePicker.thisComputer');

  const triggerLabel = isAll
    ? t('scheduler.devicePicker.allDevices')
    : isLocal
      ? localLabel
      : (selectedRemote?.name ?? scope);

  const selectedOffline = Boolean(selectedRemote && !selectedRemote.online);
  const anySyncing = isAll
    ? onlineRemoteDevices.some((d) => d.loading && !d.loadedOnce)
    : Boolean(selectedRemote?.online && selectedRemote.loading && !selectedRemote.loadedOnce);

  const loadedRemoteTotal = remoteDevices.reduce(
    (sum, device) => sum + (device.loadedOnce ? device.schedules.length : 0),
    0,
  );
  const allLoadedCount = localCount + loadedRemoteTotal;
  const hasAnyRemoteLoaded = remoteDevices.some((d) => d.loadedOnce);

  const renderRemoteDeviceItem = (device: SchedulerRemoteDeviceInfo) => {
    const isSelected = scope === device.deviceId;
    const muted = !device.online || device.revoked;
    return (
      <DropdownMenuItem
        key={device.deviceId}
        title={device.name}
        className={cn('gap-2', muted && 'text-[var(--text-tertiary)]')}
        onSelect={(event) => {
          if (device.revoked) {
            event.preventDefault();
            toast.info(t('scheduler.devicePicker.revokedHint', { name: device.name }));
            return;
          }
          onSelect(device.deviceId);
        }}
      >
        {device.revoked ? (
          <Ban size={14} strokeWidth={2} className="shrink-0" aria-hidden />
        ) : (
          <span className="relative inline-flex shrink-0 items-center justify-center">
            <DeviceIcon
              deviceId={device.deviceId}
              platform={device.platform}
              name={device.name}
              size={14}
            />
            {device.online && (
              <span
                aria-hidden
                className="absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full bg-[var(--remote-status-ready)] ring-1 ring-[var(--surface-elevated)]"
              />
            )}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate">{device.name}</span>
        {device.revoked ? (
          <span className="shrink-0 text-11 text-[var(--text-tertiary)]">
            {t('scheduler.devicePicker.revoked')}
          </span>
        ) : !device.online ? (
          <span className="shrink-0 text-11 text-[var(--text-tertiary)]">
            {t('scheduler.devicePicker.offline')}
          </span>
        ) : device.loading && !device.loadedOnce ? (
          <Spinner size={12} className="shrink-0 text-[var(--text-tertiary)]" />
        ) : device.error && !device.loadedOnce ? (
          <span className="shrink-0 text-11 text-[var(--text-tertiary)]">
            {t('scheduler.devicePicker.loadFailedShort')}
          </span>
        ) : device.loadedOnce ? (
          <span className="shrink-0 text-11 tabular-nums text-[var(--text-tertiary)]">
            {device.schedules.length}
          </span>
        ) : null}
        {isSelected && <Check size={14} className="shrink-0" aria-hidden />}
      </DropdownMenuItem>
    );
  };

  const isInline = variant === 'inline';
  const showOnlineDot = isInline && !isAll && !selectedOffline && !anySyncing;

  const triggerIcon = isAll ? (
    <Layers size={14} strokeWidth={1.8} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
  ) : isLocal ? (
    <DeviceIcon
      deviceId={localDevice.deviceId}
      platform={localDevice.platform}
      name={localDevice.name}
      size={14}
    />
  ) : (
    <DeviceIcon
      deviceId={selectedRemote?.deviceId ?? scope}
      platform={selectedRemote?.platform ?? null}
      name={selectedRemote?.name ?? scope}
      size={14}
    />
  );

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) setOfflineExpanded(false);
      }}
    >
      <DropdownMenuTrigger asChild>
        {isInline ? (
          <button
            type="button"
            disabled={disabled}
            aria-label={t('scheduler.devicePicker.ariaLabel', { device: triggerLabel })}
            title={
              selectedOffline
                ? `${triggerLabel} · ${t('scheduler.devicePicker.offline')}`
                : triggerLabel
            }
            className={cn(
              'inline-flex h-8 max-w-[240px] items-center gap-1.5 rounded-lg border border-transparent px-2.5',
              'text-14 font-medium text-[var(--msg-assistant-text)] transition-colors',
              'hover:border-[var(--border-default)] hover:bg-[var(--surface-hover)]',
              'data-[state=open]:border-[var(--border-default)] data-[state=open]:bg-[var(--surface-hover)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
              'disabled:pointer-events-none disabled:opacity-50',
            )}
          >
            {triggerIcon}
            <span className="min-w-0 truncate text-left">{triggerLabel}</span>
            {selectedOffline ? (
              <span className="shrink-0 text-11 font-normal text-[var(--text-tertiary)]">
                {t('scheduler.devicePicker.offline')}
              </span>
            ) : anySyncing ? (
              <Spinner size={12} className="shrink-0 text-[var(--text-tertiary)]" />
            ) : showOnlineDot ? (
              <span
                aria-hidden
                className="size-1.5 shrink-0 rounded-full bg-[var(--remote-status-ready)]"
              />
            ) : null}
            <ChevronDown size={12} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
          </button>
        ) : (
          <Button
            type="button"
            variant="secondary"
            size="lg"
            compact
            disabled={disabled}
            aria-label={t('scheduler.devicePicker.ariaLabel', { device: triggerLabel })}
            title={
              selectedOffline
                ? `${triggerLabel} · ${t('scheduler.devicePicker.offline')}`
                : triggerLabel
            }
            className="max-w-[240px] min-w-[148px] justify-start gap-2 [&>svg]:shrink-0"
          >
            {triggerIcon}
            <span className="min-w-0 flex-1 truncate text-left">{triggerLabel}</span>
            {selectedOffline ? (
              <span className="shrink-0 text-11 text-[var(--text-tertiary)]">
                {t('scheduler.devicePicker.offline')}
              </span>
            ) : anySyncing ? (
              <Spinner size={12} className="shrink-0 text-[var(--text-tertiary)]" />
            ) : null}
            <ChevronDown size={13} className="shrink-0 opacity-70" aria-hidden />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={isInline ? 'start' : 'end'}
        sideOffset={6}
        className="max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-[240px] max-w-[300px] overflow-y-auto"
      >
        <DropdownMenuLabel>{t('scheduler.devicePicker.heading')}</DropdownMenuLabel>
        <DropdownMenuItem
          className="gap-2"
          onSelect={() => onSelect(ALL_SCHEDULE_DEVICES)}
        >
          <Layers size={14} strokeWidth={1.8} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{t('scheduler.devicePicker.allDevices')}</span>
          {hasAnyRemoteLoaded && (
            <span className="shrink-0 text-11 tabular-nums text-[var(--text-tertiary)]">
              {allLoadedCount}
            </span>
          )}
          {isAll && <Check size={14} className="shrink-0" aria-hidden />}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="flex items-center justify-between text-11 font-medium text-[var(--text-tertiary)]">
          <span>{t('scheduler.devicePicker.onlineSection')}</span>
          <span className="tabular-nums">{1 + onlineRemoteDevices.length}</span>
        </DropdownMenuLabel>
        <DropdownMenuItem
          className="gap-2"
          onSelect={() => onSelect(LOCAL_SCHEDULE_DEVICE)}
        >
          <span className="relative inline-flex shrink-0 items-center justify-center">
            <DeviceIcon
              deviceId={localDevice.deviceId}
              platform={localDevice.platform}
              name={localDevice.name}
              size={14}
            />
            <span
              aria-hidden
              className="absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full bg-[var(--remote-status-ready)] ring-1 ring-[var(--surface-elevated)]"
            />
          </span>
          <span className="min-w-0 flex-1 truncate">
            {localDevice.name
              ? t('scheduler.devicePicker.thisComputerNamed', { name: localDevice.name })
              : localLabel}
          </span>
          <span className="shrink-0 text-11 tabular-nums text-[var(--text-tertiary)]">
            {localCount}
          </span>
          {isLocal && <Check size={14} className="shrink-0" aria-hidden />}
        </DropdownMenuItem>
        {onlineRemoteDevices.map(renderRemoteDeviceItem)}

        {offlineRemoteDevices.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="gap-1.5 text-12 font-medium text-[var(--text-tertiary)] focus:text-[var(--text-secondary)]"
              aria-expanded={offlineExpanded}
              onSelect={(event) => {
                // 展开/收起离线设备分组时保持下拉菜单打开，方便继续查看或点选。
                event.preventDefault();
                setOfflineExpanded((prev) => !prev);
              }}
            >
              {offlineExpanded ? (
                <ChevronDown size={12} strokeWidth={2} className="shrink-0" aria-hidden />
              ) : (
                <ChevronRight size={12} strokeWidth={2} className="shrink-0" aria-hidden />
              )}
              <span className="min-w-0 flex-1 truncate">
                {t('scheduler.devicePicker.offlineSection')}
              </span>
              <span className="shrink-0 text-11 tabular-nums text-[var(--text-tertiary)]">
                {offlineRemoteDevices.length}
              </span>
            </DropdownMenuItem>
            {offlineExpanded && offlineRemoteDevices.map(renderRemoteDeviceItem)}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
