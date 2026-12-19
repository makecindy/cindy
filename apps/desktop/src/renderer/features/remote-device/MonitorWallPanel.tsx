import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowUpCircle,
  Bell,
  EyeOff,
  Loader2,
  Lock,
  Monitor,
  MonitorOff,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import {
  REMOTE_DESKTOP_THUMBNAIL_DEFAULT_INTERVAL_MS,
  REMOTE_DESKTOP_THUMBNAIL_MAX_CONCURRENCY,
  RemoteDesktopThumbnailWallController,
  type MonitorWallCardEntry,
} from '@cindy/device-link';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { canBeControlledPlatform } from '@/components/settings/myDevicesModel';
import {
  deviceInstanceSuffixes,
  formatDeviceInstanceName,
  isDevelopmentDevice,
} from '@/features/device-link/deviceInstanceIdentity';
import { deviceDisplayName } from '@/lib/deviceName';
import { PlatformGlyph } from '@/features/remote-connection-v2/PlatformGlyph';
import { DeviceInstanceLabel } from './DeviceInstanceLabel';

export interface MonitorWallPanelProps {
  active: boolean;
  accountKey: string | null;
  devices: readonly DeviceLinkDeviceView[];
  onOpenRemoteDesktop?: (deviceId: string, name: string) => Promise<void> | void;
}

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible',
  );
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onChange = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible;
}

function CardPlaceholder({
  entry,
  online,
}: {
  entry: MonitorWallCardEntry | undefined;
  online: boolean;
}) {
  const { t } = useTranslation();

  if (!online) {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 px-3 text-center text-[var(--text-tertiary)]">
        <MonitorOff size={20} aria-hidden />
        <span className="text-12">{t('remoteDesktop.monitorWall.status.offline')}</span>
      </div>
    );
  }

  const status = entry?.status ?? 'loading';
  if (status === 'loading' || status === 'idle') {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 px-3 text-center text-[var(--text-tertiary)]">
        <span className="inline-flex motion-safe:animate-spin">
          <Loader2 size={18} aria-hidden />
        </span>
        <span className="text-12">{t('remoteDesktop.monitorWall.status.loading')}</span>
      </div>
    );
  }

  if (status === 'locked') {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 px-3 text-center text-[var(--text-secondary)]">
        <Lock size={20} aria-hidden />
        <span className="text-12 font-medium">{t('remoteDesktop.monitorWall.status.locked')}</span>
      </div>
    );
  }

  if (status === 'privacy-covered') {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 px-3 text-center text-[var(--text-secondary)]">
        <EyeOff size={20} aria-hidden />
        <span className="text-12 font-medium">
          {t('remoteDesktop.monitorWall.status.privacyCovered')}
        </span>
      </div>
    );
  }

  if (status === 'sensitive-handoff') {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 px-3 text-center text-[var(--text-secondary)]">
        <Lock size={20} aria-hidden />
        <span className="text-12 font-medium">
          {t('remoteDesktop.aiBar.captureBlockedSensitive')}
        </span>
      </div>
    );
  }

  if (status === 'disabled') {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 px-3 text-center text-[var(--text-tertiary)]">
        <MonitorOff size={20} aria-hidden />
        <span className="text-12">{t('remoteDesktop.monitorWall.status.disabled')}</span>
      </div>
    );
  }

  if (status === 'permission-required') {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 px-3 text-center text-[var(--text-secondary)]">
        <ShieldAlert size={20} aria-hidden />
        <span className="text-12 font-medium">
          {t('remoteDesktop.monitorWall.status.permissionRequired')}
        </span>
      </div>
    );
  }

  if (status === 'upgrade-required') {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 px-4 text-center text-[var(--text-secondary)]">
        <ArrowUpCircle size={20} aria-hidden />
        <span className="text-12 font-medium">
          {t('remoteDesktop.monitorWall.status.upgradeRequired')}
        </span>
        <span className="text-11 text-[var(--text-tertiary)]">
          {t('remoteDesktop.monitorWall.status.upgradeRequiredHint')}
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center justify-center gap-1.5 px-3 text-center text-[var(--text-tertiary)]">
      <Monitor size={20} aria-hidden />
      <span className="text-12">{t('remoteDesktop.monitorWall.status.unavailable')}</span>
    </div>
  );
}

