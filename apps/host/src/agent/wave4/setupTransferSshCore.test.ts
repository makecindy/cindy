import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { MANAGED_CONFIG_MARKER, hostKeyId, readSshConfigDetailed } from '@cindy/maker-remote-ssh';
import type { SetupSnapshotSshHost } from '@cindy/device-link';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { assembleSshDirectoryOperations } from '../../assembly/ssh-directory-operations-stage5.js';
import { hostSetupTransferSsh } from '../../assembly/setup-transfer-ssh.js';
import { createHostSshPool } from '../../ssh/pool.js';
import { createSetupSshHostWriter } from './setupSshHostsCore.js';
import { hostSetupSshPorts } from './setupTransferSshCore.js';

const SOURCE_KEY = 'SHA256:' + 'A'.repeat(43);
const TARGET_KEY = 'SHA256:' + 'B'.repeat(43);
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const host = (id: string, hostname: string): SetupSnapshotSshHost =>
  ({ id, displayName: id, hostname, port: 2222, user: 'me', hostKey: SOURCE_KEY });

async function fixture(t: TestContext) {
  const homeDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'setup-transfer-ssh-')));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  const profileDir = path.join(homeDir, 'profile');
  const ssh = path.join(homeDir, '.ssh');
  await Promise.all([profileDir, ssh, path.join(homeDir, '.cindy', '.locks')].map(dir => fs.mkdir(dir, { recursive: true })));
  const managed = path.join(ssh, 'cindy.conf');
  const userConfig = path.join(ssh, 'config');
  await fs.writeFile(managed, MANAGED_CONFIG_MARKER + '\nHost kept\n    HostName kept.invalid\n    User someuser\n');
  await fs.writeFile(userConfig, 'Include cindy.conf\n');
  const identity = path.join(ssh, 'cindy');
  await fs.writeFile(identity, 'inert fixture', { mode: 0o600 });
  const owner = { dataOwnerId: 'u1', ownerGeneration: 1 };
  const db = { userId: 'u1' };
  const real = createHostSshPool({
    profileDir, owner: () => owner, db: () => db, isOwnerBoundaryPending: () => false,
    profileHold: () => null, holdGeneration: () => 0, logger: quiet, configFiles: { user: userConfig, managed },
    async requestWindow() { throw new Error('setup must not prompt'); },
  });
  t.after(() => real.close());
  const state = { connects: [] as string[], lease: true };
  const lease = () => assert.ok(state.lease, 'host lease lost');
  const pool = { ...real, async connectForCatalog(id: string) { state.connects.push(id); }, async disconnect() { return null; } };
  const sync = async () => {
    const view = await readSshConfigDetailed(userConfig, { managedConfigPath: managed });
    await real.directory.hydrate(view.hosts, () => {});
    return { hosts: real.directory.list(), diagnostic: null };
  };
  const ports = hostSetupSshPorts({
    pool: pool as never,
    management: { assertCurrent: lease, withCaller: (_check: unknown, work: () => unknown) => work(), list: sync, reload: sync } as never,
    directory: { profileDir, homeDir, captureWriteAdmission: () => lease,
      captureLaunchFence: () => ({ profileDirs: [profileDir], assertCurrent: lease }) },
    lease: { profile: profileDir, assertCurrent: lease },
    noSessionReferences() {},
    operations: assembleSshDirectoryOperations,
  }, lease);
  const managedText = () => readFileSync(managed, 'utf8');
  return { state, ports, real, identity, managedText };
}

test('setup pins only an untrusted host key and never replaces one the Host already trusts', async t => {
  const f = await fixture(t);
  const trusted = hostKeyId('trusted.invalid', 2222);
  const fresh = hostKeyId('fresh.invalid', 2222);
  assert.equal(await f.real.directory.pinFirst(trusted, TARGET_KEY, () => {}), true);
  await assert.rejects(f.real.directory.pinFirst(trusted, SOURCE_KEY, () => {}));
  await assert.rejects(f.ports.trust.pin(trusted, SOURCE_KEY, TARGET_KEY), /PRECONDITION_FAILED/);
  await assert.rejects(f.ports.trust.pin(fresh, SOURCE_KEY, TARGET_KEY), /PRECONDITION_FAILED/);
  assert.equal(await f.ports.trust.get(fresh), null);
  const writer = createSetupSshHostWriter(f.ports, () => {});
  assert.deepEqual(await writer.addSshHost(host('trusted', 'trusted.invalid'), f.identity), { outcome: 'done' });
  assert.deepEqual(await writer.addSshHost(host('fresh', 'fresh.invalid'), f.identity), { outcome: 'done' });
  assert.equal(await f.real.directory.trusted(trusted), TARGET_KEY);
  assert.equal(await f.real.directory.trusted(fresh), SOURCE_KEY);
  assert.deepEqual(f.state.connects, ['trusted', 'fresh']);
  assert.deepEqual([...await writer.sshHostIds()].sort(), ['fresh', 'kept', 'trusted']);
});

test('setup SSH mutation runs the setup check on every guard and writes nothing once that check fails', async t => {
  const f = await fixture(t);
  const raw = { id: 'box', displayName: 'Box', hostname: 'box.invalid', port: 2222, user: 'me', authMethod: 'key', identityFile: f.identity };
  await assert.rejects(f.ports.mutate('add', raw, () => { throw new Error('setup lease lost'); }), /setup lease lost/);
  let calls = 0;
  await assert.rejects(f.ports.mutate('add', raw, () => { if (++calls > 1) throw new Error('setup lease lost'); }), /setup lease lost/);
  assert.doesNotMatch(f.managedText(), /^Host box$/m);
  calls = 0;
  await f.ports.mutate('add', raw, () => { calls++; });
  assert.ok(calls > 1);
  assert.match(f.managedText(), /^Host box$/m);
  f.state.lease = false;
  await assert.rejects(f.ports.mutate('remove', { id: 'box' }, () => {}), /host lease lost/);
  f.state.lease = true;
  assert.match(f.managedText(), /^Host box$/m);
  await f.ports.mutate('remove', { id: 'box' }, () => {});
  assert.doesNotMatch(f.managedText(), /^Host box$/m);
  assert.equal(f.real.get('box'), undefined);
});

test('setup SSH assembly yields no Host port until the Host owns SSH management, so setup stays on Desktop', t => {
  setCurrentDbClient({ withMemberDatabase: () => undefined } as never, 'u1');
  t.after(() => clearCurrentDbClient());
  const base = { profileDir: '/p', admission: {} as never, taskWriteAdmission: {} as never };
  assert.equal(hostSetupTransferSsh({ ...base, hostSsh: null }, () => {}), null);
  assert.equal(hostSetupTransferSsh({ ...base, hostSsh: { pool: {}, management: undefined } as never }, () => {}), null);
  const owned = hostSetupTransferSsh({ ...base, hostSsh: { pool: {}, management: {} } as never }, () => {}, '/home');
  assert.ok(owned && typeof owned.mutate === 'function');
});
