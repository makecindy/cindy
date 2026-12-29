import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { setCurrentAuthDeviceId } from '../../../src/renderer/lib/authDeviceIdStore';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { RemoteControlSection } from '../../../src/renderer/components/settings/RemoteControlSection';
import type { PeerAgentNetReply, SelfHostedRelayCommand } from '../../../src/shared/selfHostedRelay';
import { AppFrame, ctx, forbid, mountPage, subscription } from '../../ui-page/harness';

type Device = DeviceLinkDeviceView;
type Link = DeviceLinkPeerLinkView;

function device(partial: Partial<Device> & { deviceId: string; name: string }): Device {
  return {
    platform: 'darwin',
    appVersion: '1.4.0',
    lastSeenAt: null,
    online: true,
    busy: false,
    remoteControlEnabled: true,
    controlEnabled: true,
    isSelf: false,
    ...partial,
  };
}

const SELF = device({ deviceId: 'self', name: 'Studio Mac', selfName: 'Studio Mac', isSelf: true, deviceInfo: { modelLabel: 'Mac Studio' } });

function link(deviceId: string, path: Link['path'], rttMs: number | null, sent: number | null = null, received: number | null = null): Link {
  return { deviceId, path, rttMs, open: true, encrypted: true, sentAgoMs: sent, receivedAgoMs: received };
}

