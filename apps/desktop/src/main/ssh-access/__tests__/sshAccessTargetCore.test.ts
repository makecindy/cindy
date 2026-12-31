import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SshAccessAnnounce } from '@cindy/device-link';
import { CLOUD_GUEST_FILE_MARKER } from '../authorizedKeysFile.js';
import { createSshAccessTarget, type SshAccessSettings, type SshAccessTarget } from '../sshAccessTargetCore.js';
import { SSH_ACCESS_MAX_MANUAL_KEYS } from '../sshAccessRecord.js';
import { handleSshAccessRequest } from '../ipc.desktop.js';

vi.mock('../../logger', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));
vi.mock('electron', () => ({ ipcMain: { handle() {} }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent() {}, isTrustedAppRendererWindow: () => true }));
vi.mock('../sshAccessTarget.desktop.js', () => ({ currentSshAccessTarget: () => null }));

const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJfYPtO9L0UmsOJcs+BJ3iMNHFGtQIONiQHLRdZfuvr7';
const FP_A = 'SHA256:djvBZ5K68oGMBtD5pFWRAPELgttcdadkztqINg63Joc';
const KEY_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMaGP9ZBWsUOAER5H5Zf4eYmzMBURk1Zj2heBDSMKSOi';
const FP_B = 'SHA256:mPr78KSflLHkRNgS3SpYoVqLKVcOT11nnMVTK+2G96Q';
const KEY_C = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJKEt0idaTeuNCEMu+wXT8G+Y6mBJ+zDXpCTg20sfDgC';

