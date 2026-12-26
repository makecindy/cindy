import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HOST_IPC_ENTRIES, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { LEGAL_TERMS_VERSION } from '../../../desktop/src/shared/legalTermsVersion.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { createEventHub } from '../events.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostWindowKeyBinding } from '../agent/wave4/runtimeOwners.js';
import { wirePrivacyConsent } from './wiring/privacy-consent.js';
import { privacyConsentFamily } from './privacy-consent.js';

async function fixture(t: TestContext, options: { standalone?: boolean; dynamicKey?: boolean; pinKey?: boolean } = {}) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(join(os.tmpdir(), 'privacy-authority-')));
  const profile = join(root, 'CindyHost', resolveHostRegion());
  const importSource = join(root, 'source');
  for (const dir of [profile, importSource, join(profile, 'different')]) fs.mkdirSync(dir, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const owner: HostIpcOwnerStamp = { dataOwnerId: null, ownerGeneration: 0 };
  const state = {
    owner, held: false, epoch: 0, idle: true, retired: false, switching: false,
    before: (_commit: boolean) => {}, after: (_commit: boolean) => {},
  };
  const occupancy = options.standalone ? null : await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(!state.retired); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  if (occupancy) cleanup.push(() => occupancy.release());
  const lease = occupancy?.admission ?? null;
  if (!options.standalone) assert.ok(lease);
  const readOwnerStamp = () => state.owner;
  const assertWritable = options.standalone
    ? () => { assert.equal(state.held, false); }
    : () => lease!.assertCurrent();
  const taskWriteAdmission = { readOwnerStamp, isOwnerBoundaryPending: () => state.switching,
    profileHoldGeneration: () => state.epoch, assertWritable };
  const ports = options.standalone
    ? wirePrivacyConsent({ admission: null, profileDir: profile, taskWriteAdmission })
    : wirePrivacyConsent({
        get admission() { return state.retired ? null : lease; },
        profileDir: profile, taskWriteAdmission,
      });
  const steps: string[] = [];
  const bindings = privacyConsentFamily.bind({
    async privacyConsent(ctx, channel, input) {
      const commit = !!(input as { ticket: string }).ticket;
      steps.push(commit ? 'commit' : 'prepare');
      state.before(commit);
      const result = await ports.privacyConsent(ctx, channel, input);
      state.after(commit);
      return result;
    },
  });
  const entries = HOST_IPC_ENTRIES.filter(entry => entry.channel in bindings);
  assert.equal(entries.length, 2);
  const instanceId = randomUUID(), token = randomUUID();
  const route = createHostIpcRoute({ instanceId, entries, bindings, readOwnerStamp,
    isOwnerBoundaryPending: () => state.switching, assertWritable });
  const child = fork(new URL('../agent/wave4/privacyNative.fixture.ts', import.meta.url), [], {
    execArgv: ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs'],
  });
  const exit = once(child, 'exit');
  cleanup.push(async () => {
    if (child.connected) child.send('quit');
    assert.equal((await exit)[0], 0);
  });
  function receive() {
    return Promise.race([once(child, 'message').then(([value]) => value), exit.then(() => assert.fail('Client exited'))]);
  }
  const { key, pid } = await receive();
  assert.notEqual(pid, process.pid);
  const expectedKey = createPublicKey(key);
  const windowKey = createHostWindowKeyBinding(options.pinKey ? expectedKey : undefined);
  const server = createHostServer({
    instanceId, token, events: createEventHub(), ipcRoute: route,
    ...(options.dynamicKey || options.pinKey
      ? { nativeWindowPublicKey: windowKey.read, bindNativeWindowKey: (next: KeyObject) => windowKey.bind(next) }
      : { nativeWindowPublicKey: expectedKey }),
    isOwnerReady: () => !!state.owner.dataOwnerId,
    isCleanlySignedOutIdle: () => !state.owner.dataOwnerId && state.idle,
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  child.send({ baseUrl, token, profile, instanceId });
  assert.equal(await receive(), 'ready');
  const settings = join(profile, 'analytics-settings.json'), terms = join(profile, 'legal-terms-consent.json');
  const send = async (mode = '', terms = false) => {
    child.send({ mode, terms, owner: state.owner });
    const result = await receive();
    return result.ok as boolean;
  };
  const absent = () => {
    assert.equal(fs.existsSync(settings), false);
    assert.equal(fs.existsSync(terms), false);
  };
  const login = () => { state.owner = { dataOwnerId: 'synthetic', ownerGeneration: state.owner.ownerGeneration + 1 }; };
  return { state, send, steps, settings, terms, absent, login, baseUrl, token, instanceId,
    boundKey: windowKey.read, expectedKey: () => expectedKey,
    read: () => JSON.parse(fs.readFileSync(settings, 'utf8')),
    versions: () => [settings, terms].map(file => {
      const stat = fs.statSync(file, { bigint: true });
      return [stat.ino, stat.ctimeNs];
    }),
  };
}

test('standalone Host binds the desktop window key from authenticated requests and writes without a handover lease', async t => {
  const f = await fixture(t, { standalone: true, dynamicKey: true });
  assert.equal(f.boundKey(), undefined);
  const invalid = await fetch(`${f.baseUrl}/control/attachment`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + f.token, 'x-cindy-host-instance': f.instanceId, 'x-cindy-window-key': 'invalid' },
    body: '{}',
  });
  assert.equal(invalid.status, 403);
  const otherSpki = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const untrusted = await fetch(`${f.baseUrl}/control/attachment`, {
    method: 'POST',
    headers: { authorization: 'Bearer wrong', 'x-cindy-host-instance': f.instanceId, 'x-cindy-window-key': otherSpki },
    body: '{}',
  });
  assert.equal(untrusted.status, 401);
  assert.equal(f.boundKey(), undefined);
  assert.equal(await f.send('', true), true);
  assert.equal(JSON.parse(fs.readFileSync(f.terms, 'utf8')).acceptedVersion, LEGAL_TERMS_VERSION);
  assert.equal(await f.send(), true);
  assert.deepEqual(f.read(), { privacyConsentAccepted: true });
  fs.writeFileSync(f.settings, JSON.stringify({ privacyConsentAccepted: true, analyticsEnabled: true }));
  fs.writeFileSync(f.terms, JSON.stringify({ acceptedVersion: '2026-10' }));
  f.login();
  assert.equal(await f.send('', true), true);
  assert.equal(JSON.parse(fs.readFileSync(f.terms, 'utf8')).acceptedVersion, LEGAL_TERMS_VERSION);
  assert.deepEqual(f.read(), { privacyConsentAccepted: true, analyticsEnabled: true });
  assert.equal(await f.send('secondary'), true);
  f.state.held = true;
  assert.equal(await f.send(), false);
  f.state.held = false;
  f.state.switching = true;
  assert.equal(await f.send(), false);
  f.state.switching = false;
  assert.ok(f.boundKey()?.equals(f.expectedKey()));
});

