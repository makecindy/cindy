import assert from 'node:assert/strict';
import fsSync, { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { MANAGED_CONFIG_MARKER, hostKeyId, readSshConfigDetailed, type HostConfig } from '@cindy/maker-remote-ssh';
import type { SetupSnapshotSshHost } from '@cindy/device-link';
import { createProfileHostKeyStore } from '../../../../desktop/src/main/remote-ssh/profileHostKeyStore.js';
import { createSshKeyOperations } from '../../../../desktop/src/main/remote-ssh/sshKeyOperationsCore.js';
import { assembleSshDirectoryOperations } from '../../assembly/ssh-directory-operations-stage5.js';
import { createSetupSshHostWriter, setupSshKeyGenerator } from './setupSshHostsCore.js';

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
    removeError: null as Error | null, refreshError: false, retireOnConnect: false, lease: true, keys: 0,
    checks: [] as { published: boolean; mutating: boolean }[], retireAt: 0, mutating: false,
    beforeMutate: null as null | ((change: string) => Promise<void>), onConnect: null as null | (() => Promise<void>), retireInGenerate: false, loads: 0 };
  const check = () => {
    state.checks.push({ published: /^Host box$/m.test(readFileSync(managed, 'utf8')), mutating: state.mutating });
    if (state.checks.length === state.retireAt) state.current = false;
    assert.ok(state.current, 'retired');
  };
  const lease = () => assert.ok(state.lease, 'lease revoked');
  const hosts = new Map<string, { id: string; config: HostConfig; getStatus(): string }>();
  const pool = { get: (id: string) => hosts.get(id), captureActionTarget: async () => lease };
  const directory = { homeDir, profileDir, accountInfo: () => ({ homedir: homeDir }), captureWriteAdmission: () => lease,
    captureLaunchFence: () => ({ profileDirs: [profileDir], assertCurrent: lease }) };
  const ports = {
    directory, pool, noSessionReferences() {},
    async refreshAfterEdit(id: string, change: string) {
      if (change !== 'remove' && state.refreshError) throw new Error('pool reload failed');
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
    localKeys: createSshKeyOperations({
      directory: ssh, captureAgent: () => () => {}, list: async () => [],
      async generate(_input, admit) {
        if (state.retireInGenerate) state.current = false;
        admit?.();
        state.keys++;
        const privateKeyPath = path.join(ssh, 'cindy');
        await fs.writeFile(privateKeyPath, 'inert fixture', { mode: 0o600 });
        await fs.writeFile(privateKeyPath + '.pub', 'ssh-ed25519 AAAA setup');
        return { privateKeyPath, pubkeyPath: privateKeyPath + '.pub', pubkeyContent: 'ssh-ed25519 AAAA setup', fingerprintSha256: null };
      },
      async load(_input, admit) {
        admit?.();
        state.loads++;
        return { success: true, failureReason: null, errorHint: null, stderr: '' };
      },
    }),
  };
  const capture = assembleSshDirectoryOperations(ports as never, { profile: profileDir, assertCurrent: lease });
  const operations = (peer?: () => void) =>
    capture({ source: 'local', current: () => state.lease } as never, new AbortController().signal, peer);
  const trust = createProfileHostKeyStore(profileDir, () => lease);
  const writer = createSetupSshHostWriter({
    async hydrate() {
      for (const config of (await readSshConfigDetailed(path.join(ssh, 'config'), { managedConfigPath: managed })).hosts)
        if (!hosts.has(config.id)) hosts.set(config.id, { id: config.id, config, getStatus: () => 'idle' });
    },
    hosts: () => [...hosts.values()],
    trust,
    async mutate(change, raw, guard) {
      await state.beforeMutate?.(change);
      if (change === 'remove' && state.removeError) throw state.removeError;
      state.mutating = true;
      try {
        return await operations(guard)[change](raw);
      } finally {
        state.mutating = false;
      }
    },
    async connect(id) {
      state.connects.push(id);
      await state.onConnect?.();
      if (state.retireOnConnect) state.current = false;
      if (state.connectError) throw state.connectError;
    },
    async disconnect(id) {
      state.disconnects.push(id);
    },
    async generateKey(guard) {
      const { result } = await operations(guard).generateKey({ name: 'cindy' });
      return { privateKeyPath: result.privateKeyPath, publicKey: result.pubkeyContent };
    },
  }, check);
  const managedHosts = async () => (await readSshConfigDetailed(path.join(ssh, 'config'), { managedConfigPath: managed }))
    .hosts.map(host => [host.id, host.hostname, host.port, host.user, host.identityFile ?? null]);
  const trusted = async () => Object.fromEntries(await createProfileHostKeyStore(profileDir).readSnapshot());
  return { state, writer, hosts, trust, ssh, managedHosts, trusted, operations };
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

test('setup SSH on Host undoes a host that reached the config when the pool reload after the write fails', async t => {
  for (const rollback of ['removed', 'kept'] as const) {
    await t.test(rollback, async t => {
      const f = await fixture(t);
      f.state.refreshError = true;
      if (rollback === 'kept') f.state.removeError = new Error('directory busy');
      const answer = await f.writer.addSshHost(box, path.join(f.ssh, 'cindy'));
      assert.equal(answer.outcome, 'failed');
      assert.equal(answer.outcome === 'failed' && answer.code, 'SSH_CONFIG_RELOAD_REQUIRED');
      assert.equal(answer.outcome === 'failed' && answer.addedUnverified, rollback === 'kept' ? true : undefined);
      assert.deepEqual((await f.managedHosts()).map(host => host[0]), rollback === 'removed' ? ['kept'] : ['kept', 'box']);
      assert.deepEqual(f.state.connects, []);
    });
  }
});

test('setup SSH on Host leaves a failed host for the user instead of removing it after the execution retired', async t => {
  const f = await fixture(t);
  f.state.retireOnConnect = true;
  f.state.connectError = Object.assign(new Error('auth'), { code: 'SSH_AUTH_FAILED' });
  assert.deepEqual(await f.writer.addSshHost(box, path.join(f.ssh, 'cindy')),
    { outcome: 'failed', code: 'SSH_AUTH_FAILED', addedUnverified: true });
  assert.deepEqual((await f.managedHosts()).map(host => host[0]), ['kept', 'box']);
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

test('setup SSH on Host leaves a same-named host it did not write when another request adds it first', async t => {
  for (const failure of ['already exists', 'other error'] as const) {
    await t.test(failure, async t => {
      const f = await fixture(t);
      const mutations: string[] = [];
      f.state.beforeMutate = async change => {
        mutations.push(change);
        if (change !== 'add' || mutations.length > 1) return;
        await f.operations().add({ id: 'box', hostname: 'other.invalid', port: 22, user: 'them', authMethod: 'agent' });
        if (failure === 'other error') throw Object.assign(new Error('busy'), { code: 'SSH_CONFIG_CONCURRENT_MODIFICATION' });
      };
      assert.deepEqual(await f.writer.addSshHost(box, path.join(f.ssh, 'cindy')),
        failure === 'already exists' ? { outcome: 'failed', code: 'ALREADY_EXISTS' }
          : { outcome: 'failed', code: 'SSH_CONFIG_CONCURRENT_MODIFICATION', addedUnverified: true });
      assert.deepEqual(mutations, ['add']);
      assert.deepEqual((await f.managedHosts()).map(host => host.slice(0, 2)), [['kept', 'kept.invalid'], ['box', 'other.invalid']]);
      assert.deepEqual(f.state.connects, []);
    });
  }
});

test('setup SSH on Host publishes no host when the execution retires while the SSH write is pending', async t => {
  const counted = await fixture(t);
  assert.deepEqual(await counted.writer.addSshHost(box, path.join(counted.ssh, 'cindy')), { outcome: 'done' });
  const firstPublished = counted.state.checks.findIndex(item => item.published);
  assert.ok(firstPublished > 0 && counted.state.checks[firstPublished - 1].mutating);
  const f = await fixture(t);
  f.state.retireAt = firstPublished;
  const result = await f.writer.addSshHost(box, path.join(f.ssh, 'cindy'));
  assert.equal(result.outcome, 'failed');
  assert.deepEqual((await f.managedHosts()).map(host => host[0]), ['kept']);
  assert.deepEqual(f.state.connects, []);
});

test('setup SSH on Host does not remove a host another request changed before the connection check failed', async t => {
  const f = await fixture(t);
  f.state.connectError = Object.assign(new Error('auth'), { code: 'SSH_AUTH_FAILED' });
  const mutations: string[] = [];
  f.state.beforeMutate = async change => { mutations.push(change); };
  f.state.onConnect = async () => {
    await f.operations().update({ id: 'box', hostname: 'other.invalid', port: 22, user: 'them', authMethod: 'agent' });
  };
  assert.deepEqual(await f.writer.addSshHost(box, path.join(f.ssh, 'cindy')),
    { outcome: 'failed', code: 'SSH_AUTH_FAILED', addedUnverified: true });
  assert.deepEqual(mutations, ['add']);
  assert.deepEqual((await f.managedHosts()).map(host => host.slice(0, 2)), [['kept', 'kept.invalid'], ['box', 'other.invalid']]);
});

test('setup SSH on Host removes its own host when the identity path was written in normalized form', async t => {
  const f = await fixture(t);
  f.state.connectError = Object.assign(new Error('auth'), { code: 'SSH_AUTH_FAILED' });
  assert.deepEqual(await f.writer.addSshHost(box, '~/.ssh/cindy-migration'), { outcome: 'failed', code: 'SSH_AUTH_FAILED' });
  assert.deepEqual((await f.managedHosts()).map(host => host[0]), ['kept']);
});

test('setup SSH on Host does not remove a host another request edits while the removal waits', async t => {
  const f = await fixture(t);
  f.state.connectError = Object.assign(new Error('auth'), { code: 'SSH_AUTH_FAILED' });
  f.state.beforeMutate = async change => {
    if (change === 'remove') await f.operations().update({ id: 'box', hostname: 'other.invalid', port: 22, user: 'them', authMethod: 'agent' });
  };
  assert.deepEqual(await f.writer.addSshHost(box, path.join(f.ssh, 'cindy')),
    { outcome: 'failed', code: 'SSH_AUTH_FAILED', addedUnverified: true });
  assert.deepEqual((await f.managedHosts()).map(host => host.slice(0, 2)), [['kept', 'kept.invalid'], ['box', 'other.invalid']]);
});

test('setup SSH on Host generates the key through the Host key boundary and writes none once the execution retires', async t => {
  const f = await fixture(t);
  const key = await f.writer.generateSshKey();
  assert.deepEqual([key.publicKey, f.state.keys, f.state.loads], ['ssh-ed25519 AAAA setup', 1, 1]);
  const retired = await fixture(t);
  retired.state.retireInGenerate = true;
  await assert.rejects(retired.writer.generateSshKey(), /retired/);
  assert.deepEqual([retired.state.keys, retired.state.loads], [0, 0]);
  await assert.rejects(fs.access(path.join(retired.ssh, 'cindy')));
});

async function keyHome(t: TestContext) {
  const homeDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'setup-ssh-key-')));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  return homeDir;
}