function ed25519Key(index: number): string {
  const field = (bytes: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, bytes.length]), bytes]);
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from('ssh-ed25519')), field(Buffer.alloc(32, index + 1))]).toString('base64')}`;
}

interface Harness {
  home: string;
  userData: string;
  owner: string | null;
  settings: SshAccessSettings;
  cloudGuest: boolean;
  sshdReachable: boolean;
  lanAddresses: Array<{ kind: 'lan'; host: string }>;
  publicIpv4: string | null;
  peers: string[];
  directory: string[] | null;
  directoryReads: number;
  announces: Array<[string, SshAccessAnnounce]>;
  terminated: string[][];
  revoked: string[];
  endsKeySessions: boolean;
}

let h: Harness;
let targets: SshAccessTarget[] = [];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ssh-target-'));
  h = {
    home: path.join(root, 'home'), userData: path.join(root, 'profile'), owner: 'owner-a',
    settings: { remoteControlEnabled: true, revokedControllers: [] }, cloudGuest: false, sshdReachable: true,
    lanAddresses: [{ kind: 'lan', host: '10.0.0.5' }], publicIpv4: '203.0.113.7', peers: ['laptop', 'studio'],
    directory: ['laptop', 'studio', 'phone'], directoryReads: 0, announces: [], terminated: [], revoked: [], endsKeySessions: true,
  };
});
afterEach(async () => {
  for (const target of targets) target.deactivate();
  targets = [];
  vi.useRealTimers();
  await fs.rm(path.dirname(h.home), { recursive: true, force: true });
});

function makeTarget(platform = 'linux', profileKey = 'profileA', retired: string[] = []): SshAccessTarget {
  const target = createSshAccessTarget({
    platform,
    homeDir: () => h.home,
    profileKey,
    retiredProfileKeys: () => retired,
    ownerScope: () => (h.owner ? `cloud:${h.owner}:1` : null),
    recordPath: () => (h.owner ? path.join(h.userData, 'owners', h.owner, 'ssh-access.json') : null),
    managedCloudInstance: () => false,
    detectCloudGuest: async () => h.cloudGuest,
    readSettings: () => h.settings,
    writeEnabledOverride: async (value) => {
      const { sshAccessEnabled: _previous, ...rest } = h.settings;
      h.settings = value === undefined ? rest : { ...rest, sshAccessEnabled: value };
    },
    onlineDesktopPeers: () => h.peers,
    sendAnnounce: (deviceId, payload) => { h.announces.push([deviceId, payload]); },
    revokeDevice: async (deviceId) => {
      h.revoked.push(deviceId);
      h.settings = { ...h.settings, revokedControllers: [...h.settings.revokedControllers, deviceId] };
    },
    readDeviceDirectory: async () => { h.directoryReads += 1; return h.directory; },
    probeSshd: async () => h.sshdReachable,
    readEndpointFacts: async () => ({ user: 'ubuntu', port: 22, lanAddresses: h.lanAddresses, mdnsName: null, hostKeys: [KEY_C] }),
    readPublicIpv4: async () => h.publicIpv4,
    terminator: {
      endsKeySessions: h.endsKeySessions,
      terminateFingerprints: async (fingerprints) => { h.terminated.push([...fingerprints].sort()); return { supported: true, terminated: fingerprints.size, unmapped: 0 }; },
      terminateAll: async () => ({ supported: true, terminated: 0, unmapped: 0 }),
    },
    log: { info() {}, warn() {} },
  });
  targets.push(target);
  return target;
}

const userFile = () => path.join(h.home, '.ssh', 'authorized_keys');
const cloudFile = () => path.join(h.home, '.ssh', 'cindy-owner-authorized-keys');
const readText = (file: string) => fs.readFile(file, 'utf8').catch(() => null);
const recordFile = (owner = 'owner-a') => path.join(h.userData, 'owners', owner, 'ssh-access.json');
const enroll = (target: SshAccessTarget, deviceId: string, publicKey: string) =>
  target.handleRemote(deviceId, { action: 'enroll', requestId: `req-${deviceId}-0001`, publicKey });
async function settle(target: SshAccessTarget) { for (let i = 0; i < 3; i += 1) await target.readLocal(); }

it.each(['window', 'retry', 'owner', 'lease', 'retry-lease'])('settles a committed key revocation across %s', async boundary => {
  const target = makeTarget();
  await target.activate();
  await target.setEnabled(true);
  await target.addManualKey(KEY_A);
  await target.addManualKey(KEY_B);
  let committed = false, lease = true, failOnce = boundary.startsWith('retry');
  const rename = fs.rename.bind(fs);
  const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to === userFile() && failOnce) { failOnce = false; throw Error('temporary publication failure'); }
    await rename(from, to);
    if (to === recordFile()) { committed = true; if (boundary === 'owner') h.owner = 'owner-b'; }
  });
  try {
    const document = () => { if (committed) throw Error('window closed'); };
    const scope = () => { if (!lease || (committed && boundary === 'lease')) throw Error('lease retired'); };
    await expect(handleSshAccessRequest(target, { operation: 'remove-key', fingerprint: FP_A }, document, scope)).rejects.toThrow('window closed');
    expect(JSON.parse((await fs.readFile(recordFile(), 'utf8'))).manualKeys.map((k: { fingerprint: string }) => k.fingerprint)).toEqual([FP_B]);
    if (boundary.startsWith('retry')) {
      lease = boundary !== 'retry-lease';
      await vi.advanceTimersByTimeAsync(30_000);
      await settle(target);
    }
    const active = boundary === 'window' || boundary === 'retry';
    const content = await readText(userFile());
    expect(content?.includes(KEY_A)).toBe(!active);
    expect(content).toContain(KEY_B);
    expect(await readText(recordFile('owner-b'))).toBeNull();
    expect(h.terminated).toEqual(active ? [[FP_A]] : []);
  } finally { spy.mockRestore(); }
});

describe('SSH access target: effective setting', () => {
  it('stores only the person\'s choice, follows the default after "restore default", and empties the file while off', async () => {
    const target = makeTarget();
    await target.activate();
    expect(await target.readLocal()).toMatchObject({
      supported: true, setting: false, defaultSetting: false, customized: false, enabled: false, endsDeviceSessions: true,
    });

    await target.setEnabled(true);
    expect(h.settings.sshAccessEnabled).toBe(true);
    expect((await enroll(target, 'laptop', KEY_A)).authorized).toBe(true);
    expect(await readText(userFile())).toContain(`${KEY_A} cindy-device:laptop`);

    const restored = await target.setEnabled(null);
    expect('sshAccessEnabled' in h.settings).toBe(false);
    expect(restored).toMatchObject({ setting: false, customized: false, enabled: false });
    expect(restored.devices).toEqual([expect.objectContaining({ deviceId: 'laptop', fingerprint: FP_A, active: false })]);
    expect(await readText(userFile())).toBe('');
    expect(h.terminated).toEqual([[FP_A]]);

    await target.setEnabled(true);
    expect(await readText(userFile())).toContain(KEY_A);
    h.settings = { ...h.settings, remoteControlEnabled: false };
    target.settingsChanged();
    expect((await target.readLocal()).enabled).toBe(false);
    expect(await readText(userFile())).toBe('');
    h.settings = { ...h.settings, remoteControlEnabled: true };
    target.settingsChanged();
    await settle(target);
    expect(await readText(userFile())).toContain(KEY_A);
  });

  it('is on by default on a Cindy cloud guest, whose file always starts with the marker line', async () => {
    h.cloudGuest = true;
    const target = makeTarget();
    await target.activate();
    expect(await target.readLocal()).toMatchObject({ cloudGuest: true, defaultSetting: true, setting: true, enabled: true,
      endpoint: { user: 'ubuntu', port: 22, addresses: [{ kind: 'public', host: '203.0.113.7' }, { kind: 'lan', host: '10.0.0.5' }] } });
    await enroll(target, 'laptop', KEY_A);
    expect(await readText(cloudFile())).toBe(`${CLOUD_GUEST_FILE_MARKER}\n# >>> Cindy SSH access profileA >>>\n${KEY_A} cindy-device:laptop\n# <<< Cindy SSH access profileA <<<\n`);
    await target.setEnabled(false);
    expect(await readText(cloudFile())).toBe(`${CLOUD_GUEST_FILE_MARKER}\n`);
    await target.setEnabled(null);
    expect(await readText(cloudFile())).toContain(KEY_A);
    expect(await readText(userFile())).toBeNull();
  });

  it.each([false, true])('ends access through keys a retired profile left behind: cloud guest %s', async (cloudGuest) => {
    h.cloudGuest = cloudGuest;
    h.settings = { ...h.settings, sshAccessEnabled: true };
    const file = cloudGuest ? cloudFile() : userFile();
    const before = makeTarget('linux', 'old');
    await before.activate();
    await enroll(before, 'laptop', KEY_A);
    await before.addManualKey(KEY_B);
    before.deactivate();
    const left = await readText(file);

    const target = makeTarget('linux', 'new', ['old']);
    await target.activate();
    expect(await readText(file)).toBe(left!.replaceAll('access old', 'access new'));
    expect(h.terminated).toEqual([]);
    await target.removeDevice('laptop');
    expect(await readText(file)).not.toContain(KEY_A);
    expect(h.terminated).toEqual([[FP_A]]);

    await fs.writeFile(file, left!);
    await target.signedOut();
    expect(await readText(file)).toBe(cloudGuest ? `${CLOUD_GUEST_FILE_MARKER}\n` : '');
    expect(h.terminated).toEqual([[FP_A], [FP_B, FP_A].sort()]);
  });

  it('reports Windows as unsupported and never writes there', async () => {
    const target = makeTarget('win32');
    await target.activate();
    const status = await target.handleRemote('laptop', { action: 'status' });
    expect(status).toMatchObject({ enabled: false, blocked: 'PLATFORM_UNSUPPORTED', authorized: false, endpoint: null });
    await expect(enroll(target, 'laptop', KEY_A)).rejects.toThrow('[SSH_ACCESS_DISABLED]');
    expect(await readText(userFile())).toBeNull();
  });
});

