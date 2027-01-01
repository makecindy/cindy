import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { deviceLabel } from '@/components/settings/deviceLabels';
import { canBeControlledPlatform } from '@/components/settings/myDevicesModel';
import type { MyDevicesCloudSlot, MyDevicesStandaloneCloudCard } from '@/components/settings/MyDevicesPanel';
import {
  deviceInstanceSuffixes,
  formatDeviceInstanceName,
  isDevelopmentDevice,
} from '@/features/device-link/deviceInstanceIdentity';
import { isNonDevAppVersion } from '@/features/remote-connection-v2/peerAppUpdate';
import { derivePeerNode } from '@/features/remote-connection-v2/topologyModel';
import type { UpdatePlanDevice } from '@/features/remote-connection-v2/updateAll/updatePlan';
import type { ActiveController } from '@/hooks/useDeviceLinkSettings';
import { deviceDisplayName } from '@/lib/deviceName';
import type {
  DeviceLinkAgentNetPeerRouteView,
  DeviceLinkPeerLinkView,
} from '../../../../shared/deviceLinkIpc';
import type { SshDeviceHostView } from '../../../../shared/sshAccess';
import type { useDeviceWol } from '../useDeviceWol';
import type { RemoteDeviceActivitySnapshot } from '../useRemoteDeviceControlState';
import { mergeSessions, type StatusDevice, type StatusVisitor, type StatusWake, type Translate } from './statusModel';

export interface StatusDeviceSources {
  devices: readonly DeviceLinkDeviceView[];
  links: readonly DeviceLinkPeerLinkView[];
  routes: readonly DeviceLinkAgentNetPeerRouteView[];
  controlledBy: readonly ActiveController[];
  unresponsive: ReadonlySet<string>;
  appNotRunning: ReadonlySet<string>;
  untrusted: ReadonlySet<string>;
  revokedByPeer: ReadonlySet<string>;
  newIds: ReadonlySet<string>;
  cloud: MyDevicesCloudSlot | null;
  sshHosts: ReadonlyMap<string, SshDeviceHostView>;
  wol: Pick<ReturnType<typeof useDeviceWol>, 'offlineTargetOf' | 'wakePhaseById' | 'wakeFailedIds'>;
  activityById: Readonly<Record<string, RemoteDeviceActivitySnapshot>>;
  viewerIds: ReadonlySet<string>;
}

const NO_WAKE: StatusWake = { ready: false, phase: null, failed: false, blocked: null };

export function deviceTitle(
  device: DeviceLinkDeviceView,
  devices: readonly DeviceLinkDeviceView[],
  cloud: MyDevicesCloudSlot | null,
  suffix: string | undefined,
  t: Translate,
): string {
  return cloud?.displayName?.(device)
    ?? deviceLabel({ ...device, name: deviceDisplayName(device.deviceId, device.name, suffix ? [] : devices) }, t);
}

function wakeOf(device: DeviceLinkDeviceView, wol: StatusDeviceSources['wol']): StatusWake {
  const target = wol.offlineTargetOf(device.deviceId);
  const phase = wol.wakePhaseById[device.deviceId];
  return {
    ready: target?.canWake === true,
    phase: phase === 'waking' || phase === 'waiting' ? phase : null,
    failed: wol.wakeFailedIds.has(device.deviceId),
    blocked: !target || target.canWake ? null : target.proxyUpdateRequired ? 'outdated-proxy' : 'no-proxy',
  };
}

function standaloneDevice(card: MyDevicesStandaloneCloudCard): StatusDevice {
  return {
    id: card.deviceId,
    title: card.name,
    development: false,
    actionName: card.name,
    source: null,
    mobile: false,
    controllable: false,
    online: false,
    lastSeenAt: null,
    version: null,
    fresh: false,
    problem: null,
    appNotRunning: false,
    peerRevoked: false,
    peerAllows: true,
    iControl: true,
    here: null,
    sessions: [],
    viewerOpen: false,
    tasks: 0,
    busy: false,
    node: null,
    wake: NO_WAKE,
    cloud: card.machine ?? null,
    legacyCloud: card.machine
      ? null
      : { label: card.statusLabel, live: card.live, progress: card.progress === true },
    managedCloud: true,
    update: null,
    sshCommand: null,
    desktopReady: false,
    actionsReady: false,
  };
}

