import type { SelfHostedRelayState } from '../../../src/shared/selfHostedRelay';
import type { DeviceStatusModalTab } from '../../../src/renderer/features/remote-device/deviceStatusModalStore';
import type {
  UpdateQueueItem,
  UpdateQueueState,
} from '../../../src/renderer/features/remote-connection-v2/updateAll/updateQueueState';
import {
  LATEST, PEERS, SELF_ID, cloudComputerId, cloudPeer, makeFleet, type Fleet, type Peer,
} from './fleet';

export interface Scene {
  fleet: Fleet;
  page?: { tab: DeviceStatusModalTab; focusDeviceId?: string };
  queue?: UpdateQueueState;
  link?: {
    status?: 'online' | 'connecting' | 'stopped';
    issue?: DeviceLinkConnectionIssuePayload;
    twin?: string;
    standby?: boolean;
  };
  access?: { control?: boolean; desktop?: boolean; accessibility?: boolean; localNetwork?: boolean; ssh?: boolean };
  windowsDesktop?: { windowsSupport: 'ready'; windowsPersistentApproval: boolean };
  relay?: Partial<SelfHostedRelayState>;
  listing?: 'loading' | 'failed';
  unread?: boolean;
  signedOut?: boolean;
  cloudAccount?: boolean;
  viewing?: string[];
  presence?: { id: string; online: boolean }[];
  live?: boolean;
}

const { studio, win, mini, phone, tablet, build, laptop, imac, surface, air, home, office, nas, oldbook, handheld, pi } = PEERS;
const old = (peer: Peer, version: string, extra: Partial<Peer> = {}): Peer => ({ ...peer, version, auto: false, ...extra });
const hongKong = cloudPeer('hk', 'Hong Kong', '香港');
const tokyo = cloudPeer('jp', 'Tokyo', '东京', {
  away: 9 * 24 * 60, path: null, cloud: { zone: 'Tokyo', zoneZh: '东京', power: { state: 'stopped', revision: 4, failed: false, companyFunded: false } },
});
const calm: Peer[] = [mini, win, phone, office];
const attention: Peer[] = [
  { ...studio, tasks: 2, sessions: [{ peer: SELF_ID, controlling: true }, { peer: 'ipad', controlling: false }] },
  { ...studio, id: 'studio-dev', dev: true, power: undefined, ssh: undefined },
  { ...win, tasks: 3 },
  old(mini, '0.1.186'),
  { ...phone, here: 'viewing' },
  tablet, build,
  { ...laptop, peerOff: true },
  { ...imac, problem: 'unresponsive' },
  { ...surface, problem: 'identity' },
  { ...air, fresh: true },
  home, hongKong, office, nas, oldbook, handheld, pi, tokyo,
];

const updating: Peer[] = [
  old(mini, '0.1.186'),
  old(home, '0.1.188'),
  { ...hongKong, version: '0.1.190' },
  old(studio, '0.1.190', { sessions: [{ peer: 'ipad', controlling: true }], update: { idleBlockedBy: 'remote' } }),
  old(win, '0.1.188', { tasks: 3, update: { idleBlockedBy: 'tasks' } }),
  phone, tablet, air,
  old(build, '0.1.185'),
  old(laptop, '0.1.188', { peerOff: true }),
  old(office, '0.1.188'),
  oldbook,
  handheld,
];
const SELF_OLD = { appVersion: '0.1.191', status: { autoRelaunchOnIdle: false } };
const QUEUED = ['macmini', 'oldmini', 'hk', 'studio', 'win4090'];

function updateScene(zh: boolean, steps: Record<string, Partial<UpdateQueueItem>>, extra: Partial<UpdateQueueState> = {}): Scene {
  const since = Date.now() - 90_000;
  const peers = updating.map((peer): Peer => {
    const step = steps[peer.id];
    if (step?.step === 'done') return { ...peer, version: LATEST, tasks: undefined, sessions: undefined, update: undefined };
    if (step?.reason === 'lost') return { ...peer, away: 4, path: null };
    if (step?.step === 'relaunching') return { ...peer, away: 0, path: null };
    return peer;
  });
  const items = QUEUED.map((id): UpdateQueueItem => ({
    id, ...(id === 'hk' ? { cloudId: cloudComputerId(id) } : {}),
    from: updating.find((peer) => peer.id === id)?.version ?? null, to: LATEST, step: 'queued', since, ...steps[id],
  }));
  const selfDone = extra.self?.done === true;
  return {
    fleet: makeFleet(peers, zh, selfDone ? {} : SELF_OLD),
    page: { tab: 'updates' },
    cloudAccount: true,
    queue: {
      version: 1, startedAt: since, on: true, proven: [LATEST], items, skipped: [], cancels: {},
      self: { from: '0.1.191', to: LATEST }, ...extra,
    },
  };
}