describe('SSH access target: fake-IP filtering before the address cap', () => {
  it('filters fake IPv4, IPv4-mapped IPv6, and RFC 5180 IPv6 before applying the 8-address limit', async () => {
    h.cloudGuest = true;
    h.publicIpv4 = '198.18.0.1';
    h.lanAddresses = [
      { kind: 'lan', host: '198.18.0.2' },
      { kind: 'lan', host: '198.19.255.1' },
      { kind: 'lan', host: '192.168.1.1' },
      { kind: 'lan', host: '192.168.1.2' },
      { kind: 'lan', host: '192.168.1.3' },
      { kind: 'lan', host: '192.168.1.4' },
      { kind: 'lan', host: '192.168.1.5' },
      { kind: 'lan', host: '192.168.1.6' },
      { kind: 'lan', host: '::ffff:c612:1' },
      { kind: 'lan', host: '2001:2::1' },
      { kind: 'lan', host: '2001:2:1::1' },
      { kind: 'lan', host: '2001:db8::9' },
      { kind: 'lan', host: '2001:db8::10' },
    ];
    const target = makeTarget();
    await target.activate();
    expect((await target.readLocal()).endpoint?.addresses).toEqual([
      { kind: 'lan', host: '192.168.1.1' },
      { kind: 'lan', host: '192.168.1.2' },
      { kind: 'lan', host: '192.168.1.3' },
      { kind: 'lan', host: '192.168.1.4' },
      { kind: 'lan', host: '192.168.1.5' },
      { kind: 'lan', host: '192.168.1.6' },
      { kind: 'lan', host: '2001:2:1::1' },
      { kind: 'lan', host: '2001:db8::9' },
    ]);
  });
});