function scenario(name: string): { devices: Device[]; links: Link[]; relayRttMs: number | null } {
  if (name.startsWith('unattended')) {
    return {
      devices: [SELF, device({ deviceId: 'phone', name: 'iPhone', platform: 'ios' })],
      links: [link('phone', 'direct', 4)],
      relayRttMs: 15,
    };
  }
  if (name === 'rename-self') {
    return { devices: [
      device({ deviceId: 'self', isSelf: true, name: 'self', selfName: 'Office desktop', platform: 'win32' }),
      device({ deviceId: 'peer', name: 'MacBook Air' }),
    ], links: [link('peer', 'direct', 6)], relayRttMs: 18 };
  }
  if (name === 'traffic') {
    return {
      devices: [SELF, device({ deviceId: 'win', name: 'Work PC', platform: 'win32' }), device({ deviceId: 'mini', name: 'Mac mini' })],
      links: [link('win', 'direct', 9), { ...link('mini', 'relay', 15), encrypted: false }],
      relayRttMs: 25,
    };
  }
  if (name === 'app-nodes' || name === 'app-nodes-list') {
    return { devices: [SELF,
      device({ deviceId: 'friend', name: 'Friend Mac', app: 'cindy-friend', remoteControlEnabled: false }),
      device({ deviceId: 'future', name: 'Lab Mac', app: 'future-app', remoteControlEnabled: false }),
      device({ deviceId: 'offline-friend', name: 'Travel Mac', app: 'cindy-friend', online: false, remoteControlEnabled: false }),
      device({ deviceId: 'legacy', name: 'Legacy Cindy', remoteControlEnabled: false }),
    ], links: [link('friend', 'direct', 4), link('future', 'relay', 35)], relayRttMs: 18 };
  }
  if (name === 'empty') return { devices: [SELF], links: [], relayRttMs: 18 };
  if (name === 'narrow-relay') {
    return {
      devices: [SELF, device({ deviceId: 'relay-peer', name: 'Relay PC', platform: 'win32' })],
      links: [link('relay-peer', 'relay', 24)],
      relayRttMs: 25,
    };
  }
  if (name === 'fleet') {
    const devices: Device[] = [SELF];
    const links: Link[] = [];
    const direct = [
      ['Render Box', 'win32', 38],
      ['Home mini', 'darwin', 76],
      ['Travel MacBook', 'darwin', 76],
    ] as const;
    direct.forEach(([name, platform, rtt], i) => {
      devices.push(device({ deviceId: `dir${i}`, name, platform }));
      links.push(link(`dir${i}`, 'direct', rtt, i === 0 ? 300 : null, i === 0 ? 120 : null));
    });
    const relayed = [
      ['Build Server', 'win32', 85],
      ['Studio Mac Pro', 'darwin', 86],
      ['Office MacBook', 'darwin', 148],
      ['Cloud Runner', 'linux', 194],
      ['Lab mini', 'darwin', 286],
      ['Spare mini', 'darwin', 308],
      ['CI Linux', 'linux', 316],
    ] as const;
    relayed.forEach(([name, platform, rtt], i) => {
      devices.push(device({ deviceId: `rel${i}`, name, platform }));
      links.push(link(`rel${i}`, 'relay', rtt, i === 3 ? 900 : null, null));
    });
    for (let i = 0; i < 15; i++) {
      devices.push(device({ deviceId: `off${i}`, name: `Old device ${i + 1}`, platform: i % 2 ? 'win32' : 'darwin', online: false, lastSeenAt: '2026-10-20T08:00:00Z' }));
    }
    return { devices, links, relayRttMs: 25 };
  }
  if (name.startsWith('remote-switch')) {
    const enc = (l: Link, encrypted: boolean): Link => ({ ...l, encrypted });
    return {
      devices: [
        SELF,
        device({ deviceId: 'work', name: 'Work PC', platform: 'win32', deviceInfo: { modelLabel: 'ThinkPad X1' } }),
        device({ deviceId: 'build', name: 'Build Server', platform: 'linux' }),
        device({ deviceId: 'vault', name: 'Archive Server', platform: 'linux' }),
        device({ deviceId: 'lab', name: 'Lab Mac', deviceInfo: { modelLabel: 'Mac mini' } }),
        device({ deviceId: 'phone', name: 'iPhone', platform: 'ios' }),
        device({ deviceId: 'home', name: 'Home PC', platform: 'win32' }),
        device({ deviceId: 'air', name: 'MacBook Air', appVersion: '1.3.2', deviceInfo: { modelLabel: 'MacBook Air' } }),
        device({ deviceId: 'office', name: 'Office PC', platform: 'win32', remoteControlEnabled: false }),
        device({ deviceId: 'spare', name: 'Spare PC', platform: 'win32' }),
        device({ deviceId: 'mini', name: 'Mac mini', online: false, lastSeenAt: '2026-11-12T05:00:00Z' }),
      ],
      links: [
        enc(link('work', 'direct', 4), false),
        enc(link('build', 'direct', 3), true),
        enc(link('vault', 'direct', 5), true),
        enc(link('lab', 'direct', 2), false),
        enc(link('phone', 'direct', 18), false),
        enc(link('home', 'relay', 46), false),
        enc(link('air', 'relay', 52), false),
        enc(link('spare', 'direct', 6), false),
      ],
      relayRttMs: 21,
    };
  }
  if (name === 'relay-below' || name === 'relay-below-long-name') {
    const devices: Device[] = [name === 'relay-below-long-name'
      ? { ...SELF, name: 'Conference Room Editing Workstation', selfName: 'Conference Room Editing Workstation' }
      : SELF];
    const links: Link[] = [];
    const direct = [
      ['design', 'Design Mac', 'darwin', 1], ['office', 'Office Mac', 'darwin', 5], ['workshop', 'Workshop Mac', 'darwin', 1],
      ['laptop', 'Spare MacBook', 'darwin', 260], ['work-pc', 'Work PC', 'win32', 9], ['vm', 'Linux VM', 'linux', 354],
    ] as const;
    for (const [id, name, platform, rtt] of direct) {
      devices.push(device({ deviceId: id, name, platform }));
      links.push(link(id, 'direct', rtt));
    }
    devices.push(device({ deviceId: 'cloud', name: '云端 Cindy', platform: 'linux' }));
    links.push({ ...link('cloud', 'direct', 12), encrypted: false });
    devices.push(device({ deviceId: 'small-pc', name: 'Small PC' }), device({ deviceId: 'friend-phone', name: 'iPhone', platform: 'ios', app: 'cindy-friend' }));
    links.push(link('small-pc', 'relay', 25), link('friend-phone', 'relay', 58));
    for (let i = 0; i < 2; i++) devices.push(device({ deviceId: `off${i}`, name: `Old device ${i + 1}`, online: false, lastSeenAt: '2026-11-20T08:00:00Z' }));
    return { devices, links, relayRttMs: 9 };
  }
  if (name === 'split-direct') {
    const devices: Device[] = [SELF];
    const links: Link[] = [];
    for (let i = 0; i < 9; i++) {
      devices.push(device({ deviceId: `dir${i}`, name: `Desk ${i + 1}`, platform: i % 2 ? 'win32' : 'darwin' }));
      links.push(link(`dir${i}`, 'direct', 3 + i));
    }
    devices.push(device({ deviceId: 'rel0', name: 'Office PC', platform: 'win32' }), device({ deviceId: 'idle', name: 'Studio mini' }), device({ deviceId: 'attention', name: 'Lab PC', remoteControlEnabled: false }));
    links.push(link('rel0', 'relay', 64));
    return { devices, links, relayRttMs: 25 };
  }
  if (name === 'many') {
    const devices: Device[] = [SELF];
    const links: Link[] = [];
    for (let i = 0; i < 20; i++) {
      const id = `d${i}`;
      const kind = i % 5;
      const platform = i % 3 === 0 ? 'win32' : i % 3 === 1 ? 'darwin' : 'linux';
      if (kind === 0) {
        devices.push(device({ deviceId: id, name: `Desk ${i}`, platform }));
        links.push(link(id, 'direct', 2 + i));
      } else if (kind === 1) {
        devices.push(device({ deviceId: id, name: `Office ${i}`, platform }));
        links.push(link(id, 'relay', 40 + i * 3));
      } else if (kind === 2) {
        devices.push(device({ deviceId: id, name: `Lab ${i}`, platform }));
      } else if (kind === 3) {
        devices.push(device({ deviceId: id, name: `Home ${i}`, platform, remoteControlEnabled: false }));
      } else {
        devices.push(device({ deviceId: id, name: `Old ${i}`, platform, online: false, lastSeenAt: '2026-11-01T08:00:00Z' }));
      }
    }
    return { devices, links, relayRttMs: 22 };
  }
  return {
    devices: [
      SELF,
      device({ deviceId: 'win', name: 'Work PC', platform: 'win32', deviceInfo: { modelLabel: 'ThinkPad X1' } }),
      device({ deviceId: 'mini', name: 'Mac mini', busy: true, deviceInfo: { modelLabel: 'Mac mini' } }),
      device({ deviceId: 'nas', name: 'Home server', platform: 'linux' }),
      device({ deviceId: 'book', name: 'MacBook Air', remoteControlEnabled: false }),
      device({ deviceId: 'phone', name: 'iPhone', platform: 'ios' }),
      device({ deviceId: 'pixel', name: 'Pixel', platform: 'android' }),
      device({ deviceId: 'old', name: 'Old laptop', platform: 'win32', online: false, lastSeenAt: '2026-10-30T12:00:00Z' }),
      device({ deviceId: 'old2', name: 'Spare PC', platform: 'win32', online: false, lastSeenAt: '2026-09-02T12:00:00Z' }),
    ],
    links: [
      link('win', 'direct', 3.252, 200, 400),
      link('mini', 'direct', 1),
      link('nas', 'relay', 96.752, null, 600),
    ],
    relayRttMs: 24.752,
  };
}

