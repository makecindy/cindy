import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, sshAccessErrorCode, type SshAccessRequest } from '@cindy/device-link';
import { generateOpenSshEd25519KeyPair } from '@cindy/maker-remote-ssh';
import { CLOUD_GUEST_AUTHORIZED_KEYS_FILE } from '../authorizedKeysFile.js';
import { createSshAccessController, type DeviceHostSpec, type SshAccessController } from '../sshAccessController.js';
import { createSshAccessTarget, type SshAccessSettings, type SshAccessTarget } from '../sshAccessTargetCore.js';
import { handleSshDeviceHostsRequest } from '../ipc.desktop.js';

vi.mock('../../logger', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));
vi.mock('electron', () => ({ ipcMain: { handle() {} }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent() {}, isTrustedAppRendererWindow: () => true }));
vi.mock('../sshAccessTarget.desktop.js', () => ({ currentSshAccessTarget: () => null }));

const TARGET = 'cloud-host-0123456789abcdef';
const HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJKEt0idaTeuNCEMu+wXT8G+Y6mBJ+zDXpCTg20sfDgC';
const HOST_KEY_FP = 'SHA256:XySgr8Xym3UBX0xPo8AkyHRPb4jhTA2wFX9VQNbhHCU';
const OWN_KNOWN_HOSTS = 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n';
const ALIAS = 'cindy-studio-cloud';
const OTHER_COMPUTER = 'desktop-0011223344556677';

interface World {
  root: string;
  owner: string | null;
  self: string;
  targetSettings: SshAccessSettings;
  targetOnline: boolean;
  targetOld: boolean;
  publicIp: string;
  reachableHosts: string[] | null;
  otherSshHost?: string;
  controlDisabled: boolean;
  busy: number;
  hold: { promise: Promise<void>; release(): void } | null;
  invokes: SshAccessRequest[];
  hosts: Map<string, { managed: boolean; spec: DeviceHostSpec | null }>;
  peerName: string;
  sessionAliases: Set<string>;
  peerKnown: boolean;
  targetNoTunnel: boolean;
  tunnelPorts: Map<string, number>;
  takenPorts: Set<number>;
  nextTunnelPort: number;
  probedHosts: string[];
  invokeOverride: ((deviceId: string, request: SshAccessRequest) => Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }>) | null;
}

let w: World;
let target: SshAccessTarget;
let controller: SshAccessController;

const targetHome = () => path.join(w.root, 'target-home');
const controllerHome = () => path.join(w.root, 'controller-home');
const keyDir = (owner = 'owner-a') => path.join(w.root, 'controller-profile', 'owners', owner, 'ssh-access');
const readText = (file: string) => fs.readFile(file, 'utf8').catch(() => null);
const states = () => controller.readState();

function held() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function makeTarget(): SshAccessTarget {
  return createSshAccessTarget({
    platform: 'linux',
    homeDir: targetHome,
    profileKey: 'cloudProfile',
    ownerScope: () => 'cloud:owner-a:1',
    recordPath: () => path.join(w.root, 'target-profile', 'ssh-access.json'),
    managedCloudInstance: () => false,
    detectCloudGuest: async () => true,
    readSettings: () => w.targetSettings,
    writeEnabledOverride: async (value) => {
      const { sshAccessEnabled: _previous, ...rest } = w.targetSettings;
      w.targetSettings = value === undefined ? rest : { ...rest, sshAccessEnabled: value };
    },
    onlineDesktopPeers: () => (w.targetOnline ? [w.self] : []),
    sendAnnounce: (deviceId, payload) => {
      if (deviceId === w.self) controller.receiveAnnounce(TARGET, JSON.parse(JSON.stringify(payload)));
    },
    revokeDevice: async () => undefined,
    readDeviceDirectory: async () => ['laptop-fedcba9876543210', OTHER_COMPUTER, TARGET],
    probeSshd: async () => true,
    readEndpointFacts: async () => ({ user: 'ubuntu', port: 22, lanAddresses: [{ kind: 'lan', host: '10.0.0.5' }], mdnsName: null, hostKeys: [HOST_KEY] }),
    readPublicIpv4: async () => w.publicIp,
    terminator: {
      endsKeySessions: true,
      terminateFingerprints: async (fingerprints) => ({ supported: true, terminated: fingerprints.size, unmapped: 0 }),
      terminateAll: async () => ({ supported: true, terminated: 0, unmapped: 0 }),
    },
    log: { info() {}, warn() {} },
  });
}

async function invoke(deviceId: string, request: SshAccessRequest) {
  if (w.invokeOverride) {
    w.invokes.push(request);
    return w.invokeOverride(deviceId, request);
  }
  w.invokes.push(request);
  if (w.hold) await w.hold.promise;
  if (w.busy > 0) {
    w.busy -= 1;
    throw new DeviceLinkError('BACKPRESSURE', 'busy');
  }
  if (deviceId !== TARGET || !w.targetOnline) throw new DeviceLinkError('DEVICE_OFFLINE', 'offline');
  if (w.targetOld) return { ok: false as const, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'not allowed remotely' } };
  if (!w.targetSettings.remoteControlEnabled) return { ok: false as const, error: { code: 'REMOTE_DISABLED', message: 'remote control disabled' } };
  if (w.targetSettings.revokedControllers.includes(w.self)) {
    return { ok: false as const, error: { code: 'ACCESS_REVOKED', message: 'access revoked by target device' } };
  }
  try {
    const result = JSON.parse(JSON.stringify(await target.handleRemote(w.self, request)));
    if (w.targetNoTunnel) delete result.transports;
    return { ok: true as const, result };
  } catch (error) {
    const code = sshAccessErrorCode(error instanceof Error ? error.message : '') ?? 'SSH_ACCESS_UNAVAILABLE';
    return { ok: false as const, error: { code: 'IPC_ERROR', message: `[${code}] ssh access request failed` } };
  }
}