describe('SSH access target: the device-link tunnel', () => {
  it('offers the tunnel only with a reachable sshd, and lets only an enrolled, allowed device reach this machine\'s sshd port', async () => {
    const target = makeTarget();
    await target.activate();
    expect(await target.handleRemote('laptop', { action: 'status' })).not.toHaveProperty('transports');
    expect(await target.tunnelPort('laptop')).toBeNull();
    await target.setEnabled(true);
    expect(await target.handleRemote('laptop', { action: 'status' })).toMatchObject({ authorized: false, transports: ['tunnel'] });
    expect(await target.tunnelPort('laptop')).toBeNull();
    let notified = 0;
    const stop = target.subscribe(() => { notified += 1; });
    await enroll(target, 'laptop', KEY_A);
    expect(notified).toBeGreaterThan(0);
    expect(await target.tunnelPort('laptop')).toBe(22);
    expect([target.tunnelAllowed('laptop'), target.tunnelAllowed('studio')]).toEqual([true, false]);

    h.settings = { ...h.settings, revokedControllers: ['laptop'] };
    expect(target.tunnelAllowed('laptop')).toBe(false);
    expect(await target.tunnelPort('laptop')).toBeNull();
    h.settings = { ...h.settings, revokedControllers: [] };
    expect(target.tunnelAllowed('laptop')).toBe(true);

    h.sshdReachable = false;
    target.networkChanged();
    await settle(target);
    expect(await target.handleRemote('laptop', { action: 'status' })).not.toHaveProperty('transports');
    expect(target.tunnelAllowed('laptop')).toBe(false);
    stop();
    notified = 0;
    h.sshdReachable = true;
    target.networkChanged();
    await settle(target);
    expect(notified).toBe(0);
    expect(target.tunnelAllowed('laptop')).toBe(true);
  });
});