const scene = ctx.case === 'narrow-fleet' ? 'fleet' : ctx.case;
const data = scenario(scene);
const encryptedRefusal = ctx.case === 'rejoin-guidance-encrypted';
const refusal = ctx.case === 'rejoin-guidance' || encryptedRefusal;
const longName = 'Notebook'.repeat(8);
if (refusal) {
  setDataOwnerGeneration('fixture');
  setCurrentAuthDeviceId(SELF.deviceId);
  data.devices = [{ ...SELF, name: longName }, ...data.devices.filter(d => ['win', 'phone'].includes(d.deviceId))];
  data.links = [];
}
if (ctx.case === 'narrow-fleet') {
  data.links = data.links.map((link) => {
    if (link.deviceId === 'dir0') return { ...link, encrypted: false };
    if (link.deviceId === 'rel6') return { ...link, encrypted: undefined };
    return link;
  });
}
const defaultRoutes: NonNullable<DeviceLinkPeerLinksSnapshot['agentNetRoutes']> = ctx.case === 'default' ? [
  { deviceId: 'mini', path: 'direct', rttMs: 1 },
  { deviceId: 'pixel', path: 'connecting', rttMs: null },
] : [];
if (ctx.case === 'default') data.links = data.links.filter((link) => link.deviceId !== 'mini');
const PEER_RELAY_VIA: Record<string, 'udp' | 'websocket' | null> = {
  nas: 'websocket', 'relay-peer': 'websocket', rel2: 'websocket', rel5: null, future: null, 'friend-phone': null,
};
function agentNetRoutes(): DeviceLinkPeerLinksSnapshot['agentNetRoutes'] {
  const legs = data.links.flatMap((link) => {
    if (link.path !== 'relay' || link.encrypted !== true) return [];
    const via = link.deviceId in PEER_RELAY_VIA ? PEER_RELAY_VIA[link.deviceId] : 'udp';
    return via ? [{ deviceId: link.deviceId, path: 'relay' as const, rttMs: link.rttMs, peerRelayVia: via }] : [];
  });
  const routes = [...defaultRoutes, ...legs];
  return routes.length ? routes : undefined;
}
if (ctx.case === 'remote-switch-controller-strict') data.links = data.links.filter((l) => l.encrypted);
const selfEncrypted = ctx.case !== 'self-device-link';
if (!selfEncrypted) for (const l of data.links) l.encrypted = false;
const removed = ctx.case === 'removed-rejoin';
const peerPlan: Record<string, { status?: 'unsupported' | 'NOT_SIGNED_IN' | 'SECURE_STORAGE_UNAVAILABLE' | 'RELAY_IDENTITY_MISSING'; agentNetFails?: boolean; onlyEncrypted?: boolean; relayOnly?: boolean }> =
  ctx.case.startsWith('remote-switch')
    ? {
        air: { status: 'unsupported' },
        spare: { status: 'RELAY_IDENTITY_MISSING' },
        build: { onlyEncrypted: ctx.case !== 'remote-switch-controller-strict' },
        vault: { relayOnly: true },
        [ctx.case === 'remote-switch' ? 'home' : 'lab']: { agentNetFails: true },
      }
    : {};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pendingDeadline = new Map<string, number>();