function makeController(): SshAccessController {
  return createSshAccessController({
    ownerScope: () => (w.owner ? `cloud:${w.owner}:1` : null),
    recordPath: () => (w.owner ? path.join(w.root, 'controller-profile', 'owners', w.owner, 'ssh-device-access.json') : null),
    keyDir: () => (w.owner ? keyDir(w.owner) : null),
    selfDeviceId: () => w.self,
    homeDir: controllerHome,
    peer: (deviceId) => (deviceId === TARGET && w.peerKnown ? { desktop: true, name: w.peerName } : null),
    controlDisabled: () => w.controlDisabled,
    invoke,
    probeAddress: async (host, _port, fingerprint) => {
      w.probedHosts.push(host);
      if (fingerprint !== undefined && (host === w.otherSshHost || fingerprint !== HOST_KEY_FP)) return false;
      return w.reachableHosts?.includes(host) ?? true;
    },
    hostAliases: async () => new Map([...w.hosts].map(([alias, host]) => [alias, host.managed ? host.spec?.hostKeyAlias ?? null : null])),
    hostIdentityFile: async (alias) => {
      const host = w.hosts.get(alias);
      return host?.managed ? host.spec?.identityFile ?? null : null;
    },
    keyFileExists: (file) => fs.access(file).then(() => true, () => false),
    upsertHost: async (spec, { expectPresent }) => {
      const existing = w.hosts.get(spec.alias);
      if (!existing && expectPresent) return 'missing';
      if (existing && (!existing.managed || existing.spec?.hostKeyAlias !== spec.hostKeyAlias)) return 'alias-taken';
      w.hosts.set(spec.alias, { managed: true, spec });
      if (!existing) return 'created';
      return JSON.stringify({ ...existing.spec, previousDisplayName: null }) === JSON.stringify({ ...spec, previousDisplayName: null })
        ? 'unchanged' : 'updated';
    },
    renameHost: async (fromAlias, spec) => {
      const existing = w.hosts.get(fromAlias);
      if (!existing?.managed || existing.spec?.hostKeyAlias !== spec.hostKeyAlias) return 'missing';
      if (w.hosts.has(spec.alias)) return 'alias-taken';
      if (w.sessionAliases.has(fromAlias)) return 'in-use';
      w.hosts.delete(fromAlias);
      w.hosts.set(spec.alias, { managed: true, spec });
      return 'renamed';
    },
    generateKeyPair: (comment) => generateOpenSshEd25519KeyPair(comment),
    tunnels: {
      ensure: async (deviceId, preferred) => {
        const running = w.tunnelPorts.get(deviceId);
        if (running) return running;
        const port = preferred !== null && !w.takenPorts.has(preferred) ? preferred : w.nextTunnelPort++;
        w.tunnelPorts.set(deviceId, port);
        return port;
      },
      port: (deviceId) => w.tunnelPorts.get(deviceId) ?? null,
      retain: (keep) => {
        for (const [deviceId, port] of [...w.tunnelPorts]) if (!keep(deviceId, port)) w.tunnelPorts.delete(deviceId);
      },
    },
    log: { info() {}, warn() {} },
  });
}

async function flush(): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    await target.readLocal();
    await vi.advanceTimersByTimeAsync(1_000);
    await controller.idle();
  }
}

async function start(options: { holdCalls?: boolean } = {}): Promise<void> {
  target = makeTarget();
  controller = makeController();
  controller.activate();
  await target.activate();
  if (!options.holdCalls) {
    await flush();
    return;
  }
  await vi.advanceTimersByTimeAsync(1_000);
  const deadline = Date.now() + 5_000;
  while (!w.invokes.length && Date.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
}

async function startReady(): Promise<void> {
  await start();
  await flushUntil(async () => (await states())[0]?.state === 'ready');
  expect((await states())[0]).toMatchObject({ state: 'ready', hostId: ALIAS });
}

async function flushUntil(done: () => boolean | Promise<boolean>): Promise<void> {
  await flush();
  const deadline = Date.now() + 10_000;
  while (!(await done()) && Date.now() < deadline) await flush();
}

const hostSpecFor = (alias: string) => w.hosts.get(alias)?.spec ?? null;
const hostSpec = () => hostSpecFor(ALIAS);
const dedicatedPublicKey = async () => (await fs.readFile(path.join(keyDir(), 'id_ed25519.pub'), 'utf8')).split(' ').slice(0, 2).join(' ');
const targetFile = () => readText(path.join(targetHome(), '.ssh', CLOUD_GUEST_AUTHORIZED_KEYS_FILE));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ssh-controller-'));
  w = {
    root, owner: 'owner-a', self: 'laptop-fedcba9876543210', targetSettings: { remoteControlEnabled: true, revokedControllers: [] },
    targetOnline: true, targetOld: false, publicIp: '203.0.113.7', reachableHosts: null,
    controlDisabled: false, busy: 0, hold: null, invokes: [], hosts: new Map(), peerName: 'Studio Cloud', sessionAliases: new Set(), peerKnown: true,
    targetNoTunnel: false, tunnelPorts: new Map(), takenPorts: new Set(), nextTunnelPort: 40_001,
    probedHosts: [], invokeOverride: null,
  };
  await fs.mkdir(path.join(controllerHome(), '.ssh'), { recursive: true });
  await fs.writeFile(path.join(controllerHome(), '.ssh', 'known_hosts'), OWN_KNOWN_HOSTS);
});

afterEach(async () => {
  w.hold?.release();
  await controller?.idle();
  target?.deactivate();
  controller?.deactivate();
  vi.useRealTimers();
  await fs.rm(w.root, { recursive: true, force: true });
});

