/**
 * DeviceConnectionIndicator & NewDeviceArrivalNotice
 * ---------------------------------------------------------------------------
 * 取代旧版聊天输入框上方宽大的 ControlledBanner：
 *  1. DeviceConnectionIndicator：22px 极紧凑状态胶囊（语义圆点 + 在线设备数），
 *     嵌入左下角用户胶囊（窄轨在头像下方，侧栏完全隐藏时在顶栏右端）；点击直接打开
 *     DeviceStatusModal，悬停展示在线设备数与当前连入本机的设备名。
 *  2. NewDeviceArrivalNotice：仅在有未知新设备首次上线/连入时，在左下角锚定弹出一次
 *     轻量确认卡（侧栏隐藏时退回右下角），点「查看设备」或「知道了」后永久记入已见基线。
 */

import { useMemo, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { isScopedPeer } from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';

import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useAuth } from '@/contexts/AuthContext';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { DeviceIcon } from './DeviceIcon';

import { useControlledBy } from './ControlledBanner';
import { useNewDeviceArrival } from './deviceSeenRegistry';
import { openDeviceStatusModal } from './deviceStatusModalStore';

export interface RemoteDeviceSummary {
  available: boolean;
  onlineCount: number;
  totalCount: number;
  controlledBy: readonly { deviceId: string; name: string; activity?: 'viewing' | 'executing' }[];
  executingBy: readonly { deviceId: string; name: string; activity?: 'viewing' | 'executing' }[];
  viewingBy: readonly { deviceId: string; name: string; activity?: 'viewing' | 'executing' }[];
  hasNewArrival: boolean;
}

export function useRemoteDeviceSummary(): RemoteDeviceSummary {
  const { mode } = useAuth();
  const available = mode === 'cloud';
  const devices = useDeviceLinkDeviceList();
  const rawControlledBy = useControlledBy();
  const { pendingNewDevices } = useNewDeviceArrival();

  return useMemo(() => {
    if (!available) {
      return {
        available: false,
        onlineCount: 0,
        totalCount: 0,
        controlledBy: [],
        executingBy: [],
        viewingBy: [],
        hasNewArrival: false,
      };
    }
    const controlledBy = rawControlledBy.filter((c) => !isScopedPeer(c.deviceId));
    const executingBy = controlledBy.filter((c) => c.activity === 'executing');
    const viewingBy = controlledBy.filter((c) => c.activity !== 'executing');
    const others = (devices ?? []).filter((d) => !d.isSelf);
    const onlineIds = new Set(others.filter((d) => d.online).map((d) => d.deviceId));
    for (const c of controlledBy) onlineIds.add(c.deviceId);
    return {
      available: true,
      onlineCount: onlineIds.size,
      totalCount: Math.max(others.length, onlineIds.size),
      controlledBy,
      executingBy,
      viewingBy,
      hasNewArrival: pendingNewDevices.length > 0,
    };
  }, [available, devices, rawControlledBy, pendingNewDevices.length]);
}

interface DeviceConnectionIndicatorProps {
  /** sidebar: 左下角用户胶囊内; rail: 窄轨头像下; header: 侧栏完全收起时的顶栏右端。 */
  variant: 'sidebar' | 'rail' | 'header';
  className?: string;
}