export function MonitorWallPanel({
  active,
  accountKey,
  devices,
  onOpenRemoteDesktop,
}: MonitorWallPanelProps) {
  const { t } = useTranslation();
  const docVisible = useDocumentVisible();
  const [refreshing, setRefreshing] = useState(false);

  const controllableDesktops = useMemo(
    () => devices.filter((d) => !d.isSelf && canBeControlledPlatform(d.platform)),
    [devices],
  );
  const instanceSuffixes = useMemo(() => deviceInstanceSuffixes(devices), [devices]);
  const onlineDesktopIds = useMemo(
    () => controllableDesktops.filter((d) => d.online).map((d) => d.deviceId),
    [controllableDesktops],
  );
  const onlineKey = onlineDesktopIds.join('\u0000');

  const controllerRef = useRef<RemoteDesktopThumbnailWallController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new RemoteDesktopThumbnailWallController({
      invoke: (deviceId, channel, args) =>
        window.electronAPI.deviceLink.invoke(deviceId, channel, args),
      intervalMs: REMOTE_DESKTOP_THUMBNAIL_DEFAULT_INTERVAL_MS,
      maxConcurrency: REMOTE_DESKTOP_THUMBNAIL_MAX_CONCURRENCY,
    });
  }
  const controller = controllerRef.current;

  useEffect(() => {
    return () => {
      controller.dispose();
    };
  }, [controller]);

  const effectiveVisible = active && docVisible && Boolean(accountKey);
  useEffect(() => {
    controller.setContext({
      visible: effectiveVisible,
      accountKey,
      deviceIds: onlineDesktopIds,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, effectiveVisible, accountKey, onlineKey]);

  const snapshots = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    void controller.refreshNow().finally(() => setRefreshing(false));
  }, [controller]);

  const openDesktop = useCallback(
    (deviceId: string, name: string) => {
      if (!active) return;
      const opener =
        onOpenRemoteDesktop ??
        ((id: string, title: string) => window.electronAPI.openRemoteDesktop({ deviceId: id, name: title }));
      void Promise.resolve(opener(deviceId, name)).catch(() => {
        toast.error(t('remoteDesktop.connectionError'));
      });
    },
    [active, onOpenRemoteDesktop, t],
  );

  return (
    <div
      data-testid="monitor-wall-panel"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--surface)]"
    >
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-default)] px-5 py-3">
        <div className="min-w-0">
          <p className="text-12 text-[var(--text-secondary)]">
            {t('remoteDesktop.monitorWall.subtitle', {
              online: onlineDesktopIds.length,
              total: controllableDesktops.length,
            })}
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          compact
          type="button"
          disabled={!effectiveVisible || onlineDesktopIds.length === 0 || refreshing}
          onClick={handleRefresh}
          data-testid="monitor-wall-refresh"
        >
          <span className={cn('inline-flex', refreshing && 'motion-safe:animate-spin')}>
            <RefreshCw size={13} aria-hidden />
          </span>
          {t('remoteDesktop.monitorWall.refresh')}
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {controllableDesktops.length === 0 ? (
          <div
            data-testid="monitor-wall-empty"
            className="flex h-48 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--border-default)] bg-[var(--surface-elevated)] px-6 text-center"
          >
            <Monitor size={22} className="text-[var(--text-tertiary)]" aria-hidden />
            <p className="text-13 font-medium text-[var(--text-primary)]">
              {t('remoteDesktop.monitorWall.emptyTitle')}
            </p>
            <p className="max-w-sm text-12 text-[var(--text-tertiary)]">
              {t('remoteDesktop.monitorWall.emptyDescription')}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            {controllableDesktops.map((device) => {
              const suffix = instanceSuffixes.get(device.deviceId);
              const development = isDevelopmentDevice(device);
              const baseName = deviceDisplayName(device.deviceId, device.name, suffix ? [] : devices);
              const actionName = formatDeviceInstanceName(baseName, suffix, development);
              const entry = snapshots[device.deviceId];
              const pendingHandoff = (entry?.attention?.pendingHandoffCount ?? 0) > 0;
              const pendingInteraction = (entry?.attention?.pendingInteractionCount ?? 0) > 0;
              const hasAttention = pendingHandoff || pendingInteraction;
              const canEnterDesktop = active && device.online && entry?.status !== 'disabled';

              return (
                <button
                  key={device.deviceId}
                  type="button"
                  data-testid={`monitor-wall-card-${device.deviceId}`}
                  disabled={!canEnterDesktop}
                  onClick={() => openDesktop(device.deviceId, actionName)}
                  className={cn(
                    'group flex flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] text-left transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    canEnterDesktop
                      ? 'cursor-pointer hover:border-[var(--settings-input-border-focus)]'
                      : 'cursor-default opacity-80',
                  )}
                >
                  <div className="relative flex aspect-video w-full items-center justify-center overflow-hidden bg-[var(--surface)]">
                    {device.online && entry?.status === 'ok' && entry.image ? (
                      <img
                        src={`data:image/${entry.image.format};base64,${entry.image.dataBase64}`}
                        alt={t('remoteDesktop.monitorWall.previewAlt', { name: actionName })}
                        className="h-full w-full object-contain"
                        draggable={false}
                      />
                    ) : (
                      <CardPlaceholder entry={entry} online={device.online} />
                    )}

                    {hasAttention ? (
                      <span
                        data-testid={`monitor-wall-attention-${device.deviceId}`}
                        className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-full bg-[var(--status-info)] px-2 py-0.5 text-11 font-medium text-[var(--accent-pure-cta-fg)]"
                      >
                        <Bell size={11} aria-hidden />
                        {pendingHandoff
                          ? t('remoteDesktop.monitorWall.badge.pendingHandoff')
                          : t('remoteDesktop.monitorWall.badge.pendingApproval')}
                      </span>
                    ) : null}
                  </div>

                  <div className="flex items-center justify-between gap-2 border-t border-[var(--border-default)] px-3 py-2.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <PlatformGlyph
                        platform={device.platform}
                        isMobile={false}
                        size={14}
                      />
                      <DeviceInstanceLabel
                        name={baseName}
                        suffix={suffix}
                        development={development}
                        className="text-13 font-medium text-[var(--text-primary)]"
                      />
                    </div>
                    <span
                      className={cn(
                        'shrink-0 text-11',
                        device.online
                          ? 'text-[var(--text-secondary)]'
                          : 'text-[var(--text-tertiary)]',
                      )}
                    >
                      {device.online
                        ? canEnterDesktop
                          ? t('remoteDesktop.monitorWall.openDesktop')
                          : t('remoteDesktop.monitorWall.status.disabled')
                        : t('remoteDesktop.monitorWall.status.offline')}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
