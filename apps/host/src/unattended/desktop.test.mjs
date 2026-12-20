import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isHostProfileAdopted } from '@cindy/maker-core/handover-gate';

import { readOrCreateApiToken } from '../api-token.mjs';
import { publishHostEndpoint } from '../control.mjs';
import { acquireHostServiceLease } from '../runtime-lock.ts';
import { createDesktopScanner } from '../agent/profile-coexistence.ts';
import { startHostProfileCutover } from '../agent/production-cutover.ts';
import { assertUnattendedDesktopIdle } from './desktop.ts';
import {
  CLIENT_REGISTRY_DIRECTORY, authenticatedClientSingleton, authenticatedHostAttachment,
} from '../../../desktop/src/main/host-cutover-launch.ts';
import {
  applyAttachedClientElectronPaths, prepareAttachedClientDataDir, resetAttachedClientDataForTest, resolveBusinessUserDataDir,
} from '../../../desktop/src/main/attachedClientDataCore.ts';
import { recoveryFailure, recoveryStage } from '../../../desktop/src/main/handoverFailureCore.ts';
import { attachUnattendedDesktop, clearInheritedServiceAttachment } from '../../../desktop/src/main/unattendedDesktop.ts';
import {
  desktopProfileForService, serviceIdentity, prepareProfile,
} from '../../../desktop/src/main/unattendedHostCore.ts';

const release = { version: '1.2.3', commit: 'a'.repeat(40), region: 'global' };
const supported = { skip: process.platform === 'win32' };

function fixture(t, platform = 'linux') {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-service-client-')));
  t.after(() => {
    resetAttachedClientDataForTest();
    fs.rmSync(home, { force: true, recursive: true });
  });
  const id = serviceIdentity(platform, { uid: process.getuid() || 501, username: 'fixture', homedir: home }, 'global', '');
  id.uid = process.getuid();
  prepareProfile(id, true);
  fs.writeFileSync(path.join(id.profile, '.service-key-check'), randomUUID(), { mode: 0o600 });
  const token = readOrCreateApiToken(id.profile);
  const original = desktopProfileForService(id, home);
  fs.mkdirSync(original, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(original, 'history'), 'preserved');
  return { id, home, original, token };
}

async function serve(t, id, token) {
  const lease = acquireHostServiceLease(id.profile);
  assert.ok(lease.held);
  const occupancy = await startHostProfileCutover(id.profile, undefined, '', () => false, lease.release, lease);
  const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:35123', pid: process.pid, ...release };
  const close = await occupancy.listen(endpoint, token, () => assert.fail('unexpected listener loss'));
  const remove = publishHostEndpoint(id.profile, endpoint.baseUrl, endpoint.instanceId, endpoint.pid, release);
  const stop = async () => {
    remove();
    await close();
    occupancy.release();
    lease.release();
  };
  t.after(stop);
  return { endpoint, occupancy, stop, lease };
}

for (const platform of ['linux', 'darwin']) {
  test(platform + ' desktop reopens twice on one live service with isolated window data', supported, async t => {
    const { id, token, original, home } = fixture(t, platform);
    const { endpoint, occupancy, stop } = await serve(t, id, token);
    assert.equal(occupancy.admission, null);
    assert.equal(isHostProfileAdopted(id.profile), false);
    const registry = path.join(id.profile, CLIENT_REGISTRY_DIRECTORY);
    assert.equal(occupancy.clientRegistry(id.profile), registry);
    let windowRoot;
    let processEnv = {};
    for (let launch = 0; launch < 2; launch++) {
      const env = { ...processEnv };
      clearInheritedServiceAttachment(env);
      assert.deepEqual(env, {});
      const scope = await attachUnattendedDesktop(id, release, env);
      assert.deepEqual(env, { CINDY_HOST_API: endpoint.baseUrl, CINDY_HOST_INSTANCE: endpoint.instanceId,
        CINDY_UNATTENDED_CLIENT_INSTANCE: endpoint.instanceId });
      processEnv = env;
      assert.equal(authenticatedHostAttachment().profile, id.profile);
      assert.equal(authenticatedClientSingleton(id.profile, env), registry);
      const layout = prepareAttachedClientDataDir({ appDataDir: path.dirname(original), profileDir: id.profile,
        platform, region: 'global', sameDirectoryCutover: false, unattendedService: true, expectedScope: scope });
      assert.equal(layout.unattendedService, true);
      assert.equal(Boolean(layout.firstServiceConnection), launch === 0);
      const paths = {};
      applyAttachedClientElectronPaths({ setPath: (key, value) => { paths[key] = value; } }, layout);
      assert.equal(resolveBusinessUserDataDir(paths.userData), id.profile);
      assert.ok(!paths.userData.startsWith(id.profile) && !paths.userData.startsWith(original + path.sep));
      if (windowRoot) assert.equal(paths.userData, windowRoot);
      windowRoot = paths.userData;
      resetAttachedClientDataForTest();
      await assertUnattendedDesktopIdle(id, home, async () => []);
      assert.equal(acquireHostServiceLease(id.profile).held, false);
    }
    assert.deepEqual(fs.readdirSync(original), ['history']);
    assert.equal(fs.readFileSync(path.join(original, 'history'), 'utf8'), 'preserved');
    await stop();
    const next = await serve(t, id, token);
    const env = { ...processEnv };
    clearInheritedServiceAttachment(env);
    await attachUnattendedDesktop(id, release, env);
    assert.equal(env.CINDY_HOST_INSTANCE, next.endpoint.instanceId);
    assert.notEqual(next.endpoint.instanceId, endpoint.instanceId);
  });
}

