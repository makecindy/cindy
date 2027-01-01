import type { PeerAppUpdateStatus, RemoteDesktopActiveSession } from '@cindy/device-link';
import type { CloudComputerMachine, CloudHostUpdateStatusResult } from '../../../src/shared/cloudComputer';
import type { DeviceLinkWolStatusSnapshot } from '../../../src/shared/deviceLinkIpc';
import type { SshDeviceHostView } from '../../../src/shared/sshAccess';

export type Device = DeviceLinkDeviceView;
export type Link = DeviceLinkPeerLinkView;
export type Route = NonNullable<DeviceLinkPeerLinksSnapshot['agentNetRoutes']>[number];
export interface Visitor { deviceId: string; name: string; activity?: 'viewing' | 'executing' }

export const LATEST = '0.1.193';
export const SELF_ID = 'self';
export const ORG = { id: 'org-1', member: 'member-1' };
const HOUR = 60;
const DAY = 24 * HOUR;

export interface Peer {
  id: string;
  zh: string;
  en: string;
  platform?: string;
  model?: string;
  ram?: number;
  os?: string;
  version?: string;
  dev?: boolean;
  path?: 'direct' | 'relay' | 'connecting' | null;
  rtt?: number;
  encrypted?: boolean;
  away?: number;
  busy?: boolean;
  tasks?: number;
  sessions?: { peer: string; controlling: boolean }[];
  idleSeconds?: number;
  here?: 'using' | 'viewing' | 'executing';
  peerOff?: boolean;
  controlOff?: boolean;
  peerRevoked?: boolean;
  noDesktop?: boolean;
  problem?: 'identity' | 'unresponsive';
  appClosed?: boolean;
  fresh?: boolean;
  wake?: 'ready' | 'outdated' | 'none';
  power?: 'all' | 'off';
  ssh?: SshDeviceHostView['state'];
  service?: boolean;
  auto?: boolean;
  update?: Partial<PeerAppUpdateStatus> | 'unsupported';
  cloud?: Partial<CloudComputerMachine> & { zone: string; zoneZh: string };
  cloudUpdate?: Partial<CloudHostUpdateStatusResult>;
}