const done = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { step: 'done' as const }]));
const issue = (kind: DeviceLinkConnectionIssuePayload['kind'], extra: Partial<DeviceLinkConnectionIssuePayload> = {}): DeviceLinkConnectionIssuePayload =>
  ({ kind, at: Date.now(), ...extra });

const RELAY_ID = '7b1c2d3e-0000-4000-8000-000000000001';
const SPARE_RELAY_ID = '7b1c2d3e-0000-4000-8000-000000000002';
export const RELAY_STATUS = {
  online: true, devices: 5, onlineDevices: 4, certificateExpiresAt: '2027-03-01T00:00:00Z', agentNet: true, tenants: false,
};
const ownRelay = (zh: boolean): Partial<SelfHostedRelayState> => {
  const name = zh ? '我的服务器 · 香港' : 'My server in Hong Kong';
  const deployment = (relayId: string, label: string, address: string, active: boolean) => ({
    relayId, sshHostId: `host-${relayId.slice(-1)}`, address, baseUrl: `https://${address}`, name: label,
    relayVersion: '1.0.0', deployedAt: '2026-12-01T08:00:00Z', active, upgradeAvailable: !active,
  });
  return {
    mode: 'self-hosted',
    relay: { name, baseUrl: 'https://203.0.113.10', role: 'owner', origin: 'server', relayId: RELAY_ID },
    deployments: [
      deployment(RELAY_ID, name, '203.0.113.10', true),
      deployment(SPARE_RELAY_ID, zh ? '我的服务器 · 东京' : 'My server in Tokyo', '203.0.113.24', false),
    ],
    pendingRequests: [{
      requestId: 'request-1', deviceName: zh ? '会议室 iMac' : 'Meeting Room iMac', platform: 'darwin',
      verifyCode: '482 913', replacesExisting: false, verified: true,
    }],
  };
};