describe('SSH access target: keys', () => {
  it('enrolls idempotently, replaces the caller\'s own key without ending its sessions, and refuses a key another device holds', async () => {
    h.settings.sshAccessEnabled = true;
    const target = makeTarget();
    await target.activate();
    const first = await enroll(target, 'laptop', KEY_A);
    expect(first).toMatchObject({ version: 1, enabled: true, blocked: null, authorized: true, endpoint: { user: 'ubuntu', port: 22 } });
    expect(await enroll(target, 'laptop', KEY_A)).toEqual(first);
    await expect(enroll(target, 'studio', KEY_A)).rejects.toThrow('[SSH_ACCESS_KEY_IN_USE]');
    await target.addManualKey(`${KEY_C} me@home`, '');
    await expect(enroll(target, 'studio', KEY_C)).rejects.toThrow('[SSH_ACCESS_KEY_IN_USE]');

    await enroll(target, 'laptop', KEY_B);
    const content = await readText(userFile());
    expect(content).toContain(`${KEY_B} cindy-device:laptop`);
    expect(content).not.toContain(KEY_A);
    expect(content).toContain(`${KEY_C} cindy-manual:me@home`);
    expect(h.terminated).toEqual([]);
    expect(await target.handleRemote('laptop', { action: 'withdraw', requestId: 'withdraw-0001' })).toMatchObject({ authorized: false });
    expect(await readText(userFile())).not.toContain(KEY_B);
    expect(h.terminated).toEqual([]);
    await expect(target.handleRemote('laptop', { action: 'enroll', requestId: 'x', publicKey: KEY_A })).rejects.toThrow('[SSH_ACCESS_INVALID]');

    await target.setEnabled(false);
    await expect(enroll(target, 'studio', KEY_B)).rejects.toThrow('[SSH_ACCESS_DISABLED]');
  });

  it('drops the line and ends that key\'s sessions on revocation, removal from the account and an account switch', async () => {
    h.settings.sshAccessEnabled = true;
    const target = makeTarget();
    await target.activate();
    await enroll(target, 'laptop', KEY_A);
    await enroll(target, 'studio', KEY_B);
    await target.addManualKey(KEY_C, 'work');

    h.settings = { ...h.settings, revokedControllers: ['laptop'] };
    target.settingsChanged();
    await settle(target);
    expect(await readText(userFile())).not.toContain(KEY_A);
    expect(h.terminated).toEqual([[FP_A]]);
    expect(JSON.parse((await readText(recordFile()))!).devices).not.toHaveProperty('laptop');

    target.noteDeviceList(['laptop', 'phone'], Date.now());
    await settle(target);
    expect(await readText(userFile())).not.toContain(KEY_B);
    expect(h.terminated).toEqual([[FP_A], [FP_B]]);

    h.owner = 'owner-b';
    await target.activate();
    expect(await readText(userFile())).toBe('');
    expect(h.terminated.at(-1)).toEqual(['SHA256:XySgr8Xym3UBX0xPo8AkyHRPb4jhTA2wFX9VQNbhHCU']);
    expect(JSON.parse((await readText(recordFile('owner-a')))!).manualKeys).toHaveLength(1);
  });

  it('removes a device row by revoking its remote access and reports the sessions it ended', async () => {
    h.settings.sshAccessEnabled = true;
    const target = makeTarget();
    await target.activate();
    await enroll(target, 'studio', KEY_B);
    const result = await target.removeDevice('studio');
    expect(h.revoked).toEqual(['studio']);
    expect(result).toMatchObject({ revoked: true, sessions: { supported: true, terminated: 1, unmapped: 0 } });
    expect(result.state.devices).toEqual([]);
    expect(await readText(userFile())).not.toContain(KEY_B);
    expect((await target.removeDevice('studio')).revoked).toBe(false);
  });

  it('tells the settings UI before a revocation whether the device\'s sessions can be ended here', async () => {
    h.endsKeySessions = false;
    const target = makeTarget('linux');
    await target.activate();
    expect((await target.readLocal()).endsDeviceSessions).toBe(false);
  });
});