describe('SSH access controller: setting up a device host', () => {
  it('uses a reachable LAN address when the earlier public address cannot answer SSH', async () => {
    w.reachableHosts = ['10.0.0.5'];
    await startReady();
    expect(hostSpec()?.hostname).toBe('10.0.0.5');
  });

  it('enrolls on the announce, adds the pinned host and alias, and costs nothing while the device is unchanged', async () => {
    await startReady();
    expect(w.invokes.filter((request) => request.action === 'enroll')).toHaveLength(1);
    expect(w.invokes.filter((request) => request.action !== 'enroll').map((request) => request.action)).toEqual(
      w.invokes.length === 1 ? [] : ['status'],
    );
    const identityFile = path.join(keyDir(), 'id_ed25519');
    expect(hostSpec()).toEqual({
      alias: ALIAS, displayName: 'Studio Cloud', previousDisplayName: null, hostname: '203.0.113.7', port: 22, user: 'ubuntu',
      identityFile, hostKeyAlias: `cindy-device-${TARGET}`, userKnownHostsFile: '~/.ssh/cindy_known_hosts', hostKeyFingerprint: HOST_KEY_FP,
    });
    expect(await targetFile()).toContain(`${await dedicatedPublicKey()} cindy-device:${w.self}`);
    if (process.platform !== 'win32') {
      expect((await fs.stat(identityFile)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(keyDir())).mode & 0o777).toBe(0o700);
    }
    expect(await readText(path.join(controllerHome(), '.ssh', 'cindy_known_hosts'))).toContain(`cindy-device-${TARGET} ${HOST_KEY}\n`);
    expect(await readText(path.join(controllerHome(), '.ssh', 'known_hosts'))).toBe(OWN_KNOWN_HOSTS);
    expect(await states()).toEqual([{ deviceId: TARGET, alias: ALIAS, hostId: ALIAS, state: 'ready', reason: null, blocked: null }]);
    expect(controller.deviceHostFor(ALIAS)).toEqual({ deviceId: TARGET, available: true });

    const calls = w.invokes.length;
    target.peerOnline(w.self);
    await flush();
    expect(w.invokes).toHaveLength(calls);

    w.publicIp = '203.0.113.9';
    target.networkChanged();
    await flushUntil(() => hostSpec()?.hostname === '203.0.113.9');
    expect(w.invokes.slice(calls).map((request) => request.action)).toEqual(['status']);
    expect(hostSpec()).toMatchObject({ hostname: '203.0.113.9', previousDisplayName: 'Studio Cloud' });
  });

  it.each([
    ['still uses it, so this profile adds its own alias', true],
    ['was removed, so this profile takes the host over', false],
  ])('when the profile behind an existing host %s', async (_case, otherKeyKept) => {
    const otherKey = path.join(w.root, 'official-profile', 'owners', 'owner-a', 'ssh-access', 'id_ed25519');
    if (otherKeyKept) {
      await fs.mkdir(path.dirname(otherKey), { recursive: true });
      await fs.writeFile(otherKey, 'another profile\'s key');
    }
    const other: DeviceHostSpec = {
      alias: ALIAS, displayName: 'Studio Cloud', previousDisplayName: null, hostname: '203.0.113.7', port: 22, user: 'ubuntu',
      identityFile: otherKey, hostKeyAlias: `cindy-device-${TARGET}`, userKnownHostsFile: '~/.ssh/cindy_known_hosts', hostKeyFingerprint: HOST_KEY_FP,
    };
    w.hosts.set(ALIAS, { managed: true, spec: other });
    await start();
    await flushUntil(async () => (await states())[0]?.state === 'ready');
    const [state] = await states();
    const ownKey = path.join(keyDir(), 'id_ed25519');
    if (otherKeyKept) {
      expect(state).toMatchObject({ state: 'ready', alias: expect.not.stringMatching(`^${ALIAS}$`) });
      expect(hostSpecFor(ALIAS)).toEqual(other);
      expect(hostSpecFor(state!.alias!)).toMatchObject({ identityFile: ownKey, hostKeyAlias: `cindy-device-${TARGET}` });
    } else {
      expect(state).toMatchObject({ state: 'ready', alias: ALIAS, hostId: ALIAS });
      expect(hostSpec()?.identityFile).toBe(ownKey);
      expect([...w.hosts.keys()]).toEqual([ALIAS]);
    }
  });

  it('writes its key back into its host on start once the profile that took the host over is gone', async () => {
    await startReady();
    const ownKey = path.join(keyDir(), 'id_ed25519');
    const otherKey = path.join(w.root, 'development-profile', 'owners', 'owner-a', 'ssh-access', 'id_ed25519');
    await fs.mkdir(path.dirname(otherKey), { recursive: true });
    await fs.writeFile(otherKey, 'another profile\'s key');
    w.hosts.set(ALIAS, { managed: true, spec: { ...hostSpec()!, identityFile: otherKey } });
    const restart = async () => {
      controller.deactivate();
      controller = makeController();
      controller.activate();
      await flush();
    };
    const calls = w.invokes.length;
    await restart();
    expect(w.invokes).toHaveLength(calls);
    expect(hostSpec()?.identityFile).toBe(otherKey);
    await fs.rm(path.join(w.root, 'development-profile'), { recursive: true });
    w.peerKnown = false;
    await restart();
    expect(w.invokes).toHaveLength(calls);
    expect(hostSpec()?.identityFile).toBe(otherKey);
    w.peerKnown = true;
    controller.notePeerVersion(TARGET, '0.1.159');
    await flushUntil(() => hostSpec()?.identityFile === ownKey);
    expect(hostSpec()?.identityFile).toBe(ownKey);
    expect(w.invokes.slice(calls).map((request) => request.action)).toEqual(['status']);
    expect((await states())[0]).toMatchObject({ state: 'ready', hostId: ALIAS });
  });

  it('does not enroll while this computer\'s 「控制它」 for the device is off, and does once it is back on', async () => {
    w.controlDisabled = true;
    await start();
    expect(w.invokes).toEqual([]);
    expect(await states()).toEqual([]);
    w.controlDisabled = false;
    controller.settingsChanged();
    await flushUntil(async () => (await states())[0]?.state === 'ready');
    expect(w.invokes.map((request) => request.action)).toEqual(['enroll']);
    expect((await states())[0]).toMatchObject({ state: 'ready', hostId: ALIAS });
  });

  it('makes a new key for a profile copied to another computer and enrolls it there', async () => {
    await startReady();
    const firstKey = await dedicatedPublicKey();
    controller.deactivate();
    w.self = OTHER_COMPUTER;
    controller = makeController();
    controller.activate();
    target.peerOnline(w.self);
    await flush();
    const secondKey = await dedicatedPublicKey();
    expect(secondKey).not.toBe(firstKey);
    expect(await targetFile()).toContain(`${secondKey} cindy-device:${w.self}`);
    expect(hostSpec()?.identityFile).toBe(path.join(keyDir(), 'id_ed25519'));
  });
});

