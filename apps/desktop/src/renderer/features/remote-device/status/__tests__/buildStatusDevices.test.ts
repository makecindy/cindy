import { describe, expect, it } from 'vitest';
import type { MyDevicesCloudSlot } from '@/components/settings/MyDevicesPanel';
import { buildStatusDevices, statusVisitors, updatePlanDevices, type StatusDeviceSources } from '../buildStatusDevices';
import type { StatusDevice } from '../statusModel';
import { cloudMachine, LATEST, minutesAgo, t } from './statusFixtures';

const view = (deviceId: string, overrides: Partial<DeviceLinkDeviceView> = {}): DeviceLinkDeviceView => ({
  deviceId,
  name: deviceId,
  platform: 'darwin',
  appVersion: LATEST,
  lastSeenAt: null,
  online: true,
  busy: false,
  remoteControlEnabled: true,
  controlEnabled: true,
  isSelf: false,
  ...overrides,
});
const cloudSlot = (overrides: Partial<MyDevicesCloudSlot> = {}): MyDevicesCloudSlot => ({
  isManaged: (id) => id.startsWith('cloud'),
  remoteDesktopReady: () => true,
  status: () => null,
  extras: () => null,
  extraRows: [],
  notice: null,
  ...overrides,
});
const noWol: StatusDeviceSources['wol'] = {
  offlineTargetOf: () => null, wakePhaseById: {}, wakeFailedIds: new Set(),
};

function build(overrides: Partial<StatusDeviceSources>): Record<string, StatusDevice> {
  const devices = buildStatusDevices({
    devices: [],
    links: [],
    routes: [],
    controlledBy: [],
    unresponsive: new Set(),
    appNotRunning: new Set(),
    untrusted: new Set(),
    revokedByPeer: new Set(),
    newIds: new Set(),
    cloud: null,
    sshHosts: new Map(),
    wol: noWol,
    activityById: {},
    viewerIds: new Set(),
    ...overrides,
  }, t);
  return Object.fromEntries(devices.map((device) => [device.id, device]));
}

describe('devices for the status dialog', () => {
  it('leaves this computer out and tells computers with the same name apart', () => {
    const devices = build({
      devices: [
        view('self', { name: 'This Mac', isSelf: true }),
        view('studio-release-1234', { name: 'Studio' }),
        view('dev-studio-5678', { name: 'Studio', appVersion: '0.0.0' }),
        view('mini', { name: 'Mac mini' }),
      ],
    });
    expect(Object.keys(devices)).toEqual(['studio-release-1234', 'dev-studio-5678', 'mini']);
    expect(devices.mini).toMatchObject({ title: 'Mac mini', actionName: 'Mac mini', development: false });
    expect(devices.mini).not.toHaveProperty('suffix');
    expect(devices['studio-release-1234']).toMatchObject({ title: 'Studio', actionName: `Studio · v${LATEST}` });
    expect(devices['dev-studio-5678']).toMatchObject({ development: true, actionName: 'Studio · v0.0.0 · DEV' });
  });

  it('marks a listed computer whose app is not running, but never an offline one', () => {
    const devices = build({
      devices: [view('mini'), view('studio'), view('away', { online: false })],
      appNotRunning: new Set(['mini', 'away']),
    });
    expect(devices.mini).toMatchObject({ online: true, problem: null, appNotRunning: true, desktopReady: true });
    expect(devices.studio).toMatchObject({ appNotRunning: false });
    expect(devices.away).toMatchObject({ online: false, appNotRunning: false });
  });

  it('joins what is known about one device from every source', () => {
    const { mini } = build({
      devices: [view('self', { isSelf: true }), view('mini', { busy: true }), view('ipad', { name: 'iPad', platform: 'ios' })],
      links: [{ deviceId: 'mini', path: 'relay', rttMs: 38, open: true, encrypted: true, sentAgoMs: null, receivedAgoMs: null }],
      controlledBy: [{ deviceId: 'mini', name: 'Mac mini' }],
      newIds: new Set(['mini']),
      sshHosts: new Map([['mini', {
        deviceId: 'mini', alias: 'cindy-mini', hostId: 'cindy-mini', state: 'ready', reason: null, blocked: null,
      }]]),
      activityById: {
        mini: {
          sessions: [{ peerDeviceId: 'ipad', displayIds: ['1'], controlling: false, kind: 'desktop' }],
          sessionsSupported: true, controlUnsupported: false, runningTasks: 2,
        },
      },
      viewerIds: new Set(['mini']),
    });
    expect(mini).toMatchObject({
      online: true, here: 'using', tasks: 2, busy: true, fresh: true, viewerOpen: true, sshCommand: 'ssh cindy-mini',
      node: { path: 'relay', rttMs: 38 },
      sessions: [{ peerId: 'self', mine: true }, { peerId: 'ipad', name: 'iPad', controlling: false }],
    });
  });

  it('does not repeat old activity for a device that is gone', () => {
    const { office } = build({
      devices: [view('office', { online: false, lastSeenAt: minutesAgo(5) })],
      controlledBy: [{ deviceId: 'office', name: 'Office', activity: 'executing' }],
      activityById: {
        office: { sessions: [{ peerDeviceId: 'ipad', displayIds: [], controlling: true, kind: 'desktop' }], sessionsSupported: true, controlUnsupported: false, runningTasks: 3 },
      },
    });
    expect(office).toMatchObject({ online: false, here: null, sessions: [], tasks: 0, desktopReady: false, actionsReady: false });
  });

  it('counts a device as online while a direct connection to it is up', () => {
    const { mini } = build({
      devices: [view('mini', { online: false })],
      routes: [{ deviceId: 'mini', path: 'direct', rttMs: 3 }],
    });
    expect(mini).toMatchObject({ online: true, node: { path: 'direct', rttMs: 3 }, desktopReady: false });
  });

  it.each([
    ['can be woken', { canWake: true, proxyUpdateRequired: false }, { ready: true, blocked: null }],
    ['needs a newer computer nearby', { canWake: false, proxyUpdateRequired: true }, { ready: false, blocked: 'outdated-proxy' }],
    ['has no computer nearby', { canWake: false, proxyUpdateRequired: false }, { ready: false, blocked: 'no-proxy' }],
  ])('an offline computer %s', (_name, target, wake) => {
    const wol = { ...noWol, offlineTargetOf: (deviceId: string) => ({ deviceId, proxyDeviceIds: [], ...target }) };
    const devices = build({
      devices: [view('office', { online: false }), view('mini'), view('phone', { platform: 'ios', online: false })],
      wol,
    });
    expect(devices.office!.wake).toMatchObject(wake);
    expect(devices.mini!.wake.ready).toBe(false);
    expect(devices.phone!.wake).toMatchObject({ ready: false, blocked: null });
  });

  it('says what is wrong before anything else', () => {
    const devices = build({
      devices: [view('fake'), view('stuck')],
      untrusted: new Set(['fake']),
      unresponsive: new Set(['fake', 'stuck']),
    });
    expect(devices.fake!.problem).toBe('identity');
    expect(devices.stuck!.problem).toBe('unresponsive');
  });

  it('adds cloud computers that are not in the account list yet, once', () => {
    const cloud = cloudSlot({
      machine: () => cloudMachine('running'),
      standaloneCards: [
        { deviceId: 'cloud-hk', name: 'Hong Kong', live: true, statusLabel: 'Running', machine: cloudMachine('running') },
        { deviceId: 'cloud-new', name: 'Tokyo', live: true, statusLabel: 'Preparing', progress: true, machine: cloudMachine('preparing') },
        { deviceId: 'cloud-old', name: 'Berlin', live: false, statusLabel: 'Stopped' },
      ],
    });
    const devices = build({ devices: [view('cloud-hk')], cloud });
    expect(Object.keys(devices)).toEqual(['cloud-hk', 'cloud-new', 'cloud-old']);
    expect(devices['cloud-hk']).toMatchObject({ managedCloud: true, cloud: { kind: 'running' }, source: { deviceId: 'cloud-hk' } });
    expect(devices['cloud-new']).toMatchObject({ source: null, online: false, cloud: { kind: 'preparing' }, legacyCloud: null });
    expect(devices['cloud-old']).toMatchObject({ cloud: null, legacyCloud: { label: 'Stopped', live: false, progress: false } });
  });

  it('names visitors as they are named in the list', () => {
    expect(statusVisitors(
      [{ deviceId: 'mini', name: 'mini.local', activity: 'viewing' }, { deviceId: 'gone', name: 'Gone' }],
      (id) => (id === 'mini' ? 'Mac mini' : undefined),
    )).toEqual([
      { id: 'mini', name: 'Mac mini', here: 'viewing' },
      { id: 'gone', name: 'Gone', here: 'using' },
    ]);
  });
});