describe('SSH access target: cloud guest boot', () => {
  it('imports a hand-maintained file as manual keys before taking it over, then clears the boot gate', async () => {
    h.cloudGuest = true;
    await fs.mkdir(path.join(h.home, '.ssh'), { recursive: true });
    await fs.writeFile(cloudFile(), `# kept by me\n${KEY_C} me@home\n`);
    await fs.writeFile(`${cloudFile()}.held`, `${CLOUD_GUEST_FILE_MARKER}\n${KEY_A} cindy-device:old\n`);
    const target = makeTarget();
    await target.activate();
    const state = await target.readLocal();
    expect(state.manualKeys).toEqual([expect.objectContaining({ label: 'imported', active: true })]);
    expect(await readText(cloudFile())).toBe(`${CLOUD_GUEST_FILE_MARKER}\n# >>> Cindy SSH access profileA >>>\n${KEY_C} cindy-manual:imported\n# <<< Cindy SSH access profileA <<<\n`);
    expect(await readText(`${cloudFile()}.held`)).toBeNull();
  });

  it('never takes over a hand-maintained file with keys it cannot import, and leaves the held copy to the image', async () => {
    h.cloudGuest = true;
    await fs.mkdir(path.join(h.home, '.ssh'), { recursive: true });
    const handMade = `ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQDP863DXU2kt+JxGl4OIGkm5niIiGGWywhJGTjR7FoN me\n${KEY_C}\n`;
    await fs.writeFile(cloudFile(), handMade);
    await fs.writeFile(`${cloudFile()}.held`, `${CLOUD_GUEST_FILE_MARKER}\n`);
    const target = makeTarget();
    await target.activate();
    expect(await target.readLocal()).toMatchObject({ enabled: true, blocked: 'AUTHORIZED_KEYS_UNSUPPORTED', manualKeys: [] });
    expect(await readText(cloudFile())).toBe(handMade);
    expect(await readText(`${cloudFile()}.held`)).not.toBeNull();
  });

  it('reads the device list before the first write so a device removed while it was off never gets back in', async () => {
    h.cloudGuest = true;
    await fs.mkdir(path.dirname(recordFile()), { recursive: true });
    await fs.writeFile(recordFile(), JSON.stringify({ version: 1, manualKeys: [], devices: {
      laptop: { publicKey: KEY_A, fingerprint: FP_A, enrolledAt: 1 }, studio: { publicKey: KEY_B, fingerprint: FP_B, enrolledAt: 2 } } }));
    h.directory = ['laptop'];
    const target = makeTarget();
    await target.activate();
    expect(h.directoryReads).toBe(1);
    const content = await readText(cloudFile());
    expect(content).toContain(KEY_A);
    expect(content).not.toContain(KEY_B);
  });

  it('keeps cloud device keys held when the first directory read fails, then releases only listed devices', async () => {
    h.cloudGuest = true;
    h.directory = null;
    await fs.mkdir(path.dirname(recordFile()), { recursive: true });
    await fs.mkdir(path.dirname(cloudFile()), { recursive: true });
    await fs.writeFile(recordFile(), JSON.stringify({ version: 1, manualKeys: [], devices: {
      laptop: { publicKey: KEY_A, fingerprint: FP_A, enrolledAt: 1 },
      studio: { publicKey: KEY_B, fingerprint: FP_B, enrolledAt: 2 },
    } }));
    await fs.writeFile(`${cloudFile()}.held`, `${CLOUD_GUEST_FILE_MARKER}\n${KEY_A} cindy-device:laptop\n${KEY_B} cindy-device:studio\n`);
    const target = makeTarget();
    const starting = target.activate();
    await vi.advanceTimersByTimeAsync(10_000);
    await starting;
    expect(await readText(cloudFile())).not.toContain(KEY_A);
    expect(await readText(cloudFile())).not.toContain(KEY_B);
    expect(await readText(`${cloudFile()}.held`)).not.toBeNull();

    h.directory = ['laptop'];
    target.noteDeviceList(h.directory, Date.now());
    await settle(target);
    expect(await readText(cloudFile())).toContain(KEY_A);
    expect(await readText(cloudFile())).not.toContain(KEY_B);
    expect(await readText(`${cloudFile()}.held`)).toBeNull();
  });
});

describe('SSH access target: a device that signed in after the last list read', () => {
  it('is checked against the list at once, within the list\'s minimum interval, not at the next periodic read', async () => {
    h.cloudGuest = true;
    h.directory = ['laptop'];
    const target = makeTarget();
    await target.activate();
    await enroll(target, 'laptop', KEY_A);
    await vi.advanceTimersByTimeAsync(10_000);
    await settle(target);
    const reads = h.directoryReads;
    expect(reads).toBeGreaterThanOrEqual(1);
    h.directory = ['laptop', 'studio'];
    expect(await enroll(target, 'studio', KEY_B)).toMatchObject({ enabled: true, authorized: false });
    await enroll(target, 'phone', ed25519Key(5));
    await vi.advanceTimersByTimeAsync(10_000);
    await settle(target);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.directoryReads).toBe(reads + 1);
    expect(await readText(cloudFile())).toContain(`${KEY_B} cindy-device:studio`);
    expect(await readText(cloudFile())).not.toContain(ed25519Key(5));
    expect(h.announces.filter(([deviceId]) => deviceId === 'studio').at(-1)?.[1]).toMatchObject({ enabled: true, authorized: true });
  });
});

describe('SSH access target: announce', () => {
  it('announces when local sshd becomes reachable without a settings or network change', async () => {
    h.settings.sshAccessEnabled = true;
    h.sshdReachable = false;
    const target = makeTarget();
    await target.activate();
    expect((await target.readLocal()).blocked).toBe('SSHD_UNREACHABLE');
    await vi.advanceTimersByTimeAsync(1_000);
    h.announces.length = 0;
    h.sshdReachable = true;
    await vi.advanceTimersByTimeAsync(30_000);
    await target.readLocal();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.announces.some(([, payload]) => payload.enabled && payload.authorized === false)).toBe(true);
    expect((await target.readLocal()).blocked).toBeNull();
  });

  it('sends nothing while off to peers without a key, then one push per peer for each change', async () => {
    const target = makeTarget();
    await target.activate();
    target.peerOnline('laptop');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.announces).toEqual([]);

    await target.setEnabled(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.announces.map(([id, payload]) => [id, payload.enabled, payload.authorized])).toEqual([['laptop', true, false], ['studio', true, false]]);
    const revision = h.announces[0]![1].revision;

    h.announces = [];
    await enroll(target, 'laptop', KEY_A);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.announces).toEqual([]);
    target.peerOnline('laptop');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.announces).toEqual([['laptop', { version: 1, enabled: true, revision, authorized: true }]]);

    h.announces = [];
    await target.setEnabled(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.announces.map(([id, payload]) => [id, payload.enabled])).toEqual([['laptop', false], ['studio', false]]);
    h.announces = [];
    target.peerOnline('studio');
    target.peerOnline('laptop');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.announces.map(([id]) => id)).toEqual(['laptop']);
  });
});