describe('SSH access controller: fake-IP skipping and self-healing', () => {
  const controllerRecordPath = () => path.join(w.root, 'controller-profile', 'owners', 'owner-a', 'ssh-device-access.json');
  const readControllerRecord = async () => JSON.parse((await readText(controllerRecordPath()))!);

  function fakeStatus(addresses: Array<{ kind: 'public' | 'lan' | 'mdns'; host: string }>, revision: number, transports: Array<'tunnel'> = ['tunnel']) {
    return {
      ok: true as const,
      result: {
        version: 1,
        enabled: true,
        blocked: null,
        authorized: true,
        revision,
        endpoint: { user: 'ubuntu', port: 22, addresses, hostKeys: [HOST_KEY] },
        ...(transports.length ? { transports } : {}),
      },
    };
  }

  async function flushControllerUntil(done: () => boolean | Promise<boolean>) {
    for (let round = 0; round < 20; round += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      await controller.idle();
      if (await done()) return;
    }
  }

  async function seedFakeIpRecord(status: 'ready' | 'off' = 'ready', hostname = '198.18.0.1') {
    await startReady();
    const current = await readControllerRecord();
    const revision = current.targets[TARGET].revision as number;
    const spec = { ...hostSpec()!, hostname };
    w.hosts.set(ALIAS, { managed: true, spec });
    current.targets[TARGET] = {
      ...current.targets[TARGET],
      status,
      endpoint: { ...current.targets[TARGET].endpoint, hostname, transport: 'direct' },
    };
    await fs.writeFile(controllerRecordPath(), JSON.stringify(current, null, 2));
    return revision;
  }

  it('skips fake-IP candidates without probing them and picks the real address from an older peer', async () => {
    w.invokeOverride = async (_deviceId, request) => {
      if (request.action === 'enroll' || request.action === 'status') {
        return fakeStatus([
          { kind: 'lan', host: '198.18.0.1' },
          { kind: 'lan', host: '::ffff:c612:1' },
          { kind: 'lan', host: '2001:2::1' },
          { kind: 'lan', host: '10.0.0.5' },
        ], 7);
      }
      throw new Error(`unexpected ${request.action}`);
    };
    w.reachableHosts = ['10.0.0.5'];
    target = makeTarget();
    controller = makeController();
    controller.activate();
    controller.receiveAnnounce(TARGET, { version: 1, enabled: true, revision: 7, authorized: true });
    await flushControllerUntil(async () => (await states())[0]?.state === 'ready');
    expect(w.probedHosts).toEqual(['10.0.0.5']);
    expect(hostSpec()?.hostname).toBe('10.0.0.5');
    expect(w.tunnelPorts.size).toBe(0);
  });

  it('falls back to tunnel when an older peer only sends fake IPs, and blocks when no tunnel is offered', async () => {
    w.invokeOverride = async () => fakeStatus([
      { kind: 'lan', host: '198.18.0.1' },
      { kind: 'lan', host: '::ffff:198.18.0.1' },
      { kind: 'lan', host: '2001:2::1' },
    ], 8, ['tunnel']);
    target = makeTarget();
    controller = makeController();
    controller.activate();
    controller.receiveAnnounce(TARGET, { version: 1, enabled: true, revision: 8, authorized: true });
    await flushControllerUntil(async () => (await states())[0]?.state === 'ready');
    expect(w.probedHosts).toEqual([]);
    expect(hostSpec()?.hostname).toBe('127.0.0.1');
    expect(w.tunnelPorts.get(TARGET)).toBe(40_001);

    controller.deactivate();
    w.probedHosts = [];
    w.tunnelPorts.clear();
    w.hosts.clear();
    await fs.rm(controllerRecordPath(), { force: true });
    w.invokeOverride = async () => fakeStatus([{ kind: 'lan', host: '198.18.0.1' }], 9, []);
    controller = makeController();
    controller.activate();
    controller.receiveAnnounce(TARGET, { version: 1, enabled: true, revision: 9, authorized: true });
    await flushControllerUntil(async () => (await states())[0]?.state === 'unavailable');
    expect(w.probedHosts).toEqual([]);
    expect((await states())[0]).toMatchObject({ state: 'unavailable', reason: 'blocked', blocked: 'UNKNOWN', hostId: null });
    expect(w.hosts.size).toBe(0);
  });

  async function reloadWhileOffline() {
    w.targetOnline = false;
    controller.deactivate();
    controller = makeController();
    controller.activate();
    await flush();
    w.targetOnline = true;
  }

  it('self-heals a persisted 198.18.0.1 endpoint on startup', async () => {
    await seedFakeIpRecord('ready', '198.18.0.1');
    const calls = w.invokes.length;
    w.probedHosts = [];
    w.reachableHosts = ['10.0.0.5'];
    controller.deactivate();
    controller = makeController();
    controller.activate();
    await flushUntil(() => hostSpec()?.hostname === '10.0.0.5');
    expect(w.invokes.length).toBeGreaterThan(calls);
    expect(w.probedHosts).not.toContain('198.18.0.1');
    expect((await readControllerRecord()).targets[TARGET].endpoint).toMatchObject({ hostname: '10.0.0.5', transport: 'direct' });
  });

  it('breaks same-revision announce stickiness for a persisted 198.18.0.1 endpoint', async () => {
    const revision = await seedFakeIpRecord('ready', '198.18.0.1');
    await reloadWhileOffline();
    expect(controller.deviceHostFor(ALIAS)).toEqual({ deviceId: TARGET, available: true });
    expect((await readControllerRecord()).targets[TARGET].endpoint.hostname).toBe('198.18.0.1');
    const calls = w.invokes.length;
    w.probedHosts = [];
    w.reachableHosts = ['10.0.0.5'];
    w.invokeOverride = async () => fakeStatus([{ kind: 'lan', host: '198.18.0.1' }, { kind: 'lan', host: '10.0.0.5' }], revision);
    controller.receiveAnnounce(TARGET, { version: 1, enabled: true, revision, authorized: true });
    await flushUntil(() => hostSpec()?.hostname === '10.0.0.5');
    expect(w.invokes.slice(calls).map((request) => request.action)).toEqual(['status']);
    expect(w.probedHosts).toEqual(['10.0.0.5']);
    expect((await readControllerRecord()).targets[TARGET].endpoint).toMatchObject({ hostname: '10.0.0.5', transport: 'direct' });
  });

  it('refreshes instead of writing 198.18.0.1 back when a ready peer is renamed, and leaves non-ready targets idle', async () => {
    const revision = await seedFakeIpRecord('ready', '198.18.0.1');
    await reloadWhileOffline();
    expect((await readControllerRecord()).targets[TARGET].endpoint.hostname).toBe('198.18.0.1');
    const calls = w.invokes.length;
    w.probedHosts = [];
    w.reachableHosts = ['10.0.0.5'];
    w.invokeOverride = async () => fakeStatus([{ kind: 'lan', host: '198.18.0.1' }, { kind: 'lan', host: '10.0.0.5' }], revision);
    w.peerName = 'Studio Healed';
    controller.peerRenamed(TARGET);
    await flushUntil(() => hostSpecFor('cindy-studio-healed')?.hostname === '10.0.0.5');
    expect(w.invokes.slice(calls).map((request) => request.action)).toEqual(['status']);
    expect(w.probedHosts).toEqual(['10.0.0.5']);
    expect(w.hosts.has(ALIAS)).toBe(false);
    expect(hostSpecFor('cindy-studio-healed')).toMatchObject({ displayName: 'Studio Healed', hostname: '10.0.0.5' });

    const offCalls = w.invokes.length;
    const offRecord = await readControllerRecord();
    offRecord.targets[TARGET] = {
      ...offRecord.targets[TARGET],
      status: 'off',
      endpoint: { ...offRecord.targets[TARGET].endpoint, hostname: '198.18.0.1', transport: 'direct' },
    };
    await fs.writeFile(controllerRecordPath(), JSON.stringify(offRecord, null, 2));
    controller.deactivate();
    controller = makeController();
    controller.activate();
    await flush();
    w.peerName = 'Studio Quiet';
    controller.peerRenamed(TARGET);
    await flush();
    expect(w.invokes).toHaveLength(offCalls);
    expect(w.hosts.has('cindy-studio-quiet')).toBe(false);
  });
});

