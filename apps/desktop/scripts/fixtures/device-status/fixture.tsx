import { useTranslation } from 'react-i18next';
import { APP_NOT_RUNNING_CONFIRM_MS } from '@cindy/maker-shared/app-not-running-devices';
import type { PeerAppUpdateRequest, PeerAppUpdateStatus } from '@cindy/device-link';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { revokedDevicesStore } from '../../../src/renderer/features/device-link/revokedDevicesStore';
import { appNotRunningDevicesStore } from '../../../src/renderer/features/device-link/appNotRunningDevicesStore';
import { unresponsiveDevicesStore } from '../../../src/renderer/features/device-link/unresponsiveDevicesStore';
import { untrustedTransportDevicesStore } from '../../../src/renderer/features/device-link/untrustedTransportDevicesStore';
import { UpdateQueueMount } from '../../../src/renderer/features/remote-connection-v2/updateAll/UpdateQueueMount';
import { changeUpdateQueue } from '../../../src/renderer/features/remote-connection-v2/updateAll/updateQueueStore';
import { DeviceStatusModal } from '../../../src/renderer/features/remote-device/DeviceStatusModal';
import { openDeviceStatusModal } from '../../../src/renderer/features/remote-device/deviceStatusModalStore';
import { setCurrentAuthDeviceId } from '../../../src/renderer/lib/authDeviceIdStore';
import type { PeerAppUpdateReply, SelfHostedRelayCommand, SelfHostedRelayState } from '../../../src/shared/selfHostedRelay';
import { AppFrame, ctx, forbid, mountPage, subscription } from '../../ui-page/harness';
import { LATEST, ORG, SELF_ID, type Device } from './fleet';
import { RELAY_STATUS, buildScene } from './scenes';

const OWNER = 'fixture';
const scene = buildScene(ctx.case, ctx.locale.startsWith('zh'));
const { fleet } = scene;
const emit = (name: string, payload?: unknown) => (window as unknown as { __uiPage: { emit(name: string, payload: unknown): number } }).__uiPage.emit(name, payload);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const never = () => new Promise<never>(() => undefined);

setDataOwnerGeneration(scene.signedOut ? null : OWNER);
setCurrentAuthDeviceId(SELF_ID);
Object.assign(globalThis, {
  __uiPageAuth: {
    mode: scene.signedOut ? 'local' : 'cloud',
    dataOwnerId: scene.signedOut ? null : OWNER,
    isAuthenticated: !scene.signedOut,
    ownerBoundaryPending: false,
    deviceId: SELF_ID,
    user: scene.cloudAccount ? { id: ORG.member, orgId: ORG.id, membershipKind: 'org' } : null,
  },
});
localStorage.setItem(`cindy.remoteDevices.seen.v1:${OWNER}`, JSON.stringify({
  initialized: true, seenIds: fleet.devices.map((device) => device.deviceId).filter((id) => !fleet.fresh.includes(id)),
}));
if (scene.queue) changeUpdateQueue(() => scene.queue!);
for (const id of fleet.untrusted) untrustedTransportDevicesStore.apply(id, true);
for (const id of fleet.peerRevoked) revokedDevicesStore.markRevoked(id);
unresponsiveDevicesStore.replaceAll(fleet.unresponsive);
for (const id of fleet.appClosed) {
  appNotRunningDevicesStore.noteNotRunning(id);
  setTimeout(() => appNotRunningDevicesStore.noteNotRunning(id), APP_NOT_RUNNING_CONFIRM_MS);
}

function patchDevice(deviceId: string, patch: Partial<Device>): void {
  fleet.devices = fleet.devices.map((device) => (device.deviceId === deviceId ? { ...device, ...patch } : device));
  const device = fleet.devices.find((candidate) => candidate.deviceId === deviceId);
  if (device) emit('presence', { ...device, deviceName: device.name });
}

const patchStatus = (id: string, patch: Partial<PeerAppUpdateStatus>) => {
  const next = { ...fleet.updates.get(id)!, ...patch };
  fleet.updates.set(id, next);
  return next;
};

const DOWNLOAD_MS = 2_500;
const RESTART_MS = 2_500;
async function install(id: string): Promise<void> {
  patchStatus(id, { state: 'downloading', installing: true, idleInstall: undefined });
  await wait(DOWNLOAD_MS);
  patchStatus(id, { state: 'relaunching' });
  await wait(500);
  patchDevice(id, { online: false, lastSeenAt: new Date().toISOString() });
  await wait(RESTART_MS);
  patchStatus(id, {
    state: 'up-to-date', installing: undefined, currentVersion: LATEST, targetVersion: undefined, busy: false, activeTaskCount: 0,
  });
  patchDevice(id, { online: true, appVersion: LATEST, busy: false });
}

