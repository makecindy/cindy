import assert from 'node:assert/strict';
import { promises as fs, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { admitHostProfile } from '../handover-admission.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { createCloudLoginWindowAdapter } from '../../../../desktop/src/main/host-window-adapters/m8CloudLoginWindow.js';
import { createCloudClientHttp } from '../../../../desktop/src/main/cloud-settings-client/transport.js';
import type { CloudLoginWindowState } from '../../../../desktop/src/shared/cloudLoginWindow.js';
import { createCloudLoginSessions } from './cloudLoginSessions.js';

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cloud-login-'));
  const root = path.join(dir, 'CindyHost', resolveHostRegion());
  const importSource = path.join(dir, 'source');
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const scope = { owner: 'a', generation: 1, hold: 0, held: false, profileHeld: false, cutover: true };
  const occupancy = await admitHostProfile(root, path.join(root, 'migrations'), {
    target: root, importSource,
    assertCurrent() { assert(scope.cutover, 'CUTOVER_RETIRED'); },
    async verifyRetirement(profile) { return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] }; },
  }, () => scope.profileHeld);
  const server = new DatabaseSync(path.join(dir, 'remote.sqlite'));
  t.after(async () => {
    server.close();
    occupancy.release();
    if (process.platform === 'linux') {
      if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    }
    await fs.rm(dir, { recursive: true, force: true });
  });
  server.exec('CREATE TABLE verified(device TEXT NOT NULL)');
  const opener = { id: 4, revision: 1 }, window = { id: 7, revision: 1 };
  let active: NonNullable<CloudLoginWindowState['target']> | undefined;
  let generation = 0, checkOpener: (() => void) | undefined;
  const counts = { ready: 0, opened: 0, completed: 0, hidden: 0, sent: 0 };
  const noop = () => {};
  const hooks = { beforeSend: noop, afterCommit: noop, afterStart: noop, providers: noop };
  const deviceId = 'cloud-device-example';
  const lease = occupancy.admission!;
  const adapter = createCloudLoginWindowAdapter<typeof opener>({
    manager: {
      nextGeneration: () => ++generation,
      present(sender, target, epoch, check) {
        assert.equal(sender, opener); assert.equal(epoch, generation); check();
        checkOpener = check; active = target; counts.opened++; return window;
      },
      assertSender(sender) { assert.equal(sender, window, 'wrong sender'); },
      assertCurrent(sender, epoch) {
        this.assertSender(sender); assert.equal(epoch, generation); assert(active); checkOpener!(); return active;
      },
      focus() { assert(active); },
      reset() { counts.hidden++; active = undefined; generation++; },
      controller: { markRendererReady() { counts.ready++; } },
    },
    isOpener: sender => sender === opener, revision: sender => sender.revision,
    completed(sender) { assert.equal(sender, opener); counts.completed++; },
    authority: () => ({ assertCurrent: noop, assertWritable: noop }),
    async candidates() { return [deviceId, 'cloud-device-other'].map(id => ({ deviceId: id, ordinal: 1, name: id, loginRequired: true })); },
    async attemptFetch() { return Response.json({ continueUrl: '/instance-login/#attemptId=' + 'a'.repeat(24) + '&attemptSecret=' + 's'.repeat(43) }); },
    login: {
      identity: () => ({ key: scope.owner, generation: scope.generation, accessToken: 'synthetic', baseUrl: 'https://example.invalid' }),
      http: createCloudClientHttp({ async guardedFetch(url, init, check) {
        const p = new URL(String(url)).pathname;
        if (p.endsWith('/manage/instances')) {
          const id = active!.deviceId;
          return Response.json({ instances: [{ instanceId: 'instance', deviceId: id, customLabel: null, nameSequence: 1,
            status: { instanceId: 'instance', deviceId: id, desiredState: 'running', runtimeState: 'missing', image: 'test',
              readiness: { ready: false }, updateAvailable: false, latestReleaseTag: null, upgrade: { state: 'idle' },
              loginRequired: true, ownership: { orgSlug: null } } }] });
        }
        if (p.endsWith('/personal/prepare-code')) { check?.(); return Response.json({ status: 'prepared' }); }
        assert(p.endsWith('/personal/verify')); assert.equal(init!.method, 'POST');
        hooks.beforeSend(); check?.();
        counts.sent++;
        server.prepare('INSERT INTO verified VALUES (?)').run(active!.deviceId);
        hooks.afterCommit();
        return Response.json({ status: 'ready' });
      } }),
      loginAuth: () => ({ baseUrl: 'https://example.invalid', client: {
        async getProviders() {
          hooks.providers();
          return { region: 'cn', attribution: 'phone', get phone() { queueMicrotask(hooks.afterStart); return true; }, email: false, social: [] };
        },
        async discover() { return []; }, async discoverSsoOrg() { throw Error('unexpected discovery'); },
        async requestCode() {},
      } }),
    },
  });
  function capture(sender: typeof opener) {
    const { id, revision } = sender;
    return adapter.identify(sender, { id, revision, assertCurrent() { assert.equal(revision, sender.revision, 'DOCUMENT_CHANGED'); } });
  }
  const bind = createCloudLoginSessions({
    profileDir: root, window: () => adapter, admission: () => lease, ownerKey: () => scope.owner,
    ownerGeneration: () => scope.generation, boundaryPending: () => false, holdGeneration: () => scope.hold,
    assertWritable: () => { if (scope.held) throw Error('PROFILE_HELD'); },
  });
  const open = bind(capture(opener)), login = bind(capture(window));
  const hold = () => { scope.held = true; scope.profileHeld = true; scope.hold++; };
  async function start() {
    await open.open(deviceId);
    const { generation: epoch } = await login.ready();
    const { handle } = await login.start(epoch);
    return { epoch, handle };
  }
  return { root, scope, hooks, open, login, start, counts, hold, opener, window, bind, capture, adapter,
    release: occupancy.release, writes: () => server.prepare('SELECT device FROM verified').all().map(row => row.device) };
}