describe('SSH access controller: reaching a device whose addresses do not answer', () => {
  const controllerRecord = async () =>
    JSON.parse((await readText(path.join(w.root, 'controller-profile', 'owners', 'owner-a', 'ssh-device-access.json')))!);

  it('points the host at a local tunnel port on 127.0.0.1 and still pins the device\'s own host key', async () => {
    w.reachableHosts = [];
    await startReady();
    expect(w.tunnelPorts.get(TARGET)).toBe(40_001);
    expect(hostSpec()).toEqual({
      alias: ALIAS, displayName: 'Studio Cloud', previousDisplayName: null, hostname: '127.0.0.1', port: 40_001, user: 'ubuntu',
      identityFile: path.join(keyDir(), 'id_ed25519'), hostKeyAlias: `cindy-device-${TARGET}`, userKnownHostsFile: '~/.ssh/cindy_known_hosts',
      hostKeyFingerprint: HOST_KEY_FP,
    });
    expect(await readText(path.join(controllerHome(), '.ssh', 'cindy_known_hosts'))).toContain(`cindy-device-${TARGET} ${HOST_KEY}\n`);
    expect((await controllerRecord()).targets[TARGET].endpoint).toMatchObject({ hostname: '127.0.0.1', port: 40_001, transport: 'tunnel' });
    expect(controller.deviceHostFor(ALIAS)).toEqual({ deviceId: TARGET, available: true });
    const calls = w.invokes.length;
    target.peerOnline(w.self);
    await flush();
    expect(w.invokes).toHaveLength(calls);
  });

  it('leaves a device that offers no tunnel blocked, as before, without listening on a local port', async () => {
    w.reachableHosts = [];
    w.targetNoTunnel = true;
    await start();
    await flushUntil(async () => (await states())[0]?.state === 'unavailable');
    expect((await states())[0]).toMatchObject({ state: 'unavailable', reason: 'blocked', blocked: 'UNKNOWN', hostId: null });
    expect(w.tunnelPorts.size).toBe(0);
    expect(w.hosts.size).toBe(0);
  });

  it.each(['tunnel', 'direct', 'blocked'] as const)('rechecks a lost LAN route on same-revision reconnect and selects %s', async (route) => {
    w.reachableHosts = ['10.0.0.5'];
    w.targetNoTunnel = route === 'blocked';
    await startReady();
    expect(hostSpec()?.hostname).toBe('10.0.0.5');

    const calls = w.invokes.length;
    w.reachableHosts = route === 'direct' ? ['203.0.113.7'] : [];
    target.peerOnline(w.self);
    await flush();

    if (route === 'blocked') {
      expect((await states())[0]).toMatchObject({ state: 'unavailable', reason: 'blocked' });
      expect(controller.deviceHostFor(ALIAS)?.available).toBe(false);
    } else {
      expect(hostSpec()).toMatchObject({
        hostname: route === 'direct' ? '203.0.113.7' : '127.0.0.1',
        port: route === 'direct' ? 22 : w.tunnelPorts.get(TARGET),
        hostKeyAlias: `cindy-device-${TARGET}`,
      });
      expect(controller.deviceHostFor(ALIAS)?.available).toBe(true);
    }
    expect(w.tunnelPorts.size).toBe(route === 'tunnel' ? 1 : 0);
    expect(w.invokes.slice(calls).map((request) => request.action)).toEqual(['status']);
  });

  it('keeps the working tunnel when another SSH server answers on the cached LAN address', async () => {
    w.reachableHosts = [];
    await startReady();
    const port = w.tunnelPorts.get(TARGET);
    const calls = w.invokes.length;
    w.otherSshHost = '10.0.0.5';
    w.reachableHosts = [w.otherSshHost];
    target.peerOnline(w.self);
    await flush();
    expect(hostSpec()).toMatchObject({ hostname: '127.0.0.1', port });
    expect(w.tunnelPorts.get(TARGET)).toBe(port);
    expect(w.invokes).toHaveLength(calls);
  });

  it('skips a mismatched first candidate when selecting a direct route after a tunnel', async () => {
    w.reachableHosts = [];
    await startReady();
    w.otherSshHost = '203.0.113.7';
    w.reachableHosts = [w.otherSshHost, '10.0.0.5'];
    target.peerOnline(w.self);
    await flush();
    expect(hostSpec()).toMatchObject({ hostname: '10.0.0.5', port: 22, hostKeyFingerprint: HOST_KEY_FP });
    expect(w.tunnelPorts.size).toBe(0);
  });

  it('returns to LAN after same-revision reconnects away from home and back', async () => {
    w.reachableHosts = ['10.0.0.5'];
    await startReady();
    expect(hostSpec()?.hostname).toBe('10.0.0.5');

    w.reachableHosts = [];
    target.peerOnline(w.self);
    await flush();
    expect(hostSpec()?.hostname).toBe('127.0.0.1');

    w.reachableHosts = ['10.0.0.5'];
    target.peerOnline(w.self);
    await flush();
    expect(hostSpec()).toMatchObject({ hostname: '10.0.0.5', port: 22 });
    expect(w.tunnelPorts.size).toBe(0);
  });

  it('goes back to a direct address once one answers and stops listening for the tunnel', async () => {
    w.reachableHosts = [];
    await startReady();
    w.reachableHosts = ['10.0.0.5'];
    w.publicIp = '203.0.113.9';
    target.networkChanged();
    await flushUntil(() => hostSpec()?.hostname === '10.0.0.5');
    expect(hostSpec()).toMatchObject({ hostname: '10.0.0.5', port: 22, hostKeyAlias: `cindy-device-${TARGET}` });
    expect(w.tunnelPorts.size).toBe(0);
    expect((await controllerRecord()).targets[TARGET].endpoint).toMatchObject({ hostname: '10.0.0.5', transport: 'direct' });
  });

  it('listens again after a restart, on the same port when it is free and on a new one written to the host when it is not', async () => {
    w.reachableHosts = [];
    await startReady();
    const restart = async () => {
      controller.deactivate();
      expect(w.tunnelPorts.size).toBe(0);
      controller = makeController();
      controller.activate();
      await flushUntil(() => w.tunnelPorts.has(TARGET));
      await controller.idle();
    };
    await restart();
    expect(w.tunnelPorts.get(TARGET)).toBe(40_001);
    expect(hostSpec()?.port).toBe(40_001);
    w.takenPorts.add(40_001);
    await restart();
    expect(w.tunnelPorts.get(TARGET)).toBe(40_002);
    expect(hostSpec()).toMatchObject({ hostname: '127.0.0.1', port: 40_002, hostKeyFingerprint: HOST_KEY_FP });
    expect(controller.deviceHostFor(ALIAS)).toEqual({ deviceId: TARGET, available: true });
  });

  it('stops listening when the device leaves ready, and listens again when it comes back', async () => {
    w.reachableHosts = [];
    await startReady();
    await target.setEnabled(false);
    await flush();
    expect((await states())[0]).toMatchObject({ state: 'unavailable', reason: 'off' });
    expect(w.tunnelPorts.size).toBe(0);
    await target.setEnabled(true);
    await flushUntil(() => w.tunnelPorts.has(TARGET));
    expect((await states())[0]).toMatchObject({ state: 'ready', hostId: ALIAS });

    controller.revokedBy(TARGET);
    await controller.idle();
    expect(w.tunnelPorts.size).toBe(0);
    target.peerOnline(w.self);
    await flushUntil(() => w.tunnelPorts.has(TARGET));

    w.hosts.delete(ALIAS);
    controller.hostRemovedByUser(ALIAS);
    await controller.idle();
    expect(w.tunnelPorts.size).toBe(0);
    expect(controller.deviceHostFor(ALIAS)).toBeNull();
    await controller.restoreHost(TARGET);
    await flushUntil(() => w.tunnelPorts.has(TARGET));
    expect(hostSpec()).toMatchObject({ hostname: '127.0.0.1' });

    w.owner = 'owner-b';
    expect(await states()).toEqual([]);
    expect(w.tunnelPorts.size).toBe(0);
  });

  it('stops listening while 「控制它」 is off and listens on the same port once it is back on', async () => {
    w.reachableHosts = [];
    await startReady();
    w.controlDisabled = true;
    controller.settingsChanged();
    await controller.idle();
    expect(w.tunnelPorts.size).toBe(0);
    expect((await states())[0]).toMatchObject({ state: 'control-off' });
    expect(controller.deviceHostFor(ALIAS)).toEqual({ deviceId: TARGET, available: false });
    w.controlDisabled = false;
    controller.settingsChanged();
    await flushUntil(() => w.tunnelPorts.has(TARGET));
    await controller.idle();
    expect(w.tunnelPorts.get(TARGET)).toBe(40_001);
    expect(hostSpec()).toMatchObject({ hostname: '127.0.0.1', port: 40_001 });
    expect(controller.deviceHostFor(ALIAS)).toEqual({ deviceId: TARGET, available: true });
    expect((await states())[0]).toMatchObject({ state: 'ready', hostId: ALIAS });
  });
});

