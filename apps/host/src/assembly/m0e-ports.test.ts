import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { MakerMemoryManager } from '@cindy/maker-core';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { createLiveRuntimePorts } from './wiring/services.js';

type Sources = Parameters<typeof createLiveRuntimePorts>[0];
const allow = () => {};

async function fixture(t: TestContext, resources: Partial<Sources> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'host-live-ports-'));
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    let firstError: unknown;
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try { await cleanups[i](); } catch (error) { firstError ??= error; }
    }
    try { await rm(root, { recursive: true, force: true }); } catch (error) { firstError ??= error; }
    if (firstError !== undefined) throw firstError;
  });
  const occupancy = await acquireHostAdmission(root, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  cleanups.push(() => occupancy.release());
  const lease = occupancy.admission!;
  const state = { owner: 1, hold: 0, encrypted: allow };
  const activeLease = { assertCurrent: lease.assertCurrent, assertDeliveryCurrent: lease.assertCurrent };
  const credentials = await createCredentialStore({ userDataDir: root,
    codec: { encrypt(value: string) { state.encrypted(); return 'encoded-' + value; }, decrypt: (value: string) => value.slice(8) } });
  const live = createLiveRuntimePorts({
    lease: () => activeLease, holdGeneration: () => state.hold, assertWritable: allow,
    device: () => null, memory: () => null, gateway: () => null, pluginRevision: () => null, protection: () => null, ...resources,
  });
  const ready = { current: () => state.owner === 1, credentials };
  return { live, state, ready, root, credentials, onCleanup: (fn: () => unknown) => { cleanups.push(fn); } };
}

test('only completed startups publish credentials and retiring a pending startup invalidates its completion', async t => {
  const { live, ready, state } = await fixture(t);
  const unavailable = () => assert.equal(live.ports.captureOwnerCredentials('codec', allow), null);
  const failed = live.beginStartup();
  unavailable();
  live.retire();
  failed(ready);
  unavailable();
  live.beginStartup()(ready);
  const codec = live.ports.captureOwnerCredentials('codec', allow)!;
  assert.deepEqual(Object.keys(codec).sort(), ['decrypt', 'encrypt']);
  assert.equal(codec.decrypt(codec.encrypt('data')), 'data');
  state.owner++;
  unavailable();
  assert.throws(() => codec.encrypt('data'));
  live.retire();
  state.owner = 1;
  live.beginStartup()(ready);
  assert.throws(() => codec.decrypt('encoded-data'));
});

test('a key grant checks the same key at commit and preserves the prior file on revocation during encryption', async t => {
  const { live, state, ready, root } = await fixture(t);
  live.beginStartup()(ready);
  const grant = { access: 'write' as const, key: 'synthetic', authorize(key: string) { assert.equal(key, 'synthetic'); } };
  const key = live.ports.captureOwnerCredentials(grant, allow)!;
  const reader = live.ports.captureOwnerCredentials({ ...grant, access: 'read' }, allow)!;
  assert.deepEqual(Object.keys(reader), ['read']);
  grant.key = 'elsewhere';
  key.write('first');
  assert.equal(key.read(), 'first');
  state.encrypted = () => { state.hold++; };
  assert.throws(() => key.write('revoked'));
  assert.equal(await readFile(join(root, 'safe-storage/synthetic.enc'), 'utf8'), 'encoded-first');
  const fresh = live.ports.captureOwnerCredentials({ ...grant, key: 'synthetic' }, allow)!;
  fresh.remove();
  assert.equal(fresh.read(), null);
});