export function buildScene(name: string, zh: boolean): Scene {
  const fleet = (peers: readonly Peer[], self?: Parameters<typeof makeFleet>[2]) => makeFleet(peers, zh, self);
  switch (name) {
    case 'attention':
      return { fleet: fleet(attention), cloudAccount: true, presence: [{ id: 'iphone', online: true }] };
    case 'device':
      return { fleet: fleet(attention), cloudAccount: true, page: { tab: 'devices', focusDeviceId: 'studio' }, viewing: ['studio'] };
    case 'app-closed':
      return {
        fleet: fleet([{ ...mini, appClosed: true }, win, phone, office]),
        page: { tab: 'devices', focusDeviceId: 'macmini' },
      };
    case 'in-use':
      return {
        fleet: fleet([
          { ...tablet, here: 'using' }, { ...phone, here: 'viewing' },
          { ...studio, here: 'executing' }, mini, win, office,
        ]),
      };
    case 'wake':
      return {
        fleet: fleet([mini, win, phone, office, { ...imac, away: 180, path: null, wake: 'ready' }, nas, { ...pi, wake: 'none' }]),
        page: { tab: 'devices', focusDeviceId: 'office' },
      };
    case 'cloud':
      return {
        cloudAccount: true,
        page: { tab: 'devices', focusDeviceId: 'hk' },
        fleet: fleet([
          { ...hongKong, version: '0.1.190' },
          tokyo,
          cloudPeer('fra', 'Frankfurt', '法兰克福', { away: 1, path: null, cloud: { zone: 'Frankfurt', zoneZh: '法兰克福', power: { state: 'starting', revision: 5, failed: false, companyFunded: false } } }),
          cloudPeer('sin', 'Singapore', '新加坡', { path: null, cloud: { zone: 'Singapore', zoneZh: '新加坡', status: 'creating', power: undefined } }),
          cloudPeer('sv', 'Silicon Valley', '硅谷', { away: 200, path: null, cloud: { zone: 'Silicon Valley', zoneZh: '硅谷', reconnect: { expiresAt: null }, billing: { autoRenew: false, ceiling: 128, revision: 1, termEnd: '2027-01-02T00:00:00Z', renewalPrice: 128, lastStatus: 'paid', lastCompanyPaid: false } } }),
          cloudPeer('gz', 'Guangzhou', '广州', { away: 30, path: null, cloud: { zone: 'Guangzhou', zoneZh: '广州', status: 'blocked' } }),
          mini,
        ]),
      };
    case 'network':
      return {
        fleet: fleet(attention), cloudAccount: true, page: { tab: 'network' },
        presence: [{ id: 'iphone', online: true }, { id: 'office', online: false }, { id: 'air', online: true }],
      };
    case 'own-relay':
      return { fleet: fleet(calm), page: { tab: 'network' }, relay: ownRelay(zh) };
    case 'self-off':
      return { fleet: fleet(calm), page: { tab: 'this-device' }, access: { control: false } };
    case 'self-permission':
      return { fleet: fleet(calm), page: { tab: 'this-device' }, access: { accessibility: false, localNetwork: false } };
    case 'self-windows-persistent':
    case 'self-windows-session': {
      const selfName = zh ? '工作室电脑' : 'Studio PC';
      return {
        fleet: fleet(calm, { platform: 'win32', name: selfName, selfName, deviceInfo: { osVersion: '11', memoryGb: 32 } }),
        page: { tab: 'this-device' },
        windowsDesktop: { windowsSupport: 'ready', windowsPersistentApproval: name === 'self-windows-persistent' },
      };
    }
    case 'self-removed':
      return { fleet: fleet(calm), page: { tab: 'this-device' }, link: { status: 'stopped', issue: issue('device-removed', { rejoinable: true }) } };
    case 'self-twin':
      return { fleet: fleet(calm), page: { tab: 'this-device' }, link: { twin: zh ? '旧 MacBook Pro' : 'Old MacBook Pro' } };
    case 'relay-down':
      return { fleet: fleet(calm), page: { tab: 'network' }, link: { status: 'connecting', issue: issue('agent-net-relay-down') } };
    case 'update-ready':
      return { ...updateScene(zh, {}), queue: undefined };
    case 'update-running':
      return updateScene(zh, { ...done('macmini'), oldmini: { step: 'relaunching' }, hk: { step: 'updating' } });
    case 'update-waiting':
      return updateScene(zh, {
        ...done('macmini', 'oldmini', 'hk'),
        studio: { step: 'waiting', waitingFor: 'remote', onTarget: true, asked: true },
        win4090: { step: 'waiting', waitingFor: 'tasks', tasks: 3, onTarget: true, asked: true },
      });
    case 'update-halted':
      return updateScene(zh, { macmini: { step: 'failed', reason: 'lost' } }, { proven: [] });
    case 'update-failed':
      return updateScene(zh, { ...done('macmini', 'hk', 'studio', 'win4090'), oldmini: { step: 'failed', reason: 'download' } });
    case 'update-last':
      return updateScene(zh, done(...QUEUED));
    case 'update-done':
      return updateScene(zh, done(...QUEUED), { self: { from: '0.1.191', to: LATEST, done: true } });
    case 'live':
      return {
        live: true,
        fleet: fleet(
          [old(mini, '0.1.186'), old(home, '0.1.188'), old(studio, '0.1.190'), old(win, '0.1.188', { tasks: 2 }), phone],
          SELF_OLD,
        ),
        page: { tab: 'updates' },
      };
    case 'crowd':
      return {
        cloudAccount: true,
        fleet: fleet([
          ...attention,
          ...Array.from({ length: 12 }, (_, index): Peer => ({
            id: `test${index}`, zh: `测试机 ${String(index + 1).padStart(2, '0')}`, en: `Test PC ${String(index + 1).padStart(2, '0')}`,
            platform: index % 3 ? 'win32' : 'linux', ram: 32, path: 'relay', rtt: 40 + index * 6, tasks: index === 2 ? 5 : 0,
          })),
        ]),
        page: { tab: 'this-device' },
      };
    case 'empty':
      return { fleet: fleet([]), access: { ssh: false }, cloudAccount: true };
    case 'loading':
      return { fleet: fleet([]), listing: 'loading' };
    case 'failed':
      return { fleet: fleet([]), listing: 'failed' };
    case 'self-unread':
      return { fleet: fleet(calm), unread: true };
    case 'signed-out':
      return { fleet: fleet([]), signedOut: true };
    default:
      return { fleet: fleet(calm) };
  }
}