test('an ordinary desktop is never retired to start the service', supported, async t => {
  const { id, home, original } = fixture(t);
  await assert.rejects(assertUnattendedDesktopIdle(id, home, async dir => {
    assert.equal(dir, original);
    return [123];
  }), /Quit Cindy Desktop/);
});

test('proof, edition, build and service ownership must all match before attaching', supported, async t => {
  const { id, token } = fixture(t);
  const { lease } = await serve(t, id, token);
  for (const mismatch of [{ commit: 'b'.repeat(40) }, { region: 'cn' }, { version: '1.2.4' }]) {
    const env = {};
    await assert.rejects(attachUnattendedDesktop(id, { ...release, ...mismatch }, env),
      error => recoveryStage(error) === (mismatch.region ? 'VERIFY' : 'UPDATE'));
    assert.deepEqual(env, {});
  }
  const tokenPath = path.join(id.profile, 'host-api-token');
  fs.writeFileSync(tokenPath, randomUUID());
  await assert.rejects(attachUnattendedDesktop(id, release, {}), error => recoveryStage(error) === 'PROOF');
  fs.writeFileSync(tokenPath, token);
  fs.chmodSync(tokenPath, 0o644);
  await assert.rejects(attachUnattendedDesktop(id, release, {}), error => recoveryStage(error) === 'VERIFY');
  fs.chmodSync(tokenPath, 0o600);
  lease.release();
  await assert.rejects(attachUnattendedDesktop(id, release, {}), error => recoveryStage(error) === 'PROOF');
});

test('the desktop waits for a late service but never starts an embedded writer after timeout', supported, async t => {
  const { id } = fixture(t);
  let elapsed = 0;
  let attempts = 0;
  const ports = { now: () => elapsed, wait: async ms => { elapsed += ms; },
    attach: async (_profile, pending) => {
      if (++attempts < 2) throw recoveryFailure('BUSY');
      pending.CINDY_HOST_API = 'http://127.0.0.1:30201';
      pending.CINDY_HOST_INSTANCE = randomUUID();
    } };
  const env = {};
  await assert.rejects(attachUnattendedDesktop(id, release, env, ports), error => recoveryStage(error) === 'OFFLINE');
  assert.equal(elapsed, 12_000);
  assert.equal(attempts, 0);
  assert.deepEqual(env, {});
  publishHostEndpoint(id.profile, 'http://127.0.0.1:30201', randomUUID(), process.pid, release);
  await attachUnattendedDesktop(id, release, env, ports);
  assert.equal(attempts, 2);
});

test('two successive desktop processes register as clients without pausing the live Host', {
  ...supported, timeout: 45_000,
}, async t => {
  const { id, token } = fixture(t, process.platform);
  const { endpoint, occupancy } = await serve(t, id, token);
  const registry = occupancy.clientRegistry(id.profile);
  const clients = createDesktopScanner(registry, undefined, undefined, { includeClients: true, readOnly: true });
  const writers = createDesktopScanner(id.profile);
  for (let i = 0; i < 2; i++) {
    const child = fork(new URL('./desktop-client.fixture.mjs', import.meta.url), [JSON.stringify({ id, release })], {
      cwd: new URL('../../', import.meta.url),
      execArgv: ['--import', './src/loaders/test-region.mjs', '--import', 'tsx', '--import', './src/loaders/register-raw.mjs'],
      env: { PATH: process.env.PATH, HOME: path.resolve(id.profile, '../../..') },
      signal: t.signal, timeout: 20_000,
    });
    const exited = once(child, 'exit');
    try {
      const [instance] = await Promise.race([once(child, 'message'), exited]);
      assert.equal(instance, endpoint.instanceId);
      assert.deepEqual(await clients(), [child.pid]);
      assert.deepEqual(await writers(), []);
      assert.equal(acquireHostServiceLease(id.profile).held, false);
    } finally {
      if (child.connected) child.disconnect();
      await exited;
    }
    assert.deepEqual(await exited, [0, null]);
    assert.deepEqual(await clients(), []);
  }
});