describe('computers offered to the update queue', () => {
  const planned = (devices: DeviceLinkDeviceView[], overrides: Partial<StatusDeviceSources> = {}) => {
    const cloud = overrides.cloud ?? null;
    return updatePlanDevices(Object.values(build({ devices, ...overrides })), cloud);
  };

  it('leaves out phones, development builds and cloud computers it cannot update', () => {
    const devices = [
      view('mini'), view('phone', { platform: 'ios' }), view('dev-mini', { appVersion: '0.0.0' }),
      view('no-version', { appVersion: null }), view('cloud-hk'), view('cloud-old'),
    ];
    const cloud = cloudSlot({ hostUpdateComputerId: (id) => (id === 'cloud-hk' ? 'computer-1' : null) });
    expect(planned(devices, { cloud })).toMatchObject([{ id: 'mini' }, { id: 'cloud-hk', cloudId: 'computer-1' }]);
  });

  it.each([
    ['nothing', {}, {}, null],
    ['it took access back', { remoteControlEnabled: false }, { revokedByPeer: new Set(['mini']) }, 'peer-revoked'],
    ['it does not allow control', { remoteControlEnabled: false, controlEnabled: false }, {}, 'peer-off'],
    ['control was turned off here', { controlEnabled: false }, { untrusted: new Set(['mini']) }, 'control-off'],
    ['its identity was refused', {}, { untrusted: new Set(['mini']) }, 'identity'],
  ] as [string, Partial<DeviceLinkDeviceView>, Partial<StatusDeviceSources>, string | null][])(
    'names what keeps a computer from being updated: %s',
    (_name, device, sources, block) => {
      expect(planned([view('mini', device)], sources)).toMatchObject([{ block }]);
    },
  );

  it('passes on how it can be reached right now', () => {
    expect(planned(
      [view('mini', { busy: true }), view('stuck')],
      { unresponsive: new Set(['stuck']), routes: [{ deviceId: 'mini', path: 'direct', rttMs: 2 }] },
    )).toEqual([
      { id: 'mini', online: true, version: LATEST, block: null, silent: false, direct: true, busy: true },
      { id: 'stuck', online: true, version: LATEST, block: null, silent: true, direct: false, busy: false },
    ]);
  });
});