test('managed window key pin refuses another desktop key while the matching key still writes', async t => {
  const f = await fixture(t, { pinKey: true });
  const otherSpki = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const rejected = await fetch(`${f.baseUrl}/control/attachment`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + f.token, 'x-cindy-host-instance': f.instanceId, 'x-cindy-window-key': otherSpki },
    body: '{}',
  });
  assert.equal(rejected.status, 403);
  assert.ok(f.boundKey()?.equals(f.expectedKey()));
  assert.equal(await f.send(), true);
  assert.deepEqual(f.read(), { privacyConsentAccepted: true });
});

test('signed out native primary can accept terms without reporting, then consent once across retries', async t => {
  const f = await fixture(t);
  assert.equal(await f.send('', true), true);
  assert.equal(JSON.parse(fs.readFileSync(f.terms, 'utf8')).acceptedVersion, LEGAL_TERMS_VERSION);
  assert.ok(!fs.existsSync(f.settings));
  assert.equal(await f.send('lost'), false);
  assert.deepEqual(f.read(), { privacyConsentAccepted: true });
  const versions = f.versions();
  assert.equal(await f.send('replay'), false);
  assert.equal(await f.send(), true);
  assert.deepEqual(f.versions(), versions);
  assert.deepEqual(f.steps, ['prepare', 'commit', 'prepare', 'commit', 'commit', 'prepare', 'commit']);
});

test('frame, signature, purpose, document, active profile and clean idle are mandatory', async t => {
  const f = await fixture(t);
  f.state.idle = false;
  assert.equal(await f.send(), false);
  f.state.idle = true;
  for (const mode of ['secondary', 'frame', 'profile', 'cross', 'proof', 'purpose', 'switch', 'reload', 'close']) {
    assert.equal(await f.send(mode), false, mode);
    f.absent();
  }
});