describe('SSH access controller: the person\'s deletion and unavailable devices', () => {
  it('never adds back a host the person deleted, and 「添加到 SSH 远程主机」 brings it back', async () => {
    await startReady();
    w.hosts.delete(ALIAS);
    controller.hostRemovedByUser(ALIAS);
    await controller.idle();
    expect((await states())[0]).toMatchObject({ state: 'user-deleted', hostId: null, alias: ALIAS });
    expect(controller.deviceHostFor(ALIAS)).toBeNull();

    const callsBefore = w.invokes.length;
    w.publicIp = '203.0.113.9';
    target.networkChanged();
    await flush();
    expect(w.invokes).toHaveLength(callsBefore);
    expect(w.hosts.has(ALIAS)).toBe(false);

    expect((await controller.restoreHost(TARGET))[0]).toMatchObject({ state: 'pending' });
    await flush();
    expect(hostSpec()).toMatchObject({ hostname: '203.0.113.9' });
    expect((await states())[0]).toMatchObject({ state: 'ready', hostId: ALIAS });

    w.hosts.delete(ALIAS);
    w.publicIp = '203.0.113.11';
    target.networkChanged();
    await flush();
    expect(w.hosts.has(ALIAS)).toBe(false);
    expect((await states())[0]).toMatchObject({ state: 'user-deleted' });
  });

  it('marks the host unavailable when the device turns access off, revokes this computer or leaves the account, and recovers', async () => {
    await startReady();
    await target.setEnabled(false);
    await flush();
    expect((await states())[0]).toMatchObject({ state: 'unavailable', reason: 'off', hostId: ALIAS });
    expect(controller.deviceHostFor(ALIAS)).toEqual({ deviceId: TARGET, available: false });
    expect(w.hosts.has(ALIAS)).toBe(true);
    await target.setEnabled(true);
    await flush();
    expect((await states())[0]).toMatchObject({ state: 'ready' });

    w.targetSettings = { ...w.targetSettings, revokedControllers: [w.self] };
    target.settingsChanged();
    controller.revokedBy(TARGET);
    await flush();
    expect((await states())[0]).toMatchObject({ state: 'unavailable', reason: 'revoked', hostId: ALIAS });
    expect(await targetFile()).not.toContain(await dedicatedPublicKey());
    w.targetSettings = { ...w.targetSettings, revokedControllers: [] };
    target.settingsChanged();
    target.peerOnline(w.self);
    await flush();
    expect(w.invokes.at(-1)?.action).toBe('enroll');
    expect((await states())[0]).toMatchObject({ state: 'ready' });

    controller.noteDeviceList([w.self]);
    await controller.idle();
    expect((await states())[0]).toMatchObject({ state: 'unavailable', reason: 'removed', hostId: ALIAS });
    controller.noteDeviceList([w.self, TARGET]);
    await controller.idle();
    expect((await states())[0]).toMatchObject({ state: 'pending' });
    target.peerOnline(w.self);
    await flush();
    expect((await states())[0]).toMatchObject({ state: 'ready' });
    expect(w.hosts.has(ALIAS)).toBe(true);
  });
});