describe('SSH access settings IPC body', () => {
  it('runs the operations on the real target and maps its errors', async () => {
    h.settings.sshAccessEnabled = true;
    const target = makeTarget();
    await target.activate();
    const added = await handleSshAccessRequest(target, { operation: 'add-key', publicKey: `${KEY_C} me@home`, label: 'Work laptop' });
    expect(added).toMatchObject({ fingerprint: 'SHA256:XySgr8Xym3UBX0xPo8AkyHRPb4jhTA2wFX9VQNbhHCU',
      state: { manualKeys: [{ label: 'Work laptop', active: true }] } });
    await expect(handleSshAccessRequest(target, { operation: 'add-key', publicKey: KEY_C })).rejects.toThrow('[ALREADY_EXISTS]');
    await expect(handleSshAccessRequest(target, { operation: 'add-key', publicKey: `no-pty ${KEY_A}` })).rejects.toThrow('[INVALID_PARAMS]');
    await expect(handleSshAccessRequest(target, { operation: 'remove-key', fingerprint: 'SHA256:XySgr8Xym3UBX0xPo8AkyHRPb4jhTA2wFX9VQNbhHCU' }))
      .resolves.toMatchObject({ manualKeys: [] });
    expect(h.terminated).toEqual([['SHA256:XySgr8Xym3UBX0xPo8AkyHRPb4jhTA2wFX9VQNbhHCU']]);
  });

  it('refuses a key past the limit of added keys with a code of its own', async () => {
    h.settings.sshAccessEnabled = true;
    const target = makeTarget();
    await target.activate();
    const keys = Array.from({ length: SSH_ACCESS_MAX_MANUAL_KEYS + 1 }, (_, index) => ed25519Key(index));
    for (const key of keys.slice(0, -1)) await target.addManualKey(key);
    await expect(handleSshAccessRequest(target, { operation: 'add-key', publicKey: keys.at(-1)! }))
      .rejects.toThrow(/^\[SSH_ACCESS_KEY_LIMIT\] /);
    await expect(target.addManualKey(keys.at(-1)!)).rejects.toMatchObject({ code: 'SSH_ACCESS_UNAVAILABLE' });
    expect((await target.readLocal()).manualKeys).toHaveLength(SSH_ACCESS_MAX_MANUAL_KEYS);
  });

  it('rejects malformed requests before the target and hides unexpected failures', async () => {
    const calls: string[] = [];
    const fake = new Proxy({}, { get: (_target, name) => async () => { calls.push(String(name)); throw new Error('/Users/someone/.ssh: EACCES'); } });
    for (const request of [{ operation: 'drop-all' }, { operation: 'read', extra: 1 }, { operation: 'remove-key', fingerprint: 'md5:aa' },
      { operation: 'add-key', publicKey: 'x'.repeat(5000) }, { operation: 'set-enabled', enabled: 'yes' }, { operation: 'remove-device' }]) {
      await expect(handleSshAccessRequest(fake as SshAccessTarget, request), JSON.stringify(request).slice(0, 60)).rejects.toThrow('[INVALID_PARAMS]');
    }
    expect(calls).toEqual([]);
    await expect(handleSshAccessRequest(null, { operation: 'read' })).rejects.toThrow('[PRECONDITION_FAILED]');
    await expect(handleSshAccessRequest(fake as SshAccessTarget, { operation: 'end-sessions' })).rejects.toThrow(/^\[INTERNAL\] SSH access request failed$/);
  });
});