for (const scenario of ['control', 'before send hold', 'after commit hold', 'after commit owner',
  'before send profile hold', 'after commit lease', 'after commit ledger', 'after commit cutover', 'after commit document'] as const) {
  test('cloud login verification receipt: ' + scenario, async t => {
    const f = await fixture(t);
    const { epoch, handle } = await f.start();
    const prepared = await f.login.dispatch(epoch, handle, { type: 'request-code', kind: 'phone', identifier: 'fixture' });
    assert.equal(prepared.state.step, 'verification-code');
    if (scenario === 'before send hold') f.hooks.beforeSend = f.hold;
    if (scenario === 'after commit hold') f.hooks.afterCommit = f.hold;
    if (scenario === 'after commit owner') f.hooks.afterCommit = () => { f.scope.generation++; };
    if (scenario === 'before send profile hold') f.hooks.beforeSend = () => { f.scope.profileHeld = true; };
    if (scenario === 'after commit cutover') f.hooks.afterCommit = () => { f.scope.cutover = false; };
    if (scenario === 'after commit ledger') {
      const ledger = path.join(f.root, WRITER_ADMISSION_LEDGER_FILE);
      f.hooks.afterCommit = () => {
        try { renameSync(ledger, ledger + '.original'); }
        catch (error) {
          if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
          t.skip('OS prevents replacement of the open SQLite ledger');
          f.release();
          return;
        }
        writeFileSync(ledger, 'replacement', { flag: 'wx' });
      };
    }
    if (scenario === 'after commit lease') f.hooks.afterCommit = f.release;
    if (scenario === 'after commit document') f.hooks.afterCommit = () => { f.window.revision++; };
    const response = f.login.dispatch(epoch, handle, { type: 'verify-code', kind: 'phone', identifier: 'fixture', code: '123456' });
    if (scenario === 'control' || scenario === 'after commit hold') assert.equal((await response).complete, true);
    else if (scenario === 'before send hold' || scenario === 'before send profile hold') {
      const value = await response;
      assert.equal(value.complete, false);
      assert(value.errorCode);
    } else await assert.rejects(response);
    const committed = !scenario.startsWith('before send');
    assert.deepEqual(f.writes(), committed ? ['cloud-device-example'] : []);
    assert.equal(f.counts.sent, Number(committed));
    assert.equal(f.counts.completed, Number(scenario === 'control' || scenario === 'after commit hold'));
  });
}

test('a committed start survives hold, blocked explicit commands preserve the window and handle, retirement releases both', async t => {
  const f = await fixture(t);
  f.hooks.afterStart = f.hold;
  const { epoch, handle } = await f.start();
  const direct = f.adapter.forDocument(f.capture(f.window), { assertCurrent() {}, assertWritable() { throw Error('PROFILE_HELD'); } });
  assert.throws(direct.ready, /PROFILE_HELD/);
  await assert.rejects(direct.end(epoch, handle), /PROFILE_HELD/);
  assert.throws(() => direct.close(epoch), /PROFILE_HELD/);
  assert.equal(f.counts.ready, 1);
  assert.equal(f.counts.hidden, 0);
  assert.equal((await f.login.poll(epoch, handle)).handle, handle);
  f.adapter.invalidate();
  assert.equal(f.counts.hidden, 1);
  await assert.rejects(f.login.poll(epoch, handle));
});

test('another device selected during start gets no old handle and stale cleanup leaves the next login usable', async t => {
  const f = await fixture(t);
  const old = await f.start();
  let successor!: Promise<void>;
  f.hooks.providers = () => { successor = f.open.open('cloud-device-other'); };
  await assert.rejects(f.login.start(old.epoch));
  await successor;
  f.hooks.providers = () => {};
  const { generation } = await f.login.ready();
  const { handle } = await f.login.start(generation);
  await f.login.close(old.epoch);
  await f.login.end(old.epoch, old.handle);
  await assert.rejects(f.login.poll(generation, old.handle));
  await assert.rejects(f.bind(f.capture({ id: 8, revision: 1 })).poll(generation, handle));
  await assert.rejects(f.login.dispatch(old.epoch, old.handle, { type: 'reset' }));
  assert.equal(f.counts.sent, 0);
  assert.equal((await f.login.poll(generation, handle)).handle, handle);
  await f.login.end(generation, handle);
  await assert.rejects(f.login.poll(generation, handle));
  await f.login.close(generation);
});
