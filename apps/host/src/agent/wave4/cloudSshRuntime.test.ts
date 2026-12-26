import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readSshConfigDetailed } from '@cindy/maker-remote-ssh';
import { readSshHostPrefsSnapshot } from '../../../../desktop/src/main/remote-ssh/sshHostPrefsCore.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { CLOUD_CLIENT_CHANNELS as c } from '../../../../desktop/src/shared/cloudSettingsChannels.js';
import { cloudClientOpenSchema } from '../../../../desktop/src/shared/cloudSettingsClient.js';
import { assembleSshDirectoryOperations } from '../../assembly/ssh-directory-operations-stage5.js';
import { createOwnedSshRuntime } from '../../ssh/owned-runtime.js';
import { createHostSshPool } from '../../ssh/pool.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createCloudSettingsSessionOwner } from '../presweep/cloudSettingsSessionOwner.js';
import { createCloudSshRuntime } from './cloudSshRuntime.js';

async function fixture(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(join(os.tmpdir(), 'cloud-ssh-owner-')));
  const lifetime = new AbortController();
  const cleanup: Array<() => Promise<void> | void> = [];
  t.after(async () => {
    lifetime.abort();
    for (const close of cleanup.reverse()) await close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const profileDir = join(root, 'profile');
  await fs.mkdir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'A' });
  commitVolatileAppSession('cloud', 'A', true);
  const assertCurrent = () => lifetime.signal.throwIfAborted();
  const lease = { profile: profileDir, assertCurrent };
  const window = { profileDir, owner: getActiveDataOwnerPushStamp, profileHoldGeneration: () => 1,
    assertWritable: assertCurrent, admission: () => lease, localWindow: () => null };
  return { root, window, lifetime, lease, cleanup };
}