test('a device write requires the incoming controller and a reconnect cannot revive its catalog or write authority', async t => {
  let epoch = 0;
  const link = {
    captureRemoteAgentAccess: () => Object.assign(() => {}, { assertDeliveryCurrent: allow }),
    captureOrcaCatalogAuthority: () => {
      const captured = epoch;
      return (peer: string) => () => peer === 'peer' && captured === epoch;
    },
  };
  const { live, ready } = await fixture(t, { device: () => link });
  live.beginStartup()(ready);
  const capture = () => live.ports.captureDeviceAuthority('peer', 'write', allow);
  assert.equal(capture(), null);
  const origin = { controllerDeviceId: 'peer', channel: 'fixture' };
  const device = runDeviceLinkInvokeContext(origin, () => {
    const authorized = capture()!;
    authorized.check();
    return authorized;
  });
  assert.throws(device.check);
  assert.throws(device.assertDeliveryCurrent);
  runDeviceLinkInvokeContext(origin, () => {
    epoch++;
    assert.throws(device.check);
    assert.throws(device.assertDeliveryCurrent);
    assert.equal(device.catalogCurrent(), false);
    assert.equal(capture()!.catalogCurrent(), true);
  });
});

test('device delivery survives a hold but rechecks the original device and runtime', async t => {
  let paired = true;
  const link = {
    captureRemoteAgentAccess: () => Object.assign(() => {}, {
      assertDeliveryCurrent() { assert.ok(paired, 'Device revoked'); },
    }),
    captureOrcaCatalogAuthority: () => () => () => true,
  };
  const { live, ready, state } = await fixture(t, { device: () => link });
  live.beginStartup()(ready);
  runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: 'fixture' }, () => {
    const grant = live.ports.captureDeviceAuthority('peer', 'write', allow)!;
    state.hold++;
    assert.throws(grant.check);
    grant.assertDeliveryCurrent();
    paired = false;
    assert.throws(grant.assertDeliveryCurrent, /Device revoked/);
    paired = true;
    live.retire();
    assert.throws(grant.assertDeliveryCurrent, /Host service retired/);
  });
});

test('memory reads and optimistic edits reach the captured store and reset rechecks its separate authority', async t => {
  const logger = { trace: allow, debug: allow, info: allow, warn: allow, error: allow, fatal: allow, child: () => logger };
  let manager: MakerMemoryManager | null = null;
  const { live, ready, root, onCleanup, state } = await fixture(t, { memory: () => manager });
  manager = new MakerMemoryManager({ basePath: root, initialEnabled: true, agents: {}, logger, sqliteFactory: name => new Database(name) });
  const original = manager;
  onCleanup(() => original.dispose());
  live.beginStartup()(ready);
  const project = join(root, 'project');
  const store = await manager.getStore(project);
  const saved = await store.write({ type: 'project', name: 'sample', title: 'Sample', description: 'test', body: 'original' });
  assert.ok(saved.ok);
  let canReset = false;
  const memory = live.ports.captureMakerMemory(project, op => { if (op === 'reset') assert.ok(canReset); })!;
  const record = await memory.read(saved.filename);
  assert.ok(record);
  await memory.update(saved.filename, record.frontmatter.updatedAt, { title: 'Edit', description: 'test', body: 'changed' });
  await assert.rejects(memory.resetAll());
  assert.equal((await memory.read(saved.filename))?.body.trim(), 'changed');
  let swapped = false;
  const racing = live.ports.captureMakerMemory(project, (op, directory) => {
    if (!swapped && op === 'update' && directory && readdirSync(directory).some(file =>
      file.startsWith(saved.filename + '.') && file.endsWith('.tmp'))) {
      swapped = true;
      state.hold++;
    }
  })!;
  const revision = (await racing.read(saved.filename))!.frontmatter.updatedAt;
  await assert.rejects(racing.update(saved.filename, revision, { title: 'Late', description: 'test', body: 'stale' }));
  assert.equal(swapped, true);
  assert.equal((await store.read(saved.filename)).body.trim(), 'changed');
  canReset = true;
  assert.equal((await live.ports.captureMakerMemory(project, allow)!.resetAll()).removedCount, 1);
  manager = null;
  await assert.rejects(memory.read(saved.filename));
});