export function DeviceConnectionIndicator({
  variant,
  className,
}: DeviceConnectionIndicatorProps) {
  const { t } = useTranslation();
  const summary = useRemoteDeviceSummary();

  if (!summary.available) return null;

  const isExecuting = summary.executingBy.length > 0;
  const isViewing = !isExecuting && summary.viewingBy.length > 0;
  const isControlled = isExecuting || isViewing;
  const dotColor = summary.hasNewArrival
    ? 'var(--remote-status-ready)'
    : isControlled
      ? 'var(--status-bar-accent)'
      : summary.onlineCount > 0
        ? 'var(--remote-status-ready)'
        : 'var(--remote-status-disconnected)';

  const primaryLine =
    summary.onlineCount > 0
      ? t('remoteDevice.indicator.tooltipOnline', { count: summary.onlineCount })
      : t('remoteDevice.indicator.tooltipNone');

  const secondaryLine =
    summary.executingBy.length === 1
      ? t('remoteDevice.indicator.tooltipExecutingOne', { name: summary.executingBy[0].name })
      : summary.executingBy.length > 1
        ? t('remoteDevice.indicator.tooltipExecutingMany', {
            name: summary.executingBy[0].name,
            count: summary.executingBy.length,
          })
        : summary.viewingBy.length === 1
          ? t('remoteDevice.indicator.tooltipViewingOne', { name: summary.viewingBy[0].name })
          : summary.viewingBy.length > 1
            ? t('remoteDevice.indicator.tooltipViewingMany', {
                name: summary.viewingBy[0].name,
                count: summary.viewingBy.length,
              })
            : t('remoteDevice.indicator.tooltipManage');

  const tooltip = (
    <div className="space-y-0.5">
      <div className="font-medium">{primaryLine}</div>
      <div className="opacity-80">{secondaryLine}</div>
    </div>
  );

  const pillStyle: CSSProperties | undefined = summary.hasNewArrival
    ? {
        borderColor: 'color-mix(in srgb, var(--status-success) 36%, transparent)',
        backgroundColor: 'color-mix(in srgb, var(--status-success) 12%, transparent)',
      }
    : undefined;

  return (
    <Tip text={tooltip} side={variant === 'header' ? 'bottom' : 'right'}>
      <button
        type="button"
        data-testid={`device-connection-indicator-${variant}`}
        aria-label={`${primaryLine} · ${secondaryLine}`}
        onClick={(e) => {
          e.stopPropagation();
          openDeviceStatusModal({ tab: 'devices' });
        }}
        style={
          variant === 'header'
            ? { ...pillStyle, WebkitAppRegion: 'no-drag' } as CSSProperties
            : pillStyle
        }
        className={cn(
          'device-status-pill',
          'inline-flex h-[22px] shrink-0 select-none items-center gap-1.5 rounded-full border px-2 text-11 font-medium tabular-nums transition-colors',
          'border-[var(--sidebar-user-card-border)] bg-[var(--sidebar-user-card-bg)] text-[var(--sidebar-user-card-text)]',
          'hover:bg-sidebar-item-hover',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          summary.onlineCount === 0 && !isControlled && 'opacity-75',
          variant === 'sidebar' && 'mr-1',
          className,
        )}
      >
        <span
          className={cn(
            'h-1.5 w-1.5 shrink-0 rounded-full',
            isExecuting && 'session-status-breathing',
          )}
          style={{ backgroundColor: dotColor }}
          aria-hidden
        />
        <span>{summary.onlineCount}</span>
      </button>
    </Tip>
  );
}

interface NewDeviceArrivalNoticeProps {
  /** 左侧栏当前是否展开可见，用于决定提醒卡锚定在左下角还是退回右下角。 */
  sidebarVisible: boolean;
}

export function NewDeviceArrivalNotice({ sidebarVisible }: NewDeviceArrivalNoticeProps) {
  const { t } = useTranslation();
  const { pendingNewDevices, acknowledgeAll } = useNewDeviceArrival();

  if (pendingNewDevices.length === 0) return null;

  const first = pendingNewDevices[0];
  const isMobile = isMobilePlatform(first.platform);
  const body =
    pendingNewDevices.length === 1
      ? t(
          first.controlling
            ? 'remoteDevice.newDeviceNotice.bodyControlling'
            : 'remoteDevice.newDeviceNotice.bodySingle',
          { name: first.name },
        )
      : t('remoteDevice.newDeviceNotice.bodyMultiple', {
          name: first.name,
          count: pendingNewDevices.length,
        });

  const handleView = () => {
    const ids = pendingNewDevices.map((d) => d.deviceId);
    acknowledgeAll();
    openDeviceStatusModal({
      tab: 'devices',
      focusDeviceId: first.deviceId,
      highlightNewIds: ids,
    });
  };

  return (
    <div
      role="status"
      data-testid="new-device-arrival-notice"
      className={cn(
        'fixed z-float w-[288px] max-w-[calc(100vw-24px)] rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3 shadow-[shadow:var(--shadow-menu)]',
        sidebarVisible ? 'bottom-[60px] left-3' : 'bottom-4 right-4',
      )}
      style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
    >
      <div className="flex items-start gap-2.5">
        <span
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--status-success)]"
          style={{ backgroundColor: 'color-mix(in srgb, var(--status-success) 12%, transparent)' }}
          aria-hidden
        >
          <DeviceIcon
            deviceId={first.deviceId}
            platform={first.platform}
            isMobile={isMobile}
            name={first.name}
            size={16}
          />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-13 font-medium text-[var(--text-primary)]">
              {t('remoteDevice.newDeviceNotice.title')}
            </span>
            <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 text-[var(--text-secondary)]">
              {t('remoteDevice.newDeviceNotice.onceBadge')}
            </span>
          </div>
          <p className="mt-1 text-12 leading-[1.45] text-[var(--text-secondary)]">{body}</p>
        </div>

        <button
          type="button"
          aria-label={t('remoteDevice.newDeviceNotice.dismiss')}
          onClick={acknowledgeAll}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <X size={13} aria-hidden />
        </button>
      </div>

      <div className="mt-2.5 flex items-center justify-end gap-1.5">
        <Button variant="secondary" size="sm" tone="quiet" compact type="button" onClick={acknowledgeAll}>
          {t('remoteDevice.newDeviceNotice.dismiss')}
        </Button>
        <Button variant="primary" size="sm" compact type="button" onClick={handleView}>
          {t('remoteDevice.newDeviceNotice.view')}
        </Button>
      </div>
    </div>
  );
}