async function simulatePeer(command: Extract<SelfHostedRelayCommand, { type: 'peer-agent-net' }>): Promise<PeerAgentNetReply> {
  const plan = peerPlan[command.deviceId] ?? {};
  const link = data.links.find((l) => l.deviceId === command.deviceId);
  const request = command.request;
  await wait(request.action === 'status' ? 800 : 300);
  if (plan.status === 'unsupported') return { ok: false, code: 'CHANNEL_NOT_ALLOWED', message: 'channel not allowed remotely' };
  if (request.action === 'status') {
    return { ok: true, controllerBlock: ctx.case === 'remote-switch-controller-strict' ? 'ENCRYPTION_REQUIRED' : null,
      result: { version: 1, enabled: link?.encrypted === true, encrypted: link?.encrypted === true,
      disableBlocked: plan.relayOnly ? 'V2_ONLY_RELAY' : null,
      onlyEncrypted: plan.onlyEncrypted === true, blocked: plan.status ?? null, pending: (pendingDeadline.get(command.deviceId) ?? 0) > Date.now() } };
  }
  if (request.action === 'confirm') {
    if (pendingDeadline.has(command.deviceId) && Date.now() > pendingDeadline.get(command.deviceId)!) {
      return { ok: false, code: 'IPC_ERROR', message: '[AGENT_NET_SWITCH_STALE] agent-net switch failed' };
    }
    if (!link?.open) return { ok: false, code: 'NOT_CONNECTED', message: 'reconnecting' };
    if (link.encrypted !== true) return { ok: false, code: 'IPC_ERROR', message: '[AGENT_NET_SWITCH_NOT_ON_AGENT_NET] agent-net switch failed' };
    pendingDeadline.delete(command.deviceId);
    return { ok: true, result: { version: 1, switchId: request.switchId, confirmed: true } };
  }
  if (!request.enabled && ctx.case === 'remote-switch-controller-strict') return { ok: false, code: 'IPC_ERROR', message: '[AGENT_NET_SWITCH_CONTROLLER_ENCRYPTION_REQUIRED] controller requires encryption' };
  if (!request.enabled && plan.relayOnly) return { ok: false, code: 'IPC_ERROR', message: '[AGENT_NET_SWITCH_V2_ONLY_RELAY] network requires encryption' };
  if (!request.enabled && plan.onlyEncrypted) return { ok: false, code: 'IPC_ERROR', message: '[AGENT_NET_SWITCH_ENCRYPTION_REQUIRED] target requires encryption' };
  if (request.enabled && plan.status) return { ok: false, code: 'IPC_ERROR', message: '[AGENT_NET_SWITCH_NOT_READY] agent-net switch failed' };
  if (link) {
    setTimeout(() => { link.open = false; }, 300);
    setTimeout(() => { link.open = true; link.encrypted = request.enabled && !plan.agentNetFails; }, 1_500);
  }
  const confirmWithinMs = request.enabled ? (plan.agentNetFails ? 4_000 : 60_000) : null;
  if (confirmWithinMs) pendingDeadline.set(command.deviceId, Date.now() + confirmWithinMs);
  return { ok: true, result: { version: 1, switchId: request.switchId, enabled: request.enabled, confirmWithinMs } };
}
if (ctx.case === 'default' && data.links[0]) data.links[0].encrypted = false;
const cloudComputer = ctx.case === 'cloud-computer';
if (cloudComputer) (globalThis as { __uiPageAuthUser?: unknown }).__uiPageAuthUser = { id: 'member-1', orgId: 'org-1', membershipKind: 'org' };