async function answerUpdate(id: string, request: PeerAppUpdateRequest): Promise<PeerAppUpdateReply> {
  await wait(scene.live ? 120 : 0);
  const status = fleet.updates.get(id);
  if (!status || !fleet.devices.find((device) => device.deviceId === id)?.online) return { ok: false, code: 'NOT_CONNECTED', message: '' };
  if (request.action === 'status') return { ok: true, result: status };
  if (request.action === 'cancel-idle-install') return { ok: true, result: patchStatus(id, { idleInstall: undefined }) };
  if (request.action === 'set-policy') {
    const { autoRelaunchOnIdle = status.autoRelaunchOnIdle, autoUpdateWindow = status.autoUpdateWindow } = request;
    return { ok: true, result: patchStatus(id, { autoRelaunchOnIdle, autoUpdateWindow }) };
  }
  if (request.whenIdle) {
    if (!status.busy) {
      void install(id);
      return { ok: true, result: fleet.updates.get(id) };
    }
    setTimeout(() => {
      patchStatus(id, { busy: false, activeTaskCount: 0 });
      fleet.tasks.delete(id);
      patchDevice(id, { busy: false });
      void install(id);
    }, 5_000);
    return { ok: true, result: patchStatus(id, { idleInstall: { targetVersion: request.expectedVersion, waitingFor: 'tasks', requestedBy: fleet.devices[0]!.name } }) };
  }
  void install(id);
  return { ok: true, result: { version: 1, accepted: true, state: 'downloading', targetVersion: request.expectedVersion } };
}

const relayState: SelfHostedRelayState = {
  available: true, agentNetEnabled: true, agentNetOnlyEncrypted: false, agentNetChangedBy: null, mode: 'official', connection: 'agent-net', relay: null, issue: null,
  host: { enabled: false, running: false, error: null, port: 47820, listenAll: false, externalUrl: null, suggestedUrls: [] },
  deployments: [], deployJob: null, bundledRelayVersion: '1.0.0', joinLink: null, pendingRequests: [], join: { status: 'idle' }, ...scene.relay,
};

const access = { control: true, desktop: true, accessibility: true, localNetwork: true, ssh: true, power: false, ...scene.access };
const linkState = () => ({
  remoteControlEnabled: access.control, keepAwake: false, remotePowerControlEnabled: access.power,
  linkStatus: scene.link?.status ?? 'online', connectionIssue: scene.link?.issue ?? null, standby: scene.link?.standby === true,
  identityConflict: scene.link?.twin ? { otherDeviceName: scene.link.twin, detectedAt: Date.now(), replaceBlockedBy: null } : null,
  controlledBy: fleet.visitors, revokedControllers: [], disabledControlDeviceIds: fleet.devices.filter((device) => !device.controlEnabled).map(({ deviceId }) => deviceId),
  unresponsiveDeviceIds: fleet.unresponsive, revokedByRemoteDeviceIds: fleet.peerRevoked,
});
const isLinked = ({ deviceId }: { deviceId: string }) =>
  scene.link?.status !== 'stopped' && fleet.devices.find((device) => device.deviceId === deviceId)?.online === true;
const traffic = (sent: number, received: number) => ({ 'device-link': { sent: 0, received: 0 }, 'agent-net': { sent, received } });
const sshState = () => ({
  supported: true, remoteControlEnabled: access.control, setting: access.ssh, defaultSetting: false, customized: access.ssh, cloudGuest: false, enabled: access.ssh && access.control,
  blocked: null, endpoint: { user: 'studio', port: 22, addresses: [{ kind: 'lan', host: 'studio.example.test' }], hostKeys: [] },
  devices: access.ssh ? [
    { deviceId: 'studio', fingerprint: 'SHA256:0000000000000000000000000000000000000000001', enrolledAt: Date.parse('2026-12-22T08:00:00Z'), active: true },
    { deviceId: 'build', fingerprint: 'SHA256:0000000000000000000000000000000000000000002', enrolledAt: Date.parse('2026-12-16T08:00:00Z'), active: true },
  ] : [],
  manualKeys: access.ssh ? [{ fingerprint: 'SHA256:0000000000000000000000000000000000000000003', label: 'office-server', addedAt: Date.parse('2026-12-10T08:00:00Z'), active: true }] : [],
  recordUnreadable: false, lastSessionCleanup: null, endsDeviceSessions: true,
});
const permission = (granted: boolean) => (granted ? 'granted' : 'denied');
const autoUpdate = () => {
  const own = fleet.updates.get(SELF_ID)!;
  return {
    autoRelaunchOnIdle: own.autoRelaunchOnIdle === true, autoUpdateWindow: own.autoUpdateWindow ?? null, isCustomized: false,
    defaultAutoRelaunchOnIdle: true, defaultAutoUpdateWindow: null, scheduledRelaunch: null, unattendedInstallSupported: true, timeZone: 'Asia/Shanghai',
  };
};