describe('SSH access controller: the alias follows the device\'s name', () => {
  const RENAMED = 'cindy-studio-office';

  it('moves the host to cindy-<new name> without calling the device, keeping the pinned host key', async () => {
    await startReady();
    const before = hostSpec()!;
    const calls = w.invokes.length;
    w.peerName = 'Studio Office';
    controller.peerRenamed(TARGET);
    await flushUntil(() => w.hosts.has(RENAMED));
    expect(w.hosts.has(ALIAS)).toBe(false);
    expect(w.hosts.get(RENAMED)?.spec).toEqual({
      ...before, alias: RENAMED, displayName: 'Studio Office', previousDisplayName: 'Studio Cloud',
    });
    expect(w.invokes).toHaveLength(calls);
    expect(await states()).toEqual([{ deviceId: TARGET, alias: RENAMED, hostId: RENAMED, state: 'ready', reason: null, blocked: null }]);
    expect(controller.deviceHostFor(RENAMED)).toEqual({ deviceId: TARGET, available: true });
    expect(controller.deviceHostFor(ALIAS)).toBeNull();

    controller.peerRenamed(TARGET);
    await flush();
    expect([...w.hosts.keys()]).toEqual([RENAMED]);
    expect(w.invokes).toHaveLength(calls);
  });

  it('takes chooseDeviceAlias\'s next alias when the new one is taken, and keeps an alias remote sessions use', async () => {
    await startReady();
    w.hosts.set(RENAMED, { managed: false, spec: null });
    w.peerName = 'Studio Office';
    controller.peerRenamed(TARGET);
    await flushUntil(() => w.hosts.has('cindy-cloudhos'));
    expect(w.hosts.get(RENAMED)).toEqual({ managed: false, spec: null });
    expect(w.hosts.has(ALIAS)).toBe(false);
    expect(w.hosts.get('cindy-cloudhos')?.spec).toMatchObject({ hostKeyAlias: `cindy-device-${TARGET}`, hostKeyFingerprint: HOST_KEY_FP });

    w.sessionAliases.add('cindy-cloudhos');
    w.peerName = 'Studio Lab';
    controller.peerRenamed(TARGET);
    await flushUntil(async () => hostSpecFor('cindy-cloudhos')?.displayName === 'Studio Lab');
    expect([...w.hosts.keys()].sort()).toEqual(['cindy-cloudhos', RENAMED]);
    expect((await states())[0]).toMatchObject({ alias: 'cindy-cloudhos', hostId: 'cindy-cloudhos', state: 'ready' });
  });

  it('never adds back a host the person deleted when its device is renamed', async () => {
    await startReady();
    w.hosts.delete(ALIAS);
    controller.hostRemovedByUser(ALIAS);
    await controller.idle();
    w.peerName = 'Studio Office';
    controller.peerRenamed(TARGET);
    await flush();
    expect(w.hosts.size).toBe(0);
    expect((await states())[0]).toMatchObject({ state: 'user-deleted', hostId: null, alias: ALIAS });
  });
});