test('setup SSH key generation on Host writes the same ed25519 key Desktop writes and returns only its public half', { timeout: 20_000 }, async t => {
  const homeDir = await keyHome(t);
  const key = await setupSshKeyGenerator(homeDir)(() => {});
  const ssh = path.join(homeDir, '.ssh');
  assert.equal(key.privateKeyPath, path.join(ssh, 'cindy'));
  assert.match(key.publicKey, /^ssh-ed25519 \S+ cindy-setup@\S+$/);
  assert.deepEqual(Object.keys(key).sort(), ['privateKeyPath', 'publicKey']);
  const secret = await fs.readFile(key.privateKeyPath, 'utf8');
  assert.ok(!JSON.stringify(key).includes(secret.split('\n')[1]!));
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(key.privateKeyPath)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(ssh)).mode & 0o777, 0o700);
  }
});

test('setup SSH key generation on Host never overwrites an existing key and refuses when the name is taken', { timeout: 20_000 }, async t => {
  const homeDir = await keyHome(t);
  const ssh = path.join(homeDir, '.ssh');
  await fs.mkdir(ssh, { mode: 0o700 });
  await fs.writeFile(path.join(ssh, 'cindy'), 'existing private', { mode: 0o600 });
  await fs.writeFile(path.join(ssh, 'cindy.pub'), 'existing public');
  const key = await setupSshKeyGenerator(homeDir)(() => {});
  assert.equal(key.privateKeyPath, path.join(ssh, 'cindy-1'));
  assert.deepEqual([await fs.readFile(path.join(ssh, 'cindy'), 'utf8'), await fs.readFile(path.join(ssh, 'cindy.pub'), 'utf8')],
    ['existing private', 'existing public']);
  let checks = 0;
  await assert.rejects(setupSshKeyGenerator(homeDir)(() => {
    if (++checks === 3) return void fsSync.writeFileSync(path.join(ssh, 'cindy-2'), 'raced');
  }), /SSH key name was taken/);
  assert.equal(await fs.readFile(path.join(ssh, 'cindy-2'), 'utf8'), 'raced');
});

test('setup SSH key generation on Host writes nothing once the writer lease is lost', { timeout: 20_000 }, async t => {
  const homeDir = await keyHome(t);
  await assert.rejects(setupSshKeyGenerator(homeDir)(() => { throw new Error('lease lost'); }), /lease lost/);
  assert.equal(fsSync.existsSync(path.join(homeDir, '.ssh')), false);
  let checks = 0;
  await assert.rejects(setupSshKeyGenerator(homeDir)(() => { if (++checks === 3) throw new Error('lease lost'); }), /lease lost/);
  assert.deepEqual(await fs.readdir(path.join(homeDir, '.ssh')).catch(() => []), []);
});