export interface Fleet {
  devices: Device[];
  links: Link[];
  routes: Route[];
  visitors: Visitor[];
  updates: Map<string, PeerAppUpdateStatus>;
  sessions: Map<string, RemoteDesktopActiveSession[]>;
  tasks: Map<string, number>;
  idleSeconds: Map<string, number>;
  wol: DeviceLinkWolStatusSnapshot;
  ssh: SshDeviceHostView[];
  machines: CloudComputerMachine[];
  cloudUpdates: Map<string, CloudHostUpdateStatusResult>;
  fresh: string[];
  untrusted: string[];
  unresponsive: string[];
  appClosed: string[];
  peerRevoked: string[];
}

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
export const cloudComputerId = (id: string) => {
  const code = [...id].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 0xffffffff, 7).toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${code}`;
};

const SYSTEMS: Record<string, string> = { darwin: '27.2', win32: '10.0.26200', linux: '6.8.0-90-generic', ios: '27.2' };

export const PEERS = {
  studio: { id: 'studio', zh: 'Mac Studio', en: 'Mac Studio', model: 'Mac Studio (M5 Ultra)', ram: 192, path: 'direct', rtt: 3, power: 'all', ssh: 'ready' },
  win: { id: 'win4090', zh: '台式机 4090', en: 'Desktop 4090', platform: 'win32', model: 'Windows PC', ram: 64, path: 'relay', rtt: 38 },
  mini: { id: 'macmini', zh: '客厅 Mac mini', en: 'Living Room Mac mini', model: 'Mac mini (M4)', ram: 24, path: 'direct', rtt: 8, power: 'all', ssh: 'ready' },
  phone: { id: 'iphone', zh: 'iPhone 18 Pro', en: 'iPhone 18 Pro', platform: 'ios', model: 'iPhone 18 Pro', path: 'relay', rtt: 62 },
  tablet: { id: 'ipad', zh: 'iPad Air', en: 'iPad Air', platform: 'ios', model: 'iPad Air', path: 'relay', rtt: 71 },
  build: { id: 'build', zh: '构建机', en: 'Build Server', platform: 'linux', ram: 64, path: 'relay', rtt: 326, noDesktop: true, service: true, ssh: 'ready' },
  laptop: { id: 'thinkpad', zh: 'ThinkPad X1', en: 'ThinkPad X1', platform: 'win32', model: 'ThinkPad X1 Carbon', ram: 32, path: 'relay', rtt: 44 },
  imac: { id: 'imac', zh: '会议室 iMac', en: 'Meeting Room iMac', model: 'iMac (24-inch)', os: '26.6', ram: 16, path: null },
  surface: { id: 'surface', zh: 'Surface Pro 9', en: 'Surface Pro 9', platform: 'win32', model: 'Surface Pro 9', ram: 16, path: 'relay', rtt: 58 },
  air: { id: 'air', zh: '新 MacBook Air', en: 'New MacBook Air', model: 'MacBook Air', ram: 16, path: 'direct', rtt: 5 },
  home: { id: 'oldmini', zh: '家里的 Mac mini', en: 'Home Mac mini', model: 'Mac mini (M2)', os: '26.6', ram: 16, path: 'relay', rtt: 210 },
  office: { id: 'office', zh: '公司台式机', en: 'Office PC', platform: 'win32', model: 'Windows PC', ram: 32, away: 24, wake: 'ready' },
  nas: { id: 'nas', zh: '群晖 NAS', en: 'Synology NAS', platform: 'linux', model: 'Synology NAS', ram: 8, away: 2 * DAY, wake: 'outdated', service: true },
  oldbook: { id: 'oldmbp', zh: '旧 MacBook Pro', en: 'Old MacBook Pro', model: 'MacBook Pro (13-inch)', os: '15.7', ram: 16, version: '0.1.142', away: 21 * DAY, wake: 'none' },
  handheld: { id: 'ally', zh: 'ROG Ally', en: 'ROG Ally', platform: 'win32', model: 'ROG Ally X', ram: 24, away: 5 * DAY, wake: 'none' },
  pi: { id: 'pi', zh: '树莓派', en: 'Raspberry Pi', platform: 'linux', model: 'Raspberry Pi 5', ram: 8, version: '0.1.150', away: 40 * DAY, wake: 'none', service: true },
} satisfies Record<string, Peer>;

export const cloudPeer = (id: string, zone: string, zoneZh: string, extra: Partial<Peer> = {}): Peer => ({
  id, zh: `云主机 · ${zoneZh}`, en: `Cloud ${zone}`, platform: 'linux', path: 'relay', rtt: 55, ssh: 'ready',
  ...extra,
  cloud: { zone, zoneZh, ...extra.cloud },
});

const updateStatus = (peer: Peer, version: string): PeerAppUpdateStatus => {
  const rest = {
    version: 1, currentVersion: version, platform: peer.platform ?? 'darwin',
    canManageAutoUpdate: !peer.service && !peer.cloud, unattendedInstallSupported: true,
    autoRelaunchOnIdle: peer.auto !== false, autoUpdateWindow: null, timeZone: 'Asia/Shanghai',
    runtimeKind: peer.service ? 'host' as const : 'desktop' as const,
    idleInstallSupported: true, idleBlockedBy: null,
  };
  if (peer.service || peer.update === 'unsupported' || peer.dev) return { ...rest, state: 'unsupported' };
  if (version === LATEST) return { ...rest, state: 'up-to-date', ...peer.update };
  return {
    ...rest, state: 'available', targetVersion: LATEST, busy: (peer.tasks ?? 0) > 0,
    activeTaskCount: peer.tasks ?? 0, idleBlockedBy: peer.tasks ? 'tasks' : null, ...peer.update,
  };
};

export function makeFleet(peers: readonly Peer[], zh: boolean, self: Partial<Device> & { status?: Partial<PeerAppUpdateStatus> } = {}): Fleet {
  const { status: selfStatus, ...selfDevice } = self;
  const name = (peer: Peer) => (zh ? peer.zh : peer.en);
  const selfName = zh ? '工作室 MacBook Pro' : 'Studio MacBook Pro';
  const fleet: Fleet = {
    devices: [{
      deviceId: SELF_ID, name: selfName, selfName, platform: 'darwin', appVersion: LATEST, lastSeenAt: null, online: true,
      busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: true,
      deviceInfo: { modelLabel: 'MacBook Pro (16-inch)', osVersion: '27.2', memoryGb: 48 }, ...selfDevice,
    }],
    links: [], routes: [], visitors: [], updates: new Map(), sessions: new Map(), tasks: new Map(), idleSeconds: new Map(),
    wol: { offlineTargets: {}, remotePowerEnabledDeviceIds: [], remotePowerDisabledDeviceIds: [], remotePowerActionsByDeviceId: {}, outdatedProxyDeviceIds: [] },
    ssh: [], machines: [], cloudUpdates: new Map(), fresh: [], untrusted: [], unresponsive: [], appClosed: [], peerRevoked: [],
  };
  const selfVersion = fleet.devices[0]!.appVersion ?? LATEST;
  fleet.updates.set(SELF_ID, { ...updateStatus({ id: SELF_ID, zh: '', en: '' }, selfVersion), ...selfStatus });

  for (const peer of peers) {
    const online = peer.away === undefined;
    const version = peer.dev ? '0.0.0' : peer.version ?? LATEST;
    if (!peer.cloud || peer.cloud.status !== 'creating') {
      fleet.devices.push({
        deviceId: peer.id, name: name(peer), platform: peer.platform ?? 'darwin', appVersion: version,
        lastSeenAt: online ? null : ago(peer.away!), online, busy: peer.busy ?? (peer.tasks ?? 0) > 0,
        remoteControlEnabled: !peer.peerOff && peer.platform !== 'ios', remoteDesktopEnabled: !peer.noDesktop,
        controlEnabled: !peer.controlOff, isSelf: false,
        deviceInfo: {
          ...(peer.model ? { modelLabel: peer.model } : {}),
          osVersion: peer.os ?? SYSTEMS[peer.platform ?? 'darwin'],
          ...(peer.ram ? { memoryGb: peer.ram } : {}),
        },
      });
    }
    if (online && peer.path) {
      const direct = peer.path === 'direct';
      const rtt = peer.rtt ?? null;
      const encrypted = peer.encrypted !== false;
      if (peer.path !== 'connecting') {
        fleet.links.push({ deviceId: peer.id, path: peer.path, rttMs: rtt, open: true, encrypted, sentAgoMs: null, receivedAgoMs: null });
      }
      if (encrypted) {
        fleet.routes.push({
          deviceId: peer.id, path: peer.path, rttMs: rtt, directRttMs: direct ? rtt : null,
          relayRttMs: direct ? 41 : rtt, pathPreference: 'auto', ...(direct ? { directTransport: 'udp' as const } : { peerRelayVia: 'udp' as const }),
        });
      }
    }
    if (peer.here) {
      fleet.visitors.push({ deviceId: peer.id, name: name(peer), ...(peer.here === 'using' ? {} : { activity: peer.here }) });
    }
    if (peer.sessions) {
      fleet.sessions.set(peer.id, peer.sessions.map(({ peer: peerDeviceId, controlling }) => ({ peerDeviceId, displayIds: ['1'], controlling, kind: 'desktop' })));
    }
    if (peer.tasks) fleet.tasks.set(peer.id, peer.tasks);
    fleet.idleSeconds.set(peer.id, peer.idleSeconds ?? 3_600);
    fleet.updates.set(peer.id, updateStatus(peer, version));
    if (peer.wake) {
      fleet.wol.offlineTargets[peer.id] = {
        deviceId: peer.id, canWake: peer.wake === 'ready', proxyDeviceIds: peer.wake === 'none' ? [] : ['macmini'],
        proxyUpdateRequired: peer.wake === 'outdated',
      };
    }
    if (peer.power === 'all') {
      fleet.wol.remotePowerEnabledDeviceIds.push(peer.id);
      fleet.wol.remotePowerActionsByDeviceId![peer.id] = ['sleep', 'restart', 'shutdown'];
    } else if (peer.power === 'off') fleet.wol.remotePowerDisabledDeviceIds!.push(peer.id);
    if (peer.ssh) {
      const alias = `cindy-${peer.id}`;
      fleet.ssh.push({ deviceId: peer.id, alias, hostId: alias, state: peer.ssh, reason: null, blocked: null });
    }
    if (peer.fresh) fleet.fresh.push(peer.id);
    if (peer.problem === 'identity') fleet.untrusted.push(peer.id);
    if (peer.problem === 'unresponsive') fleet.unresponsive.push(peer.id);
    if (peer.appClosed) fleet.appClosed.push(peer.id);
    if (peer.peerRevoked) fleet.peerRevoked.push(peer.id);
    if (peer.cloud) {
      const { zone, zoneZh, ...machine } = peer.cloud;
      const computerId = cloudComputerId(peer.id);
      fleet.machines.push({
        id: computerId, computerId, ...(machine.status === 'creating' ? {} : { deviceId: peer.id }), name: name(peer),
        runtime: 'host', region: peer.id, location: { id: peer.id, name: zone, nameZh: zoneZh },
        specs: { cpu: 4, ramGb: 8, diskGb: 80, transferGb: 1_000, publicIpv4: true, bandwidthMbps: 30 },
        monthlyPrice: 128, priceCurrency: 'CNY', status: 'linked',
        power: { state: 'running', revision: 3, failed: false, companyFunded: false },
        billing: { autoRenew: true, ceiling: 128, revision: 1, termEnd: '2027-01-18T00:00:00Z', renewalPrice: 128, lastStatus: 'paid', lastCompanyPaid: false },
        ...machine,
      });
      fleet.cloudUpdates.set(computerId, {
        supported: true, available: version !== LATEST, reason: null, latest: { version: LATEST }, operation: null, ...peer.cloudUpdate,
      });
    }
  }
  return fleet;
}
