import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.js';
import { linuxCutoverPaths, publishLinuxRetirement } from '../../desktop/src/main/linuxCutoverBinding.js';
import { sshKeyFingerprint } from '../../desktop/src/main/ssh-access/sshAccessRecord.js';
import { createSshAccessTarget, type SshAccessSettings } from '../../desktop/src/main/ssh-access/sshAccessTargetCore.js';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { openLinuxCutover } from './agent/linux-production-cutover.js';
import { resolveHostRegion } from './profile-path.mjs';
import { createHostSshAccessTarget } from './ssh-access.js';

const OWNER = 'synthetic-ssh-owner';
const LAPTOP = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJfYPtO9L0UmsOJcs+BJ3iMNHFGtQIONiQHLRdZfuvr7';
const MANUAL = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMaGP9ZBWsUOAER5H5Zf4eYmzMBURk1Zj2heBDSMKSOi';
const PERSONAL = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJKEt0idaTeuNCEMu+wXT8G+Y6mBJ+zDXpCTg20sfDgC';
const OTHER_BLOCK = `# >>> Cindy SSH access 0123456789ab >>>\n${PERSONAL} cindy-device:other\n# <<< Cindy SSH access 0123456789ab <<<\n`;
const BEFORE = `# mine\r\n${PERSONAL} home\n`;
const AFTER = `${OTHER_BLOCK}\n# last line without a newline`;
const linuxProfiles = { skip: process.platform === 'win32' || process.getuid?.() === 0 };
const blockOf = (profile: string) => `Cindy SSH access ${createHash('sha256').update(profile).digest('hex').slice(0, 12)}`;

function ports(home: string, terminated: string[]) {
  const settings: SshAccessSettings = { remoteControlEnabled: true, revokedControllers: [], sshAccessEnabled: true };
  return {
    settings,
    machine: {
      platform: 'linux',
      homeDir: () => home,
      detectCloudGuest: async () => false,
      probeSshd: async () => true,
      readEndpointFacts: async () => ({ user: 'person', port: 22, lanAddresses: [], mdnsName: null, hostKeys: [] }),
      readPublicIpv4: async () => null,
      connectTunnel: async () => assert.fail('No tunnel in this test'),
      terminator: {
        endsKeySessions: true,
        terminateFingerprints: async (fingerprints: ReadonlySet<string>) => {
          terminated.push(...fingerprints);
          return { supported: true, terminated: fingerprints.size, unmapped: 0 };
        },
        terminateAll: async () => ({ supported: true, terminated: 0, unmapped: 0 }),
      },
    },
    readSettings: () => settings,
    writeEnabledOverride: async (value: boolean | undefined) => { settings.sshAccessEnabled = value; },
    onlineDesktopPeers: () => [],
    sendAnnounce() {},
    revokeDevice: async (deviceId: string) => { settings.revokedControllers = [...settings.revokedControllers, deviceId]; },
    deviceName: () => undefined,
    readDeviceDirectory: async () => null,
    canWrite: () => true,
  };
}

async function desktopWithKeys(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ssh-handover-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const paths = linuxCutoverPaths(root, resolveHostRegion());
  const registry = join(paths.source, '.dev-instances');
  const home = join(root, 'home');
  const file = join(home, '.ssh', 'authorized_keys');
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    chmodSync(registry, 0o700);
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, BEFORE + AFTER, { mode: 0o600 });
  const { machine: { connectTunnel: _connectTunnel, ...machine }, ...shared } = ports(home, []);
  const desktop = createSshAccessTarget({
    ...machine, ...shared,
    profileKey: createHash('sha256').update(paths.source).digest('hex').slice(0, 12),
    ownerScope: () => 'desktop',
    recordPath: () => ownerScopedPath(paths.source, OWNER, 'ssh-access.json'),
    managedCloudInstance: () => false,
    log: { info() {}, warn() {} },
  });
  await desktop.activate();
  await desktop.handleRemote('laptop', { action: 'enroll', requestId: 'enroll-0001', publicKey: LAPTOP });
  await desktop.addManualKey(MANUAL, 'work');
  desktop.deactivate();
  const written = readFileSync(file, 'utf8');
  assert.ok(written.includes(blockOf(paths.source)));
  writeFileSync(file, BEFORE + written.slice(0, written.indexOf(BEFORE)) + AFTER);
  return { root, paths, registry, home, file };
}