test('account window preserves the explicit opt-out on first acceptance and every replay', async t => {
  const f = await fixture(t);
  f.login();
  fs.writeFileSync(f.settings, '{"analyticsEnabled":false,"legacyConsentMigrationClosed":true}');
  assert.equal(await f.send('secondary'), true);
  assert.deepEqual(f.read(), { privacyConsentAccepted: true, analyticsEnabled: false, legacyConsentMigrationClosed: true });
  const versions = f.versions();
  assert.equal(await f.send('', true), true);
  assert.equal(await f.send(), true);
  assert.deepEqual(f.versions(), versions);
});

test('hold before prepare and transient hold, owner boundary or retirement before publication refuse both files', async t => {
  const f = await fixture(t);
  f.state.held = true;
  assert.equal(await f.send(), false);
  f.state.held = false;
  for (const invalidate of [
    () => f.state.epoch++,
    () => { f.state.switching = true; },
    f.login,
    () => { f.state.retired = true; },
  ]) {
    f.state.after = commit => { if (!commit) invalidate(); };
    assert.equal(await f.send(), false);
    f.absent();
    f.state.switching = false;
  }
});

test('a waiting writer checks the admission again after taking the actual settings lock', async t => {
  const f = await fixture(t);
  const waiting = Promise.withResolvers<void>();
  f.state.before = commit => { if (commit) waiting.resolve(); };
  let result: Promise<boolean> | undefined;
  await withCrossProcessLock(f.settings + '.lock', { label: 'analytics-settings' }, async status => {
    assert.ok(status.held);
    result = f.send();
    await waiting.promise;
    f.state.epoch++;
  });
  assert.equal(await result, false);
  f.absent();
  assert.equal(await f.send(), true);
});

test('post-commit hold delivers once, replacement account and retirement suppress delivery', async t => {
  const f = await fixture(t);
  f.login();
  f.state.after = commit => { if (commit) { f.state.epoch++; f.state.held = true; } };
  assert.equal(await f.send(), true);
  const versions = f.versions();
  f.state.held = false;
  f.state.after = commit => { if (commit) f.login(); };
  assert.equal(await f.send(), false);
  f.state.after = commit => { if (commit) f.state.retired = true; };
  assert.equal(await f.send(), false);
  assert.deepEqual(f.versions(), versions);
});

test('failed settings publish cleans staging and does not mark either consent, and a fresh request can retry', async t => {
  const f = await fixture(t);
  const rename = fs.renameSync;
  let rejected = 0;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === f.settings && rejected === 0) {
      rejected++;
      throw new Error('Synthetic publication failure');
    }
    return rename(from, to);
  });
  assert.equal(await f.send(), false);
  assert.equal(rejected, 1);
  f.absent();
  assert.equal(fs.readdirSync(join(f.settings, '..')).some(name => name.endsWith('.tmp')), false);
  assert.equal(await f.send(), true);
});

test('an unreadable preference never grants permission and the empty legacy record keeps reporting off', async t => {
  const f = await fixture(t);
  const broken = '{"analyticsEnabled":"false"}';
  fs.writeFileSync(f.settings, broken);
  assert.equal(await f.send(), false);
  assert.equal(fs.readFileSync(f.settings, 'utf8'), broken);
  assert.equal(fs.existsSync(f.terms), false);
  fs.writeFileSync(f.settings, '{}');
  assert.equal(await f.send(), true);
  assert.deepEqual(f.read(), { privacyConsentAccepted: true, analyticsEnabled: false });
});

test('hold arriving after staging but before rename removes the unpublished preference', async t => {
  const f = await fixture(t);
  const sync = fs.fsyncSync;
  const write = fs.writeFileSync;
  let target: number | undefined;
  let staged = false;
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    if (typeof args[0] === 'number' && typeof args[1] === 'string' && args[1].includes('"privacyConsentAccepted"')) {
      target = args[0];
    }
    return write(...args);
  });
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    sync(fd);
    if (fd === target) {
      staged = true;
      f.state.epoch++;
      f.state.held = true;
    }
  });
  assert.equal(await f.send(), false);
  assert.equal(staged, true);
  f.absent();
  assert.equal(fs.readdirSync(join(f.settings, '..')).some(name => name.endsWith('.tmp')), false);
});