export function buildStatusDevices(sources: StatusDeviceSources, t: Translate): StatusDevice[] {
  const { devices, cloud, wol } = sources;
  const suffixes = deviceInstanceSuffixes(devices);
  const linkById = new Map(sources.links.map((link) => [link.deviceId, link]));
  const routeById = new Map(sources.routes.map((route) => [route.deviceId, route]));
  const hereById = new Map(sources.controlledBy.map((visitor) => [visitor.deviceId, visitor.activity ?? 'using'] as const));
  const selfId = devices.find((device) => device.isSelf)?.deviceId ?? null;
  const titleById = new Map(
    devices.map((device) => [
      device.deviceId,
      deviceTitle(device, devices, cloud, suffixes.get(device.deviceId), t),
    ]),
  );
  const nameOf = (deviceId: string) => titleById.get(deviceId) ?? deviceId.slice(0, 8);

  const listed = devices.filter((device) => !device.isSelf).map((device): StatusDevice => {
    const id = device.deviceId;
    const suffix = suffixes.get(id);
    const development = isDevelopmentDevice(device);
    const title = titleById.get(id)!;
    const mobile = isMobilePlatform(device.platform);
    const controllable = canBeControlledPlatform(device.platform, device.app);
    const managedCloud = cloud?.isManaged(id) === true;
    const node = derivePeerNode(
      device,
      linkById.get(id),
      routeById.get(id),
      hereById.has(id),
      sources.unresponsive.has(id),
      sources.untrusted.has(id),
    );
    const online = node.status !== 'offline';
    const machine = cloud?.machine?.({ deviceId: id, name: device.name }) ?? null;
    const status = machine ? null : cloud?.status(id) ?? null;
    const activity = sources.activityById[id];
    const ssh = sources.sshHosts.get(id);
    const viewerOpen = sources.viewerIds.has(id);
    return {
      id,
      title,
      ...(suffix ? { suffix } : {}),
      development,
      actionName: formatDeviceInstanceName(title, suffix, development),
      source: device,
      mobile,
      controllable,
      online,
      lastSeenAt: device.lastSeenAt,
      version: device.appVersion?.trim() || null,
      fresh: sources.newIds.has(id),
      problem: node.attention === 'identity-untrusted'
        ? 'identity'
        : node.attention === 'unresponsive' ? 'unresponsive' : null,
      appNotRunning: online && sources.appNotRunning.has(id),
      peerRevoked: sources.revokedByPeer.has(id),
      peerAllows: device.remoteControlEnabled,
      iControl: device.controlEnabled,
      here: online ? hereById.get(id) ?? null : null,
      sessions: online
        ? mergeSessions({
          sessions: activity?.sessions ?? [],
          sessionsSupported: activity?.sessionsSupported === true,
          viewerOpen,
          selfId,
          nameOf,
        })
        : [],
      viewerOpen,
      tasks: online ? activity?.runningTasks ?? 0 : 0,
      busy: device.busy,
      node,
      wake: online || mobile || managedCloud ? NO_WAKE : wakeOf(device, wol),
      cloud: machine,
      legacyCloud: status ? { label: status.label, live: status.live, progress: status.progress === true } : null,
      managedCloud,
      update: null,
      sshCommand: ssh?.alias && ssh.state === 'ready' && ssh.hostId !== null ? `ssh ${ssh.alias}` : null,
      desktopReady: device.online
        && device.remoteDesktopEnabled !== false
        && (cloud ? cloud.remoteDesktopReady(id) : true),
      actionsReady: device.online
        && cloud?.hideUniversalActions?.(id) !== true
        && cloud?.remoteActionsReady?.(id) !== false,
    };
  });
  const known = new Set(listed.map((device) => device.id));
  const standalone = (cloud?.standaloneCards ?? []).filter((card) => !known.has(card.deviceId));
  return [...listed, ...standalone.map(standaloneDevice)];
}

export function updatePlanDevices(
  devices: readonly StatusDevice[],
  cloud: MyDevicesCloudSlot | null,
): UpdatePlanDevice[] {
  return devices.flatMap((device): UpdatePlanDevice[] => {
    const { source, id } = device;
    if (!source || !device.controllable) return [];
    const cloudId = cloud?.hostUpdateComputerId?.(id) ?? undefined;
    if (!cloudId && (device.managedCloud || !isNonDevAppVersion(device.version))) return [];
    return [
      {
        id,
        online: source.online,
        version: device.version,
        block: device.peerRevoked
          ? 'peer-revoked'
          : !device.peerAllows
            ? 'peer-off'
            : !device.iControl
              ? 'control-off'
              : device.problem === 'identity' ? 'identity' : null,
        silent: device.problem === 'unresponsive',
        direct: device.node?.path === 'direct',
        busy: device.busy || device.tasks > 0,
        ...(cloudId ? { cloudId } : {}),
      },
    ];
  });
}

export function statusVisitors(
  controlledBy: readonly ActiveController[],
  nameOf: (deviceId: string) => string | undefined,
): StatusVisitor[] {
  return controlledBy.map((visitor) => ({
    id: visitor.deviceId,
    name: nameOf(visitor.deviceId) ?? visitor.name,
    here: visitor.activity ?? 'using',
  }));
}
