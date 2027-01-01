import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { appLabel, platformLabel, relativeTime } from '@/components/settings/deviceLabels';
import { Tooltip } from '@/components/ui/tooltip';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { useAppNotRunningDevices } from '@/features/device-link/appNotRunningDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { untrustedTransportDevicesStore } from '@/features/device-link/untrustedTransportDevicesStore';
import { DeviceCardHeading } from '@/features/remote-connection-v2/DeviceCardHeading';
import { derivePeerNode } from '@/features/remote-connection-v2/topologyModel';
import {
  formatRtt,
  pathLabel,
  peerTransportLabel,
  protocolLabel,
} from '@/features/remote-connection-v2/topologyPresentation';
import { usePeerLinks } from '@/features/remote-connection-v2/usePeerLinks';
import type { DeviceLinkConnectionStatus } from '@/lib/ccAgent.types';
import { deviceDisplayName } from '@/lib/deviceName';
import { LinkedDeviceIcon } from './LinkedDeviceIcon';

const sessionStatusLabels = {
  connected: 'settings.devices.linkStatus.online',
  connecting: 'settings.devices.linkStatus.connecting',
  disconnected: 'settings.devices.linkStatus.stopped',
} as const;

export function useDeviceInfoName(deviceId: string, fallbackName?: string | null): string {
  const devices = useDeviceLinkDeviceList();
  const directoryName = devices?.find((peer) => peer.deviceId === deviceId)?.name.trim();
  return deviceDisplayName(
    deviceId,
    directoryName && directoryName !== deviceId ? directoryName : (fallbackName ?? undefined),
    devices ?? [],
  );
}

export function DeviceInfoTooltip({
  deviceId,
  fallbackName,
  connectionStatus,
  side = 'bottom',
  align = 'start',
  children,
}: {
  deviceId: string;
  fallbackName?: string | null;
  connectionStatus?: DeviceLinkConnectionStatus | null;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip.Provider>
      <Tooltip.Root open={open} onOpenChange={setOpen}>
        <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
        <Tooltip.Content
          side={side}
          align={align}
          className="w-72 break-normal max-w-[calc(100vw-1rem)] border-[var(--border-default)] bg-[var(--surface)] p-3 text-[var(--text-primary)]"
        >
          {open && (
            <DeviceInfoCard
              deviceId={deviceId}
              fallbackName={fallbackName}
              connectionStatus={connectionStatus}
            />
          )}
        </Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function DeviceInfoCard({
  deviceId,
  fallbackName,
  connectionStatus,
}: {
  deviceId: string;
  fallbackName?: string | null;
  connectionStatus?: DeviceLinkConnectionStatus | null;
}) {
  const { t } = useTranslation();
  const devices = useDeviceLinkDeviceList();
  const device = devices?.find((peer) => peer.deviceId === deviceId);
  const snapshot = usePeerLinks(true);
  const appNotRunning = useAppNotRunningDevices().has(deviceId);
  const unresponsive = useSyncExternalStore(
    unresponsiveDevicesStore.subscribe,
    unresponsiveDevicesStore.getSnapshot,
  );
  const untrustedTransport = useSyncExternalStore(
    untrustedTransportDevicesStore.subscribe,
    untrustedTransportDevicesStore.getSnapshot,
  );
  const node =
    device && snapshot.takenAt
      ? derivePeerNode(
          device,
          snapshot.links.find((link) => link.deviceId === deviceId),
          snapshot.agentNetRoutes?.find((route) => route.deviceId === deviceId),
          false,
          unresponsive.has(deviceId),
          untrustedTransport.has(deviceId),
        )
      : null;
  const name = useDeviceInfoName(deviceId, fallbackName);
  const hardware = [
    device?.deviceInfo?.modelLabel,
    device?.platform && platformLabel(device.platform),
    device?.appVersion && `${appLabel(device.app, t)} ${device.appVersion}`,
  ]
    .filter(Boolean)
    .join(' · ');
  const live = node?.status === 'direct' || node?.status === 'relay';
  const status = node
    ? live
      ? t(`settings.devices.status.${appNotRunning ? 'appNotRunning' : 'online'}`)
      : pathLabel(node, '', t)
    : connectionStatus && t(sessionStatusLabels[connectionStatus]);
  const rows: [string, string | false | null | undefined][] = [
    [t('settings.remoteControl.v2.popover.status'), status],
    [
      t('settings.remoteControl.v2.popover.path'),
      live && t(`settings.remoteControl.v2.group.${node.path}`),
    ],
    [
      t('settings.remoteControl.v2.popover.protocol'),
      live && [protocolLabel(node, t), peerTransportLabel(node, t)].filter(Boolean).join(' · '),
    ],
    [
      t('settings.remoteControl.v2.popover.latency'),
      live && node.rttMs !== null && formatRtt(node.rttMs, t),
    ],
    [
      t('settings.remoteControl.v2.popover.lastSeen'),
      node?.status === 'offline' && node.lastSeenAt && relativeTime(node.lastSeenAt, t),
    ],
  ];
  return (
    <>
      <DeviceCardHeading
        name={name}
        sub={hardware}
        platform={device?.platform ?? null}
        isMobile={isMobilePlatform(device?.platform)}
        icon={
          isMobilePlatform(device?.platform) ? undefined : (
            <LinkedDeviceIcon deviceId={deviceId} size={18} />
          )
        }
      />
      {rows.some(([, value]) => value) && (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 border-t border-[var(--border-default)] pt-2 text-12">
          {rows.map(
            ([label, value]) =>
              value && (
                <div className="contents" key={label}>
                  <dt className="text-[var(--text-secondary)]">{label}</dt>
                  <dd className="break-words text-right tabular-nums">{value}</dd>
                </div>
              ),
          )}
        </dl>
      )}
    </>
  );
}
