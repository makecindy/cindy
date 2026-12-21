import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { MANAGED_CONFIG_MARKER, hostKeyId, readSshConfigDetailed, type HostConfig } from '@cindy/maker-remote-ssh';
import type { SetupSnapshotSshHost } from '@cindy/device-link';
import { createProfileHostKeyStore } from '../../../../desktop/src/main/remote-ssh/profileHostKeyStore.js';
import { assembleSshDirectoryOperations } from '../../assembly/ssh-directory-operations-stage5.js';
import { createSetupSshHostWriter } from './setupSshHostsCore.js';

const SOURCE_KEY = 'SHA256:' + 'A'.repeat(43);
const TARGET_KEY = 'SHA256:' + 'B'.repeat(43);
const box: SetupSnapshotSshHost = { id: 'box', displayName: 'Build box', hostname: 'box.invalid', port: 2222, user: 'me', hostKey: SOURCE_KEY };

async function fixture(t: TestContext) {
  const homeDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'setup-ssh-hosts-')));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  const profileDir = path.join(homeDir, 'profile');
  const ssh = path.join(homeDir, '.ssh');
  await Promise.all([profileDir, ssh, path.join(homeDir, '.cindy', '.locks')].map(dir => fs.mkdir(dir, { recursive: true })));
  const managed = path.join(ssh, 'cindy.conf');
  await fs.writeFile(managed, MANAGED_CONFIG_MARKER + '\nHost kept\n    HostName kept.invalid\n    User someuser\n');
  await fs.writeFile(path.join(ssh, 'config'), 'Include cindy.conf\n');
  const state = { current: true, connects: [] as string[], disconnects: [] as string[], connectError: null as Error | null,
    removeError: null as Error | null, keys: 0 };
  const check = () => assert.ok(state.current, 'retired');
  const hosts = new Map<string, { id: string; config: HostConfig; getStatus(): string }>();
  const pool = { get: (id: string) => hosts.get(id), captureActionTarget: async () => check };
  const directory = { homeDir, profileDir, accountInfo: () => ({ homedir: homeDir }), captureWriteAdmission: () => check,
    captureLaunchFence: () => ({ profileDirs: [profileDir], assertCurrent: check }) };
  const ports = {
    directory, pool, noSessionReferences() {},
    async refreshAfterEdit(id: string, change: string) {
      const view = await readSshConfigDetailed(path.join(ssh, 'config'), { managedConfigPath: managed });
      const config = view.hosts.find(host => host.id === id);
      if (change === 'remove' || !config) {
        hosts.delete(id);
        return null;
      }
      hosts.set(id, { id, config, getStatus: () => 'idle' });
      return { config };
    },
    authorizedDirectory: () => false, selectedRoot: () => null,
    git: { findProjects: async () => [], isCurrentOwner: () => true },
    accessController: () => null, accessTarget: () => null, loadModel: async () => async () => ({ ok: true, text: '' }),
  };
  const operations = assembleSshDirectoryOperations(ports as never, { profile: profileDir, assertCurrent: check })(
    { source: 'local', current: () => state.current } as never, new AbortController().signal);
  const trust = createProfileHostKeyStore(profileDir, () => check);
  const writer = createSetupSshHostWriter({
    async hydrate() {
      for (const config of (await readSshConfigDetailed(path.join(ssh, 'config'), { managedConfigPath: managed })).hosts)
        if (!hosts.has(config.id)) hosts.set(config.id, { id: config.id, config, getStatus: () => 'idle' });
    },
    hosts: () => [...hosts.values()],
    trust,
    async mutate(change, raw) {
      if (change === 'remove' && state.removeError) throw state.removeError;
      return operations[change](raw);
    },
    async connect(id) {
      state.connects.push(id);
      if (state.connectError) throw state.connectError;
    },
    async disconnect(id) {
      state.disconnects.push(id);
    },
    async generateKey() {
      state.keys++;
      return { privateKeyPath: path.join(ssh, 'cindy'), publicKey: 'ssh-ed25519 AAAA setup' };
    },
  }, check);
  const managedHosts = async () => (await readSshConfigDetailed(path.join(ssh, 'config'), { managedConfigPath: managed }))
    .hosts.map(host => [host.id, host.hostname, host.port, host.user, host.identityFile ?? null]);
  const trusted = async () => Object.fromEntries(await createProfileHostKeyStore(profileDir).readSnapshot());
  return { state, writer, hosts, trust, ssh, managedHosts, trusted };
}