async function invoke(deviceId: string, channel: string, args: unknown[]): Promise<unknown> {
  if (channel === 'maker:machine:status') {
    return {
      capturedAt: new Date().toISOString(), cpu: { logicalCores: 10, busyPercent: 12, loadAverage1m: 1 }, memory: { totalBytes: 32 * 2 ** 30, availableBytes: 2 ** 34 },
      disk: null, idleSeconds: fleet.idleSeconds.get(deviceId) ?? null, onBattery: false, runningTasks: fleet.tasks.get(deviceId) ?? 0,
    };
  }
  const request = args[0] as { op?: string; peerDeviceId?: string };
  if (request?.op === 'sessions') return { sessions: fleet.sessions.get(deviceId) ?? [] };
  if (request?.op === 'forceStop') {
    fleet.sessions.set(deviceId, (fleet.sessions.get(deviceId) ?? []).filter((session) => request.peerDeviceId !== undefined && session.peerDeviceId !== request.peerDeviceId));
    return { stopped: true };
  }
  throw new Error(`[CHANNEL_NOT_ALLOWED] ${channel}`);
}

function open(): void {
  openDeviceStatusModal(scene.page);
  setTimeout(() => {
    for (const { id, online } of scene.presence ?? []) {
      const device = fleet.devices.find((candidate) => candidate.deviceId === id);
      if (device) emit('presence', { ...device, online, deviceName: device.name });
    }
  }, 400);
}

function Page() {
  const { t } = useTranslation();
  return (
    <AppFrame>
      <button type="button" className="m-auto text-13" onClick={open}>
        {t('remoteDevice.menu.devicesStatus')}
      </button>
      <DeviceStatusModal onOpenReleaseNotes={() => undefined} />
      {scene.live ? <UpdateQueueMount /> : null}
      <ToastContainer />
    </AppFrame>
  );
}