test('cloud sessions project committed realm and device, rotate access and retire on account change', async t => {
  const { root, window, lifetime, lease, cleanup } = await fixture(t);
  const config = join(root, 'endpoint.json');
  await fs.writeFile(config, JSON.stringify({ authApiBaseUrl: 'https://auth.invalid', cloudInstanceApiBaseUrl: 'https://cloud.invalid' }));
  const account = { userId: 'A', realm: 'cn' as const, deviceId: 'desktop', accessToken: randomUUID() };
  const calls: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    calls.push(req.method!);
    if (req.headers.authorization !== 'Bearer ' + account.accessToken) res.statusCode = 403;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/instance-login/api/manage/instances') {
      const deviceId = 'cloud-a', instanceId = 'instance-a';
      res.end(JSON.stringify({ instances: [{ deviceId, instanceId, customLabel: 'A', nameSequence: 1,
        status: { deviceId, instanceId, desiredState: 'stopped', runtimeState: 'stopped',
          image: 'registry.example.test/cloud:0.1.108@sha256:' + 'a'.repeat(64),
          readiness: { ready: false }, updateAvailable: false, latestReleaseTag: '0.1.108', upgrade: { state: 'idle' }, observedAtMs: 100 },
      }] }));
      return;
    }
    res.end(JSON.stringify(req.method === 'DELETE' ? {} :
      { instanceId: 'instance-a', deviceId: 'cloud-a', sessionId: randomUUID(), runtimeId: randomUUID(), domains: ['memory'], managementV1: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const settings = createCloudSshRuntime({ window, cloud: {
    lifetime: lifetime.signal, configDir: root, committed: () => account,
    async outboundFetch(input, init, check) {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://cloud.invalid');
      check!();
      return fetch('http://127.0.0.1:' + addr.port + url.pathname, init);
    },
  } }).cloudSettings!;
  const session = createCloudSettingsSessionOwner({ ...settings, profileDir: window.profileDir, lease });
  cleanup.push(session.dispose);
  const { key, generation } = settings.identity()!;
  const doc = { ownerKey: key, ownerGeneration: generation, signal: lifetime.signal, assertCurrent: lease.assertCurrent };
  const { handle } = cloudClientOpenSchema.parse(await session.invoke(doc, c.open, { deviceId: 'cloud-a' }));
  account.accessToken = randomUUID();
  await session.invoke(doc, c.close, { handle });
  assert.deepEqual(calls, ['GET', 'POST', 'DELETE']);
  account.deviceId = 'replaced';
  assert.notEqual(settings.identity()?.key, key);
  commitVolatileAppSession('cloud', 'B');
  assert.equal(settings.identity(), null);
  await assert.rejects(session.invoke(doc, c.open, { deviceId: 'cloud-a' }));
  assert.equal(calls.length, 3);
});

async function directoryFixture(t: TestContext) {
  const { root, window, lifetime, lease, cleanup } = await fixture(t);
  const homeDir = join(root, 'home');
  const sshDir = join(homeDir, '.ssh');
  await fs.mkdir(sshDir, { recursive: true });
  await fs.mkdir(join(homeDir, '.cindy', '.locks'), { recursive: true });
  const configFiles = { user: join(sshDir, 'config'), managed: join(sshDir, 'cindy.conf') };
  const db = { userId: 'A' };
  const logger = { info() {}, warn() {}, debug() {}, error() {} };
  const pool = createHostSshPool({
    profileDir: window.profileDir, owner: window.owner, db: () => db, isOwnerBoundaryPending: () => false,
    profileHold: () => null, holdGeneration: window.profileHoldGeneration, configFiles, logger,
    async requestWindow() { throw new Error('Unexpected connection'); },
  });
  cleanup.push(() => pool.close());
  const runtime = createOwnedSshRuntime(pool, {
    profileDir: window.profileDir, homeDir, deviceRecord: join(root, 'devices'), controlDisabled: () => false,
    gateway: () => null, maker: () => undefined, busy: () => false, publish() {}, bundle: { cc: '', pi: '' }, logger,
  }, lease, lifetime.signal);
  cleanup.push(() => runtime.close());
  let live = true;
  const ssh = createCloudSshRuntime({ window, ssh: {
    active: () => live ? { runtime, pool } : null,
    directory: { homeDir, profileDir: window.profileDir, accountInfo: () => ({ homedir: homeDir }) as never,
      captureWriteAdmission: () => lease.assertCurrent,
      captureLaunchFence: () => ({ profileDirs: [window.profileDir], assertCurrent: lease.assertCurrent }) },
    noSessionReferences() {},
    loadModel: async () => async () => ({ ok: true, text: 'update-handbook' }),
  } }).ssh!;
  const checks: Array<() => void> = [];
  const bind = assembleSshDirectoryOperations({ ...ssh, accessTarget: () => null, accessController: () => null,
    registerSettingsReply: check => checks.push(check) }, lease);
  const ops = bind({ source: 'local', current: () => true }, lifetime.signal);
  const host = { id: 'sample', hostname: 'one.invalid', user: 'fixture' };
  return { homeDir, profileDir: window.profileDir, configFiles, pool, ops, checks, host, cleanup, retire() { live = false; } };
}

test('one Host add keeps the configuration and preferences written by a Desktop process holding the lock for one second', async t => {
  const { homeDir, profileDir, configFiles, pool, ops, checks, host, cleanup } = await directoryFixture(t);
  const desktop = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { addManagedHostWithInclude } from '@cindy/maker-remote-ssh';
    import { sshDirectoryWriterLockPath, withSshDirectoryWriterLock } from '../desktop/src/main/remote-ssh/sshDirectoryWriterLockCore.ts';
    import { commitSshHostPrefs } from '../desktop/src/main/remote-ssh/sshHostPrefsCore.ts';
    const [, home, profile, user, managed] = process.argv;
    await withSshDirectoryWriterLock(async () => {
      process.send('locked');
      await new Promise(resolve => setTimeout(resolve, 1_000));
      await addManagedHostWithInclude({ id: 'desktop', hostname: 'desktop.invalid', user: 'fixture', port: 22,
        authMethod: 'agent', managedByCindy: true, source: 'ssh-config' }, user, managed);
      await commitSshHostPrefs(profile, { type: 'patch', hostId: 'desktop', patch: { displayName: 'Desktop' } },
        { warn() {} }, { assertWritable() {} });
    }, { lockPath: sshDirectoryWriterLockPath(home) });
  `, homeDir, profileDir, configFiles.user, configFiles.managed], {
    cwd: new URL('../../../', import.meta.url), stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(desktop, 'exit');
  cleanup.push(async () => {
    if (desktop.exitCode === null && desktop.signalCode === null) desktop.kill();
    await exited;
  });
  const [message] = await Promise.race([once(desktop, 'message'), exited]);
  assert.equal(message, 'locked');
  const added = await ops.add({ ...host, displayName: 'Host' });
  assert.equal(added.host?.config.id, host.id);
  assert.deepEqual(await exited, [0, null]);
  checks[0]!();
  const parsed = await readSshConfigDetailed(configFiles.user, { managedConfigPath: configFiles.managed });
  assert.equal(parsed.diagnostic, null);
  assert.deepEqual(parsed.hosts.map(row => row.id).sort(), ['desktop', host.id]);
  assert.equal(pool.get('desktop')?.config.hostname, 'desktop.invalid');
  assert.equal(pool.get(host.id)?.config.hostname, host.hostname);
  const { prefs } = readSshHostPrefsSnapshot(profileDir, { warn() {} }, true);
  assert.equal(prefs.desktop?.displayName, 'Desktop');
  assert.equal(prefs[host.id]?.displayName, 'Host');
});

test('directory edits reload the original SSH pool without connecting and reject a retired pool', async t => {
  const { ops, checks, pool, host, configFiles, retire } = await directoryFixture(t);
  const added = await ops.add({ ...host, displayName: 'First' });
  assert.ok(added.host);
  assert.equal(added.host.config.displayName, 'First');
  assert.equal(checks.length, 1);
  checks[0]!();
  assert.equal(pool.get(host.id)?.config.hostname, host.hostname);
  const updated = await ops.update({ ...host, hostname: 'two.invalid', displayName: 'Second' });
  assert.ok(updated.host);
  assert.equal(updated.host.config.displayName, 'Second');
  assert.throws(checks[0]!);
  checks[1]!();
  assert.equal(pool.get(host.id)?.config.hostname, 'two.invalid');
  const renamed = await ops.update({ ...host, hostname: 'two.invalid', displayName: 'Only prefs' });
  assert.equal(renamed.host?.config.displayName, 'Only prefs');
  assert.throws(checks[1]!);
  checks[2]!();
  assert.ok((await ops.generateName({ taskText: 'update handbook' })).name);
  await ops.remove({ id: host.id });
  assert.equal(pool.get(host.id), undefined);
  const before = await fs.readFile(configFiles.managed);
  assert.throws(checks[2]!);
  checks[3]!();
  retire();
  assert.throws(checks[3]!);
  await assert.rejects(ops.add(host));
  assert.deepEqual(await fs.readFile(configFiles.managed), before);
});
