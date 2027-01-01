import { ConnectionPool } from '@cindy/maker-remote-ssh';
import assert from 'node:assert/strict';
import { realpathSync, statSync, statfsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStage5RemoteSsh } from './remote-ssh-stage5.ts';

async function fixture(t) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'ssh-stage5-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const profileDir = path.join(homeDir, 'profile');
  await Promise.all([profileDir, path.join(homeDir, '.ssh'), path.join(homeDir, '.cindy', '.locks')]
    .map(dir => mkdir(dir, { recursive: true })));
  await writeFile(path.join(homeDir, '.ssh', 'config'), 'Host fixture\n  HostName fixture.invalid\n');
  let current = true;
  const trace = [];
  const check = () => { if (!current) throw new Error('retired'); };
  const lease = { profile: realpathSync.native(profileDir), assertCurrent: check };
  const directory = {
    homeDir, profileDir, accountInfo: () => ({ homedir: homeDir }), captureWriteAdmission: () => check,
    captureLaunchFence: () => ({ profileDirs: [profileDir], assertCurrent: check }),
  };
  const target = {
    closeSessions: async () => { trace.push('closed'); },
    upgrade: async () => { trace.push('upgraded'); },
    ensureDaemon: async () => { throw new Error('offline'); },
    reportDaemonFailure: () => trace.push('offline'),
  };
  const host = {
    id: 'fixture', config: { id: 'fixture', hostname: 'fixture.invalid' }, getStatus: () => 'ready',
    exec: async () => ({ stdout: 'INSTALL_DIR /fixture\nREADY 1\n', stderr: '', exitCode: 0, signal: null }),
    captureReadyHostKey: async () => ({ fingerprint: 'fixture', assertCurrent: check }),
  };
  const pool = new ConnectionPool({ logger: { debug() {}, info() {}, warn() {}, error() {} } });
  t.after(() => pool.dispose());
  const ports = {
    directoryRuntime: { invalidate: async () => {}, device: () => null, tunnel: () => null, warn() {} },
    pool: {
      get: () => host, captureActionTarget: async () => check,
      directory: {
        list: () => pool.list(),
        hydrate: async (configs, check) => { await pool.hydrate(configs, check); trace.push('reload'); },
      },
    },
    managerActions: () => target,
    platform: { forgetInstalled() {}, reconcileCodexProxy: async () => ({ markerChanged: false, daemonRestarted: false }) },
  };
  const make = admission => createStage5RemoteSsh(directory, ports, () => trace.push('event'), admission);
  return { api: make(lease), make, lease, ports, target, host, trace, directory, retire: () => { current = false; } };
}