async function handOver(t: TestContext, seal: boolean) {
  const desktop = await desktopWithKeys(t);
  const { paths, registry } = desktop;
  publishLinuxRetirement(paths, paths.source, 'linux:01234567-89ab-4cde-8123-0123456789ab', OWNER, 1);
  if (seal) {
    const startNs = lstatSync(registry, { bigint: true }).mtimeNs + 1n;
    const { cutover, release } = await openLinuxCutover(paths, async () => ({ boot: 'linux:next', startNs }));
    try { cutover.sealRetirement?.(); } finally { release(); }
    cpSync(join(paths.source, 'owners'), join(paths.target, 'owners'), { recursive: true });
  }
  return desktop;
}

function hostTarget(t: TestContext, profileDir: string, home: string) {
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  const terminated: string[] = [];
  const target = createHostSshAccessTarget({ profileDir, ...ports(home, terminated) });
  t.after(() => target.deactivate());
  return { target, terminated };
}

test('after the Linux handover the Host replaces the desktop block, so a revoked key stops working', linuxProfiles, async t => {
  const { paths, home, file } = await handOver(t, true);
  const { target, terminated } = hostTarget(t, paths.target, home);
  await target.activate();
  const carried = readFileSync(file, 'utf8');
  assert.ok(carried.startsWith(BEFORE) && carried.endsWith(AFTER));
  assert.equal(carried.includes(blockOf(paths.source)), false);
  assert.equal(carried.split(LAPTOP).length, 2);
  assert.equal(carried.split(MANUAL).length, 2);
  assert.deepEqual(terminated, []);

  await target.removeDevice('laptop');
  assert.equal(readFileSync(file, 'utf8').includes(LAPTOP), false);
  assert.deepEqual(terminated, [sshKeyFingerprint(LAPTOP)]);
  await target.setEnabled(false);
  assert.equal(readFileSync(file, 'utf8'), BEFORE + AFTER);
  assert.deepEqual(terminated, [LAPTOP, MANUAL].map(sshKeyFingerprint));
});

test('signing out of the Host after the Linux handover also ends access through the desktop block', linuxProfiles, async t => {
  const { paths, home, file } = await handOver(t, true);
  const { target, terminated } = hostTarget(t, paths.target, home);
  await target.activate();
  const restored = readFileSync(file, 'utf8').replaceAll(blockOf(paths.target), blockOf(paths.source));
  writeFileSync(file, restored);
  await target.signedOut();
  assert.equal(readFileSync(file, 'utf8'), BEFORE + AFTER);
  assert.deepEqual(terminated.sort(), [LAPTOP, MANUAL].map(sshKeyFingerprint).sort());
});

for (const state of ['never handed over', 'handover not finished', 'another profile'] as const) {
  test(`the Host leaves the desktop block alone: ${state}`, linuxProfiles, async t => {
    const { paths, home, file, root } = state === 'never handed over' ? await desktopWithKeys(t) : await handOver(t, state === 'another profile');
    const profileDir = state === 'another profile' ? join(root, 'separate') : paths.target;
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const before = readFileSync(file, 'utf8');
    const { target, terminated } = hostTarget(t, profileDir, home);
    await target.activate();
    await target.addManualKey(PERSONAL, 'host');
    await target.setEnabled(false);
    await target.signedOut();
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(terminated.includes(sshKeyFingerprint(LAPTOP)), false);
  });
}