void mountPage({
  route: '/settings?tab=remote-control',
  host: {
    ...(ctx.case.startsWith('unattended') ? {
      unattendedService: {
        active: ctx.case !== 'unattended',
        openAssistant: async () => 'unavailable' as const,
      },
    } : {}),
    deviceLink: {
      cloudComputerEntry: async () => (cloudComputer ? {
        enabled: true, membershipId: 'member-1', organizationId: 'org-1',
        url: 'https://console.example.test/console/orgs/org-1/personal/cloud', computer: { status: 'linked' }, canAdd: true,
      } : null),
      listDevices: async () => encryptedRefusal ? { devices: [], encryptedOnly: true } : refusal ? {
        devices: data.devices,
        accountDirectory: true,
        displayBudget: { remainingMs: 30000 },
        rejoinHints: { target: longName, computers: ['Work PC'], phones: ['iPhone'], uncertain: false },
      } : ({ devices: removed ? data.devices.filter((d) => !d.isSelf) : data.devices }),
      getState: async () => ({
        remoteControlEnabled: ctx.case !== 'empty' && ctx.case !== 'unattended-off',
        keepAwake: false,
        linkStatus: removed ? 'stopped' : 'online',
        connectionIssue: removed ? { kind: 'device-removed', closeCode: 4410, at: Date.now(), rejoinable: true } : null,
        standby: false,
        controlledBy: ctx.case === 'default' ? [{ deviceId: 'win', name: 'Work PC' }] : [],
        revokedControllers: [],
        disabledControlDeviceIds: [],
        unresponsiveDeviceIds: [],
      }),
      getPeerLinks: async () => ({
        links: data.links,
        traffic: {
          last5m: { 'device-link': { sent: 0, received: 0 }, 'agent-net': { sent: 131072, received: 524288 } },
          lastHour: { 'device-link': { sent: 524288, received: 1048576 }, 'agent-net': { sent: 2097152, received: 8388608 } },
          lastDay: { 'device-link': { sent: 8388608, received: 25165824 }, 'agent-net': { sent: 33554432, received: 100663296 } },
        },
        agentNetRoutes: agentNetRoutes(),
        relayProtocol: selfEncrypted ? 'agent-net' : 'device-link',
        relayTransport: selfEncrypted && scene !== 'fleet' ? 'udp' : 'websocket',
        relayRttMs: data.relayRttMs,
      }),
      onPeerLinksChanged: subscription('peerLinks'),
      onPresenceChanged: subscription('presence'),
      onStatusChanged: subscription('linkStatus'),
      onConnectionIssue: subscription('connectionIssue'),
      onOwnershipChanged: subscription('ownership'),
      onControlledState: subscription('controlled'),
      onControlTargetChanged: subscription('controlTarget'),
      ...(ctx.case.startsWith('unattended') ? {
        setRemoteTerminalEnabled: forbid('deviceLink.setRemoteTerminalEnabled'),
        setRemotePowerControlEnabled: forbid('deviceLink.setRemotePowerControlEnabled'),
      } : {}),
      setEnabled: forbid('deviceLink.setEnabled'),
      renameDevice: ctx.case === 'rename-self' ? async (deviceId: string, name: string) => {
        data.devices = data.devices.map((d) => d.deviceId === deviceId ? { ...d, name } : d);
        return { deviceId, name };
      } : forbid('deviceLink.renameDevice'),
      deleteDevice: async (deviceId: string) => {
        const index = data.devices.findIndex((d) => d.deviceId === deviceId && !d.online && !d.isSelf);
        if (index >= 0) data.devices.splice(index, 1);
        return { deviceId, deleted: index >= 0 };
      },
      rejoin: refusal ? async () => {
        if (encryptedRefusal) throw new Error('[AGENT_NET_REJOIN_REQUIRES_APPROVAL] AGENT_NET_REJOIN_FAILED');
        return { agentNet: 'requires-approval' };
      } : removed ? async () => {
        (window as unknown as { __rejoinCalls?: number }).__rejoinCalls = ((window as unknown as { __rejoinCalls?: number }).__rejoinCalls ?? 0) + 1;
        return { agentNet: 'rejoined' as const };
      } : forbid('deviceLink.rejoin'),
    },
    selfHostedRelay: {
      command: async (command: SelfHostedRelayCommand) => ({
        ...(command.type === 'peer-agent-net' ? { peer: await simulatePeer(command) } : {}),
        state: {
          available: true,
          ...(refusal ? { agentNetIdentityRefused: true, agentNetIdentityRefusedReason: 'reenrollment-approval' } : {}),
          agentNetEnabled: ctx.case !== 'legacy-off' && ctx.case !== 'app-nodes-list',
          agentNetOnlyEncrypted: encryptedRefusal || ctx.case === 'empty' || ctx.case === 'remote-switch-controller-strict',
          agentNetChangedBy: ctx.case === 'switched-here'
            ? { deviceId: 'mbp', deviceName: 'MacBook Pro', at: new Date(2026, 10, 12, 10, 32).getTime(), enabled: true }
            : null,
          mode: 'official',
          relay: null,
          issue: null,
          host: { enabled: false, running: false, error: null, port: 7443, listenAll: false, externalUrl: null, suggestedUrls: [] },
          deployments: [],
          deployJob: null,
          bundledRelayVersion: '1.0.0',
          joinLink: null,
          pendingRequests: [],
          join: { status: 'idle' },
        },
      }),
      onChanged: subscription('relayChanged'),
    },
    remoteSsh: {
      list: async () => ({ hosts: [] }),
      onStatusChanged: subscription('sshStatus'),
      onHostsChanged: subscription('sshHosts'),
    },
    openRemoteDesktop: forbid('openRemoteDesktop'),
    maker: {
    },
  },
  render: () => (
    <AppFrame>
      <div className={`mx-auto w-full px-6 py-6 ${ctx.case === 'default' ? 'max-w-[1000px]' : 'max-w-[920px]'}`}>
        <RemoteControlSection />
        {refusal && <ToastContainer />}
      </div>
    </AppFrame>
  ),
});