function diagnoseSshFixtureLocation(t, { homeDir, profileDir }) {
  for (const [label, fixturePath] of [
    ['ssh', path.join(homeDir, '.ssh')],
    ['profile', profileDir],
    ['lock', path.join(homeDir, '.cindy', '.locks')],
  ]) {
    const chain = [];
    try {
      for (let dir = realpathSync(fixturePath);;) {
        const stat = statSync(dir, { bigint: true });
        chain.push({ type: statfsSync(dir, { bigint: true }).type.toString(), directory: stat.isDirectory(), inodePresent: stat.ino !== 0n });
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch (error) {
      chain.push({ error: typeof error?.code === 'string' && /^E[A-Z0-9]+$/.test(error.code) ? error.code : 'unknown' });
    }
    t.diagnostic(`SSH fixture ${label}, leaf to root: ${JSON.stringify(chain)}`);
  }
}

test('eight staged SSH operations reject absent admission before opening a connection or directory', async t => {
  const { make, trace, ports, lease } = await fixture(t);
  ports.pool.get = () => assert.fail('target opened');
  for (const admission of [null, { ...lease, profile: lease.profile + '-other' }]) {
    const api = make(admission);
    for (const run of [api.list, api.reload, api.listPending, () => api.dismissPending('fixture', 'pi'),
      () => api.probe('fixture', 'pi'), () => api.oneShot('fixture', 'pi', 'version'),
      () => api.uninstall('fixture', 'pi'), () => api.forceUpgrade('fixture', 'pi')]) {
      await assert.rejects(async () => run(), /ADMISSION/);
    }
  }
  assert.deepEqual(trace, []);
});

test('SSH settings and CC/Pi producers observe one snapshot and upgrade settlement', async t => {
  const { api, trace, directory } = await fixture(t);
  const reloaded = await api.reload().catch(error => {
    if (process.platform === 'darwin' && error?.reason === 'unavailable') diagnoseSshFixtureLocation(t, directory);
    throw error;
  });
  assert.equal(reloaded.hosts[0].config.hostname, 'fixture.invalid');
  assert.equal(reloaded.hosts[0].status, 'disconnected');
  assert.deepEqual(reloaded, await api.list());
  assert.equal((await api.probe('fixture', 'codex')).probe.installed, true);
  assert.deepEqual(await api.uninstall('fixture', 'codex'), { ok: true });
  const entry = { hostId: 'fixture', agent: 'pi', currentVersion: '1', availableVersion: '2' };
  api.registerPending(entry);
  api.registerPending({ ...entry });
  assert.deepEqual(api.listPending(), { pending: [entry] });
  assert.deepEqual(api.dismissPending('fixture', 'pi'), { ok: true });
  assert.deepEqual(api.listPending(), { pending: [] });
  assert.deepEqual(await api.forceUpgrade('fixture', 'pi', 'task'), { ok: true, daemonReady: false });
  assert.deepEqual(trace, ['reload', 'event', 'event', 'closed', 'upgraded', 'offline']);
});

test('revocation after probe and session drain prevents later SSH execution and upgrade', async t => {
  for (const method of ['oneShot', 'forceUpgrade']) {
    const { api, target, host, retire, trace } = await fixture(t);
    host.exec = async () => { retire(); return { stdout: 'INSTALL_DIR /fixture\nREADY 1\n', exitCode: 0 }; };
    target.closeSessions = async () => { retire(); };
    await assert.rejects(api[method]('fixture', 'pi', 'fixture'), /retired/);
    assert.deepEqual(trace, []);
    assert.equal(api.isUpgradeInFlight('fixture'), false);
  }
});

test('cancelled SSH one-shot drops late stdout from the original connection', async t => {
  const { api, host } = await fixture(t);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const controller = new AbortController();
  const probe = host.exec;
  host.exec = async (command, options) => {
    if (options.label !== 'codex one-shot') return probe();
    entered.resolve();
    return finish.promise;
  };
  const output = api.oneShot('fixture', 'codex', 'fixture', controller.signal);
  await entered.promise;
  controller.abort();
  finish.resolve({ stdout: 'old owner', stderr: '', exitCode: 0, signal: null });
  await assert.rejects(output, { name: 'AbortError' });
});

test('the session stays registered until both overlapping manager upgrades settle', async t => {
  const { api, target } = await fixture(t);
  const requests = [Promise.withResolvers(), Promise.withResolvers()];
  const bothStarted = Promise.withResolvers();
  let calls = 0;
  target.upgrade = async () => {
    const current = requests[calls++];
    if (calls === 2) bothStarted.resolve();
    await current.promise;
  };
  const first = api.forceUpgrade('fixture', 'cc', 'same-session');
  const second = api.forceUpgrade('fixture', 'pi', 'same-session');
  await bothStarted.promise;
  assert.equal(api.isUpgradeInFlight('same-session'), true);
  requests[0].resolve();
  await Promise.race([first, second]);
  assert.equal(api.isUpgradeInFlight('same-session'), true);
  requests[1].resolve();
  await Promise.all([first, second]);
  assert.equal(api.isUpgradeInFlight('same-session'), false);
});
