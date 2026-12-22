import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { createHostAssemblyContext } from './context.ts';
import * as domains from './domains/index.ts';
import { HOST_FAMILY_ASSEMBLY } from './manifest.ts';
import { hostAssemblySources } from './wiring/index.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

test('the manifest preserves every domain assembly in global family order', () => {
  const byFamily = new Map(Object.values(domains).flat().map(entry => [entry.family, entry]));
  assert.deepEqual(HOST_FAMILY_ASSEMBLY.map(entry => entry.family), [...byFamily.keys()].sort());
  for (const entry of HOST_FAMILY_ASSEMBLY) assert.equal(entry, byFamily.get(entry.family));
});

test('building the assembly context reads no source; each port forwards when called', () => {
  const reads = [];
  const runtime = { owner: null };
  const published = [];
  let writable = true;
  let ghostService = null;
  let sshRuntime = null;
  const sources = {
    profileDir: '/profile',
    get runtime() { reads.push('runtime'); return runtime; },
    get eventHub() { reads.push('eventHub'); return { publish: event => published.push(event) }; },
    get getGhostsIpcService() { reads.push('getGhostsIpcService'); return () => ghostService; },
    get remoteSsh() { reads.push('sshRuntime'); return { getSshRuntime: () => sshRuntime }; },
    get assertWritable() {
      reads.push('assertWritable');
      return () => { if (!writable) throw new Error('held'); };
    },
    get providerCustom() { reads.push('providerCustom'); return providerCustom; },
    get auxiliaryModels() { reads.push('auxiliaryModels'); return auxiliaryModels; },
    get claudeOAuth() { reads.push('claudeOAuth'); return claudeOAuth; },
    get worktreeWrites() { reads.push('worktreeWrites'); return worktreeWrites; },
  };
  const providerCustom = { getConfig: () => null };
  const auxiliaryModels = { readSettings() {} };
  const claudeOAuth = { isProfileHeld: () => false };
  const worktreeWrites = { getLifecycle() {} };
  const ctx = createHostAssemblyContext(sources);
  assert.deepEqual(reads, [], 'construction touched no source');
  assert.equal(ctx.profileDir, '/profile');

  assert.equal(ctx.getGhostsIpcService(), null);
  ghostService = {};
  assert.equal(ctx.getGhostsIpcService(), ghostService);
  assert.equal(ctx.ownerId(), null);
  runtime.owner = 'owner-b';
  assert.equal(ctx.ownerId(), 'owner-b', 'owner read at call time, not at construction');
  assert.equal(ctx.remoteSsh.getSshRuntime(), null);
  sshRuntime = { pool: {} };
  assert.equal(ctx.remoteSsh.getSshRuntime(), sshRuntime);
  ctx.assertWritable();
  writable = false;
  assert.throws(() => ctx.assertWritable(), /held/, 'hold state read at call time');
  ctx.publish({ type: 'plugin_push', channel: 'c', payload: undefined });
  assert.deepEqual(published, [{ type: 'plugin_push', channel: 'c', payload: undefined }]);
  assert.equal(ctx.providerCustom, providerCustom, 'family ports read when a family binds');
  assert.equal(ctx.auxiliaryModels, auxiliaryModels, 'family ports read when a family binds');
  assert.equal(ctx.claudeOAuth, claudeOAuth);
  assert.equal(ctx.worktreeWrites, worktreeWrites);
});

test('the test assembly context refuses writes through ports a test did not pass', () => {
  const ctx = testAssemblyContext();
  assert.throws(() => ctx.admission, { code: 'HANDOVER_UNVERIFIED' });
  assert.throws(() => fs.mkdirSync(ctx.profileDir, { recursive: true }), { code: 'ENOTDIR' });
  const profileFile = path.join(ctx.profileDir, 'x.json');
  assert.throws(() => fs.writeFileSync(profileFile, '{}'), {
    code: process.platform === 'win32' ? 'ENOENT' : 'ENOTDIR',
    path: profileFile,
    syscall: 'open',
  });
  assert.throws(() => ctx.assertWritable(), /pass the admission the route uses/);
  let held = false;
  const passed = testAssemblyContext({ profileDir: '/private-profile', assertWritable: () => { if (held) throw new Error('held'); } });
  assert.equal(passed.profileDir, '/private-profile');
  passed.assertWritable();
  held = true;
  assert.throws(() => passed.assertWritable(), /held/);
});

test('a valid lease for another directory grants no assembly write access', t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'writer-admission-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = path.join(root, 'primary');
  const other = path.join(root, 'secondary');
  fs.mkdirSync(profileDir);
  fs.mkdirSync(other);
  const ctx = testAssemblyContext({ profileDir, admission: { profile: fs.realpathSync(other), assertCurrent() {} },
    assertWritable() {}, localDbAdmission: { assertWritable() {} } });
  for (const access of [() => ctx.admission, () => ctx.currentAdmission(), ctx.assertWritable, ctx.localDbAdmission.assertWritable])
    assert.throws(access, { code: 'HANDOVER_UNVERIFIED' });
});