test('setup SSH on Host writes the host through the Host SSH directory and trusts the source host key in the Host profile', async t => {
  const f = await fixture(t);
  const identity = path.join(f.ssh, 'cindy');
  assert.deepEqual(await f.writer.addSshHost(box, identity), { outcome: 'done' });
  assert.deepEqual(await f.managedHosts(), [['kept', 'kept.invalid', 22, 'someuser', null], ['box', 'box.invalid', 2222, 'me', identity]]);
  assert.deepEqual(await f.trusted(), { [hostKeyId('box.invalid', 2222)]: SOURCE_KEY });
  assert.deepEqual([f.state.connects, f.state.disconnects], [['box'], ['box']]);
  assert.deepEqual([...await f.writer.sshHostIds()].sort(), ['box', 'kept']);
});

test('setup SSH on Host keeps a host key the target already trusts', async t => {
  const f = await fixture(t);
  await f.trust.set(hostKeyId('box.invalid', 2222), TARGET_KEY);
  assert.deepEqual(await f.writer.addSshHost(box, path.join(f.ssh, 'cindy')), { outcome: 'done' });
  assert.deepEqual(await f.trusted(), { [hostKeyId('box.invalid', 2222)]: TARGET_KEY });
});

test('setup SSH on Host removes the new host again when the connection check fails', async t => {
  for (const rollback of ['removed', 'kept'] as const) {
    await t.test(rollback, async t => {
      const f = await fixture(t);
      f.state.connectError = Object.assign(new Error('auth'), { code: 'SSH_AUTH_FAILED' });
      if (rollback === 'kept') f.state.removeError = new Error('directory busy');
      assert.deepEqual(await f.writer.addSshHost(box, path.join(f.ssh, 'cindy')), rollback === 'removed'
        ? { outcome: 'failed', code: 'SSH_AUTH_FAILED' }
        : { outcome: 'failed', code: 'SSH_AUTH_FAILED', addedUnverified: true });
      assert.deepEqual((await f.managedHosts()).map(host => host[0]), rollback === 'removed' ? ['kept'] : ['kept', 'box']);
      assert.ok(f.state.disconnects.length >= 1);
    });
  }
});

test('setup SSH on Host reports an existing alias without touching it or dialing', async t => {
  const f = await fixture(t);
  const answer = await f.writer.addSshHost({ ...box, id: 'kept', hostKey: null }, path.join(f.ssh, 'cindy'));
  assert.deepEqual(answer, { outcome: 'failed', code: 'ALREADY_EXISTS' });
  assert.deepEqual(await f.managedHosts(), [['kept', 'kept.invalid', 22, 'someuser', null]]);
  assert.deepEqual(f.state.connects, []);
});

test('setup SSH on Host writes nothing once the execution is no longer current', async t => {
  const f = await fixture(t);
  f.state.current = false;
  const answer = await f.writer.addSshHost(box, path.join(f.ssh, 'cindy'));
  assert.equal(answer.outcome, 'failed');
  assert.deepEqual(await f.managedHosts(), [['kept', 'kept.invalid', 22, 'someuser', null]]);
  assert.deepEqual(await f.trusted(), {});
  await assert.rejects(f.writer.generateSshKey(), /retired/);
  assert.equal(f.state.keys, 0);
});

test('setup SSH on Host stops before trusting or writing when a hold lands after the trust lookup', async t => {
  const f = await fixture(t);
  const get = f.trust.get.bind(f.trust);
  f.trust.get = async id => {
    const value = await get(id);
    f.state.current = false;
    return value;
  };
  const answer = await f.writer.addSshHost(box, path.join(f.ssh, 'cindy'));
  assert.equal(answer.outcome, 'failed');
  assert.deepEqual(await f.trusted(), {});
  assert.deepEqual(await f.managedHosts(), [['kept', 'kept.invalid', 22, 'someuser', null]]);
  assert.deepEqual(f.state.connects, []);
});

test('setup SSH on Host lists the aliases already configured on the target before any write', async t => {
  const f = await fixture(t);
  assert.deepEqual([...await f.writer.sshHostIds()], ['kept']);
});

test('setup SSH on Host keeps a host without a known key unverified instead of dialing it with first-use trust', async t => {
  const f = await fixture(t);
  const answer = await f.writer.addSshHost({ ...box, hostKey: null }, path.join(f.ssh, 'cindy'));
  assert.deepEqual(answer, { outcome: 'failed', code: 'SSH_HOST_KEY_UNVERIFIED', addedUnverified: true });
  assert.deepEqual((await f.managedHosts()).map(host => host[0]), ['kept', 'box']);
  assert.deepEqual(await f.trusted(), {});
  assert.deepEqual(f.state.connects, []);
});