void mountPage({
  route: '/cc-agent/new',
  host: {
    ...(scene.windowsDesktop ? { platform: 'win32' } : {}),
    appVersion: fleet.devices[0]!.appVersion,
    clientEndpoints: { websiteUrl: 'https://cindy.example.test' },
    deviceLink: {
      cloudComputerEntry: async () => (scene.cloudAccount ? {
        enabled: true, membershipId: ORG.member, organizationId: ORG.id, canAdd: true, computer: { status: 'linked' },
        url: `https://console.example.test/console/orgs/${ORG.id}/personal/cloud`,
      } : null),
      cloudComputerList: async () => ({ supported: true, machines: fleet.machines, maxComputers: 8 }),
      cloudComputerPower: forbid('deviceLink.cloudComputerPower'),
      cloudComputerReconnect: forbid('deviceLink.cloudComputerReconnect'),
      cloudComputerHostUpdateStatus: async (id: string) => fleet.cloudUpdates.get(id),
      cloudComputerHostUpdate: forbid('deviceLink.cloudComputerHostUpdate'),
      listDevices: async () => {
        if (scene.listing === 'loading') return never();
        if (scene.listing === 'failed') throw new Error('[NETWORK_ERROR] offline');
        return { devices: fleet.devices };
      },
      getState: async () => {
        if (scene.unread) throw new Error('[DEVICE_LINK_TIMEOUT] state');
        return linkState();
      },
      getPeerLinks: async () => ({
        links: fleet.links.filter(isLinked),
        agentNetRoutes: fleet.routes.filter(isLinked),
        traffic: { last5m: traffic(262_144, 1_572_864), lastHour: traffic(5_242_880, 25_165_824), lastDay: traffic(50_331_648, 293_601_280) },
        relayProtocol: 'agent-net', relayTransport: 'udp', relayRttMs: linkState().linkStatus === 'online' ? 36 : null,
      }),
      invoke,
      getWolStatus: async () => fleet.wol,
      wakeDevice: async (deviceId: string) => {
        await wait(1_500);
        setTimeout(() => patchDevice(deviceId, { online: true }), 4_000);
        return { ok: true, proxyDeviceId: 'macmini', packetsSent: 3 };
      },
      remotePowerDevice: forbid('deviceLink.remotePowerDevice'),
      setWolTrustedProxy: forbid('deviceLink.setWolTrustedProxy'),
      setPeerPathPreference: async (deviceId: string, pathPreference: 'auto' | 'direct' | 'relay') => {
        fleet.routes = fleet.routes.map((route) => (route.deviceId === deviceId ? { ...route, pathPreference } : route));
      },
      setEnabled: async (enabled: boolean) => {
        access.control = enabled;
        return linkState();
      },
      setDeviceControlEnabled: async (deviceId: string, enabled: boolean) => {
        patchDevice(deviceId, { controlEnabled: enabled });
        return { deviceId, enabled };
      },
      setRemotePowerControlEnabled: async (enabled: boolean) => {
        access.power = enabled;
        return { remotePowerControlEnabled: enabled };
      },
      renameDevice: async (deviceId: string, name: string) => {
        patchDevice(deviceId, { name });
        return { deviceId, name };
      },
      deleteDevice: async (deviceId: string) => {
        fleet.devices = fleet.devices.filter((device) => device.deviceId !== deviceId);
        return { deviceId, deleted: true };
      },
      disconnectController: async (deviceId: string) => {
        fleet.visitors = fleet.visitors.filter((visitor) => visitor.deviceId !== deviceId);
        emit('controlled', { controllers: fleet.visitors });
      },
      disconnectAll: async () => {
        fleet.visitors = [];
        emit('controlled', { controllers: [] });
      },
      revoke: forbid('deviceLink.revoke'),
      restore: forbid('deviceLink.restore'),
      rejoin: forbid('deviceLink.rejoin'),
      onPeerLinksChanged: subscription('peerLinks'),
      onPresenceChanged: subscription('presence'),
      onStatusChanged: subscription('linkStatus'),
      onConnectionIssue: subscription('connectionIssue'),
      onOwnershipChanged: subscription('ownership'),
      onControlledState: subscription('controlled'),
      onControlTargetChanged: subscription('controlTarget'),
      onControlEnabledChanged: subscription('controlEnabled'),
      onDeviceDirectoryInvalidated: subscription('directory'),
      onIdentityConflict: subscription('identityConflict'),
      onRemotePowerControlChanged: subscription('remotePower'),
    },
    selfHostedRelay: {
      command: async (command: SelfHostedRelayCommand) => ({
        state: relayState,
        ...(command.type === 'peer-app-update' ? { peerUpdate: await answerUpdate(command.deviceId, command.request) } : {}),
        ...(command.type === 'self-app-update' ? { peerUpdate: await answerUpdate(SELF_ID, command.request) } : {}),
        ...(command.type === 'deployment-status' ? { deploymentStatus: RELAY_STATUS } : {}),
      }),
      onChanged: subscription('relayChanged'),
    },
    remoteDesktop: {
      state: async () => ({ enabled: access.desktop, ...scene.windowsDesktop }),
      permissions: async () => ({ screenRecording: 'granted', accessibility: permission(access.accessibility) }),
      openPermission: async () => { access.accessibility = true; },
      setEnabled: async (enabled: boolean) => { access.desktop = enabled; },
    },
    localNetwork: {
      status: async () => ({ access: permission(access.localNetwork) }),
      request: async () => {
        access.localNetwork = true;
        return { access: 'granted' };
      },
      onChanged: subscription('localNetwork'),
    },
    sshAccess: {
      read: async () => sshState(),
      setEnabled: async (enabled: boolean) => {
        access.ssh = enabled;
        return sshState();
      },
      onChanged: subscription('sshAccess'),
    },
    sshDeviceHosts: { read: async () => fleet.ssh, restore: async () => fleet.ssh, onChanged: subscription('sshDeviceHosts') },
    remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: subscription('sshStatus'), onHostsChanged: subscription('sshHosts') },
    unattendedService: { active: false, openAssistant: async () => 'unavailable' },
    getAutoUpdateSettings: async () => autoUpdate(),
    setAutoUpdateSettings: async (patch: Partial<PeerAppUpdateStatus>) => {
      patchStatus(SELF_ID, patch);
      return autoUpdate();
    },
    getActiveRemoteDesktopTargets: async () => scene.viewing ?? [],
    onActiveRemoteDesktopTargetsChanged: subscription('viewers'),
    openRemoteDesktop: async () => undefined,
    openDeviceTerminal: async () => undefined,
    openExternal: async () => ({ success: true }),
    maker: {},
  },
  render: () => <Page />,
});