test('a plugin answer retains the original session, payload and authorization across an asynchronous confirmation', async t => {
  const runs: unknown[] = [];
  let authorized = true;
  const paused = Promise.withResolvers<void>();
  const gateway: NonNullable<ReturnType<Sources['gateway']>> = {
    async answerPluginCall(caller, session, request, guard) {
      await paused.promise;
      guard!({ clearedAt: 1 });
      runs.push([caller, session, request]);
      return { ok: true, result: {} };
    },
  };
  let revision = 1;
  const { live, ready } = await fixture(t, { gateway: () => gateway, pluginRevision: () => String(revision) });
  live.beginStartup()(ready);
  const request = { plugin: 'first', tool: 'tool', args: {} };
  const answer = live.ports.capturePluginAnswer('window:first', 'session', request, confirmed => {
    assert.ok(authorized);
    if (confirmed) assert.equal(confirmed.clearedAt, 1);
  })!;
  request.plugin = 'second';
  const pending = answer();
  authorized = false;
  paused.resolve();
  await assert.rejects(pending);
  assert.deepEqual(runs, []);
  authorized = true;
  await answer();
  assert.deepEqual(runs, [['window:first', 'session', { plugin: 'first', tool: 'tool', args: {} }]]);
  revision++;
  assert.throws(answer);
  assert.equal(runs.length, 1);
});

test('worktree maintenance reads live protection and retains the directory on unknown state or a retired capture', async t => {
  let pending = true;
  const protect = (id: string) => { if (id !== 'session') throw new Error('unknown'); return pending; };
  const { live, ready, state } = await fixture(t, { protection: () => protect });
  live.beginStartup()(ready);
  const isProtected = live.ports.captureWorktreeProtection()!;
  assert.equal(isProtected('session'), true);
  pending = false;
  assert.equal(isProtected('session'), false);
  assert.equal(isProtected('unknown'), true);
  state.hold++;
  assert.equal(isProtected('session'), true);
  live.retire();
  assert.equal(live.ports.captureWorktreeProtection(), null);
});

test('device receipts keep the original connection and fall back to write admission on older guards', async t => {
  let connected = true;
  let supportsDelivery = true;
  const link = {
    captureRemoteAgentAccess: () => supportsDelivery ? Object.assign(() => {}, { assertDeliveryCurrent: () => assert.ok(connected) }) : allow,
    captureOrcaCatalogAuthority: () => () => () => true,
  };
  const { live, state, ready } = await fixture(t, { device: () => link as unknown as NonNullable<ReturnType<Sources['device']>> });
  live.beginStartup()(ready);
  const current = live.ports.captureDeviceAuthority('peer', 'read', allow)!;
  supportsDelivery = false;
  const legacy = live.ports.captureDeviceAuthority('peer', 'read', allow)!;
  state.hold++;
  assert.throws(current.check);
  current.assertDeliveryCurrent();
  assert.throws(legacy.assertDeliveryCurrent);
  connected = false;
  assert.throws(current.assertDeliveryCurrent);
});

test('plugin dispatch and its original receipt share the commit marker across hold and retirement', async t => {
  let afterCommit = allow;
  const gateway: NonNullable<ReturnType<Sources['gateway']>> = {
    async answerPluginCall(_caller, _session, _request, guard) {
      const receipt = guard!.receipt!;
      receipt.assertTarget('instance', 'revision');
      receipt.committed = true;
      afterCommit();
      receipt.assertDeliveryCurrent!();
      return { ok: true, result: {} };
    },
  };
  const { live, state, ready } = await fixture(t, { gateway: () => gateway, pluginRevision: () => 'revision' });
  live.beginStartup()(ready);
  const receipt = { committed: false, assertTarget: allow, assertDeliveryCurrent: allow };
  const send = () => live.ports.capturePluginAnswer('window', 'session', { plugin: 'plugin', tool: 'tool', args: {} },
    Object.assign(() => {}, { receipt }))!();
  afterCommit = () => { state.hold++; };
  assert.equal((await send()).ok, true);
  assert.equal(receipt.committed, true);
  afterCommit = () => { state.owner++; };
  await assert.rejects(send());
});