test('currentAdmission returns null without a handover lease and validates active leases strictly', t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'writer-admission-optional-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const noLease = testAssemblyContext({ profileDir: root, admission: null });
  assert.equal(noLease.currentAdmission(), null);
  assert.throws(() => noLease.admission, { code: 'HANDOVER_UNVERIFIED' });

  let active = true;
  const lease = {
    profile: fs.realpathSync(root),
    assertCurrent() { if (!active) throw new Error('revoked'); },
  };
  const withLease = testAssemblyContext({ profileDir: root, admission: lease });
  assert.equal(withLease.currentAdmission(), lease);
  active = false;
  assert.throws(() => withLease.currentAdmission(), /revoked/);
});

function capturedServices() {
  return {
    runtime: { state: 'ready', owner: 'first' },
    applySessionModelPreference() {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} },
    hostLog: { warn() {} }, generatedImages: {}, interactionBroker: {}, inputQueue: {},
    profileHolds: {}, ownerBoundary: {}, taskWriteAdmission: {},
    hostGoal: {}, piSubagentControl: {}, hostProfile: {}, messageTurn: {},
  };
}

test('the production composition mounts every domain source with one owner', async () => {
  const directory = new URL('./wiring/', import.meta.url);
  const owners = new Map();
  const services = capturedServices();
  for (const file of await readdir(directory)) {
    if (file === 'index.ts' || file === 'services.ts' || !file.endsWith('.ts')) continue;
    const module = await import(new URL(file, directory).href);
    const factories = Object.entries(module).filter(([name]) => name.startsWith('wire'));
    assert.equal(factories.length, 1, file);
    for (const key of Object.keys(factories[0][1](services))) {
      assert.equal(owners.has(key), false, `${file} and ${owners.get(key)} both supply ${key}`);
      owners.set(key, file);
    }
  }
  assert.deepEqual(Object.keys(hostAssemblySources(services)).sort(), [...owners.keys()].sort());
});

test('domain wiring preserves captured services and reads replaceable runtimes at invocation', async () => {
  const calls = [];
  let live;
  const services = {
    ...capturedServices(),
    getWorktreeLifecycle: () => { calls.push('worktree'); return live.worktree; },
    memberCatalogAccess: () => { calls.push('memberCatalogAccess'); return live.catalogAuthority; },
    refreshByokOwner: () => { calls.push('refresh'); },
  };
  for (const key of ['orca', 'hostSsh', 'telegram', 'byokProjection', 'currentSessionToken', 'accountUser', 'platformClient']) {
    Object.defineProperty(services, key, { get() { calls.push(key); return live[key]; } });
  }
  const sources = hostAssemblySources(services);
  const ctx = createHostAssemblyContext(sources);
  assert.deepEqual(calls, []);
  assert.equal(ctx.goal, services.hostGoal);
  assert.equal(ctx.sessionStop, services.hostSessionStop.ipc);
  assert.equal(sources.auxiliaryModels, services.hostAuxiliaryModels.ipc);
  assert.equal(ctx.applySessionModelPreference, services.applySessionModelPreference);
  assert.equal(sources.learn.inputQueue, services.inputQueue);
  const lease = { profile: '/profile', assertCurrent() {} };
  assert.equal(hostAssemblySources({ ...capturedServices(), admission: lease }).admission, lease);

  for (const owner of ['first', 'second']) {
    services.runtime.owner = owner;
    live = {
      orca: {}, catalogAuthority: () => owner, hostSsh: { pool: {} }, telegram: { bindingWrites: {} }, byokProjection: {},
      currentSessionToken: owner, accountUser: { membershipKind: owner }, worktree: {},
      platformClient: { callReviewWindow: (...args) => ({ owner, args }) },
    };
    assert.equal(ctx.ownerId(), owner);
    assert.equal(sources.memberOrca(), live.orca);
    assert.equal(ctx.memberCatalogAccess(), live.catalogAuthority);
    assert.equal(calls.at(-1), 'memberCatalogAccess');
    assert.equal(ctx.remoteSsh.getSshRuntime(), live.hostSsh);
    assert.equal(sources.gitReview.getSshPool(), live.hostSsh.pool);
    assert.equal(sources.imBindings.getImBindingWrites(), live.telegram.bindingWrites);
    assert.equal(sources.billing.token(), owner);
    assert.equal(sources.billing.membershipKind(), owner);
    assert.equal(sources.byok(), live.byokProjection);
    assert.deepEqual(calls.slice(-2), ['refresh', 'byokProjection']);
    assert.equal(sources.worktreeWrites.getLifecycle(), live.worktree);
    const args = ['peer', { session: 'session' }, new AbortController().signal];
    assert.deepEqual(await sources.reviewStart.window(...args), { owner, args });
  }
});