describe('SSH access controller: calls on the shared channel', () => {
  it('asks a device that needs a Cindy update again only after its version changes', async () => {
    w.targetOld = true;
    target = makeTarget();
    controller = makeController();
    controller.activate();
    controller.notePeerVersion(TARGET, '0.1.140');
    await target.activate();
    await flush();
    expect(w.invokes.map((request) => request.action)).toEqual(['enroll']);
    expect(await states()).toEqual([{ deviceId: TARGET, alias: null, hostId: null, state: 'needs-update', reason: null, blocked: null }]);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    controller.notePeerVersion(TARGET, '0.1.140');
    await flush();
    expect(w.invokes).toHaveLength(1);

    w.targetOld = false;
    controller.notePeerVersion(TARGET, '0.1.150');
    await flush();
    expect(w.invokes.map((request) => request.action)).toEqual(['enroll', 'status', 'enroll']);
    expect((await states())[0]).toMatchObject({ state: 'ready', hostId: ALIAS });
  });

  it('retries a busy device after 30 s, 2 min and 10 min, then waits for its next announce', async () => {
    w.busy = 10;
    await start();
    expect(w.invokes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(40_000);
    await controller.idle();
    await vi.advanceTimersByTimeAsync(150_000);
    await controller.idle();
    await vi.advanceTimersByTimeAsync(700_000);
    await controller.idle();
    expect(w.invokes).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    await controller.idle();
    expect(w.invokes).toHaveLength(4);
    w.busy = 0;
    target.peerOnline(w.self);
    await flush();
    expect((await states())[0]).toMatchObject({ state: 'ready' });
  });

  it('keeps one call in flight per device and runs the latest announce once afterwards', async () => {
    w.hold = held();
    await start({ holdCalls: true });
    expect(w.invokes).toHaveLength(1);
    controller.receiveAnnounce(TARGET, { version: 1, enabled: true, revision: 1, authorized: false });
    controller.receiveAnnounce(TARGET, { version: 1, enabled: true, revision: 2, authorized: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(w.invokes).toHaveLength(1);
    w.hold.release();
    w.hold = null;
    await flush();
    expect(w.invokes.map((request) => request.action)).toEqual(['enroll', 'enroll']);
    expect((await states())[0]).toMatchObject({ state: 'ready' });
  });

  it('drops a call in flight when the account changes', async () => {
    w.hold = held();
    await start({ holdCalls: true });
    expect(w.invokes).toHaveLength(1);
    w.owner = 'owner-b';
    w.hold.release();
    w.hold = null;
    await flush();
    expect(w.hosts.size).toBe(0);
    expect(await states()).toEqual([]);
    expect(await readText(path.join(controllerHome(), '.ssh', 'cindy_known_hosts'))).toBeNull();
    const ownerA = JSON.parse((await readText(path.join(w.root, 'controller-profile', 'owners', 'owner-a', 'ssh-device-access.json')))!);
    expect(ownerA.targets[TARGET]).toMatchObject({ status: 'pending', hostAdded: false });
  });

  it('settles a committed restore cache and schedules refresh even if the calling document closes right after rename', async () => {
    await start();
    expect((await states())[0]).toMatchObject({ state: 'ready', alias: ALIAS });
    w.hosts.delete(ALIAS);
    controller.hostRemovedByUser(ALIAS);
    await flush();
    expect((await states())[0]).toMatchObject({ state: 'user-deleted' });

    const recordFile = path.join(w.root, 'controller-profile', 'owners', 'owner-a', 'ssh-device-access.json');
    let docAlive = true;
    let closedAfterRename = false;
    const realRename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (src, dest) => {
      await realRename(src, dest);
      if (!closedAfterRename && path.resolve(String(dest)).toLowerCase() === path.resolve(recordFile).toLowerCase()) {
        closedAfterRename = true;
        docAlive = false;
      }
    });
    try {
      await expect(handleSshDeviceHostsRequest(controller, { operation: 'restore', deviceId: TARGET }, () => {
        if (!docAlive) throw new Error('document closed');
      })).rejects.toThrow('document closed');
      expect(closedAfterRename).toBe(true);
    } finally {
      renameSpy.mockRestore();
    }
    await flush();
    expect((await states())[0]).toMatchObject({ state: 'ready', alias: ALIAS });
    expect(w.hosts.has(ALIAS)).toBe(true);
  });
});

describe('SSH device hosts IPC body', () => {
  it('validates requests and answers an empty list before the controller exists', async () => {
    await expect(handleSshDeviceHostsRequest(null, { operation: 'restore' })).rejects.toThrow('[INVALID_PARAMS]');
    await expect(handleSshDeviceHostsRequest(null, { operation: 'read', extra: 1 })).rejects.toThrow('[INVALID_PARAMS]');
    await expect(handleSshDeviceHostsRequest(null, { operation: 'read' })).resolves.toEqual([]);
  });
});
