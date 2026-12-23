import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { GHOST_HANDOFF_TTL_MS } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { createRequestDocumentRegistry } from '../../../assembly/request-document.js';
import { createHostDocumentRegistry, getHostDocumentLifetime } from '../../../ipc/document-lifetime.js';
import { createHostGhostManager } from '../../../plugins-installed.js';
import { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { createSnapshotProcess } from '../../../snapshot-process.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { createPluginHandoffSource } from './handoff.js';

const ownerId = 'plugin-handoff-owner';
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const base = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-handoff-')));
  cleanup.after(() => fs.rm(base, { recursive: true, force: true }));
  const original = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = base;
  cleanup.after(() => {
    if (original === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = original;
  });
  const profileDir = path.join(base, 'CindyHost', resolveHostRegion());
  const importSource = path.join(base, 'retired');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(importSource);
  const layout = hostRuntimeLayout();
  const state = { held: false, holdGeneration: 0 };
  const occupancy = await admitHostProfile(profileDir, layout.drizzleDir, {
    target: profileDir, importSource, assertCurrent() {},
    verifyRetirement: async root => ({
      profile: root, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  cleanup.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  configureAppDataDir(path.join(base, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profileDir, ownerId, trustedSeedRoots: [path.join(base, 'seeds')] });
  cleanup.after(() => manager.disposeNotificationIndex());
  const db = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: db.db, drizzle: db.drizzle });
  setCurrentDbClient(client, ownerId);
  cleanup.after(async () => { clearCurrentDbClient(client); await client.dispose(); db.db.close(); });
  const runtime = await createHostPluginRuntime({
    profileDir, ownerId, manager, log,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write: () => assert.fail('credential write'), remove: () => assert.fail('credential removal') },
    getLoginEmail: () => null, getUser: () => null, getSession: () => undefined, invalidateFileConfirmations() {},
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish() {},
  });
  cleanup.after(() => runtime.close());
  const archive = await writeTestCindyPackage(path.join(base, 'handoff.cindy'), {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'handoff-test', name: 'Handoff', kind: 'chip', version: '1.0.0', entry: 'main.js',
  }, { 'main.js': '' });
  const installed = await manager.install(archive, { namespace: null, uiCapabilityApproved: true });
  assert.ok('ghost' in installed, JSON.stringify(installed));
  const instanceId = installedGhostStoragePart(installed.ghost);
  const key = manager.readHandoffStorageKey(instanceId, () => true);
  assert.ok(key);
  const dir = path.join(runtime.handoff.currentRoot(), key);
  const [file] = await runtime.handoff.import(key, [{ name: 'brief.txt', bytes: Buffer.from('brief') }], () => {});

  const documents = createHostDocumentRegistry();
  const registry = createRequestDocumentRegistry();
  const owner = getActiveDataOwnerPushStamp();
  function window() {
    const stream = new AbortController();
    const scope = { instance: 'test-host', document: randomUUID(), owner, stream: { id: randomUUID(), signal: stream.signal } };
    const ticket = documents.control(scope, 'open', Date.now(), undefined, undefined);
    const connection = Symbol();
    let registration: Parameters<typeof registry.bindAuthenticatedRequest>[1] | undefined;
    cleanup.after(() => stream.abort());
    function request() {
      const controller = new AbortController();
      const checks: Array<() => boolean> = [];
      const finish: Array<() => void> = [];
      const caller: HostIpcHandlerContext = {
        owner, caller: 'local', callerDocument: scope.document, signal: controller.signal,
        assertCallerAuthorized() { getHostDocumentLifetime(caller); },
        registerReplyCheck: check => checks.push(check), onReplyFinished: done => finish.push(done),
      };
      documents.bind(caller, scope, ticket, () => true, false, []);
      registration ??= { connection, document: scope.document, owner, signal: getHostDocumentLifetime(caller) };
      registry.bindAuthenticatedRequest(caller, registration);
      return { caller, abort: () => controller.abort(), finish: () => finish.forEach(done => done()),
        deliver: () => checks.length > 0 && checks.every(check => check()) };
    }
    return { request, disconnect: () => stream.abort(), retire: () => documents.control(scope, 'retire', 0, ticket, 0) };
  }
  const opened: string[] = [];
  const hooks = { afterOpen: undefined as undefined | (() => void) };
  const deps: Parameters<typeof createPluginHandoffSource>[0] = {
    profileDir, lease: () => lease, plugins: () => runtime,
    admission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      profileHoldGeneration: () => state.holdGeneration, assertWritable: () => lease.assertCurrent(),
    },
    captureDocument: (caller, guard) => registry.capture(caller, getActiveDataOwnerPushStamp, guard),
    async open(target) {
      const handle = await fs.opendir(target);
      await handle.close();
      opened.push(target);
      hooks.afterOpen?.();
      return '';
    },
  };
  const source = createPluginHandoffSource(deps);
  async function expire() {
    const [entry] = await runtime.handoff.import(key!, [{ name: 'stale.txt', bytes: Buffer.from('stale') }], () => {});
    const entryDir = path.join(dir, entry.ref.replace(/^handoff:/, ''));
    const meta = path.join(entryDir, '.cindy-handoff.json');
    const value = JSON.parse(await fs.readFile(meta, 'utf8'));
    value.lastUsedAt = Date.now() - 2 * GHOST_HANDOFF_TTL_MS;
    value.expiresAt = value.lastUsedAt + GHOST_HANDOFF_TTL_MS;
    await fs.writeFile(meta, JSON.stringify(value));
    return entryDir;
  }
  const exists = (target: string) => fs.lstat(target).then(() => true, () => false);
  function hold() { state.held = true; state.holdGeneration++; }
  return { deps, source, runtime, client, lease, state, hold, instanceId, dir, file, opened, hooks, window, expire, exists,
    first: window(), second: window() };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Request = ReturnType<Fixture['first']['request']>;
const changes: Record<string, (f: Fixture, r: Request) => void> = {
  hold: f => f.hold(),
  database: f => setCurrentDbClient(f.client, ownerId),
  account: () => { commitVolatileAppSession('cloud', 'other', true); },
  ownerEpoch: () => { commitVolatileAppSession('cloud', ownerId, true); },
  lease: f => f.lease.release(),
  retirement: f => f.first.retire(),
  disconnect: f => f.first.disconnect(),
  abort: (_, request) => request.abort(),
  finish: (_, request) => request.finish(),
  runtime: f => { f.deps.plugins = () => null; },
};
type Sourced = { files: Array<{ ref: string }>; source: string | null };
async function issue(f: Fixture, view = f.first) {
  const listed = await f.source.list(view.request().caller, f.instanceId, true) as Sourced;
  assert.ok(listed.source);
  return listed.source;
}

test('plain, sourced and revoked listings are three distinct states of one document', async t => {
  const f = await fixture(t);
  const plain = await f.source.list(f.first.request().caller, f.instanceId);
  assert.deepEqual((plain as Array<{ ref: string }>).map(file => file.ref), [f.file.ref]);
  const listed = await f.source.list(f.first.request().caller, f.instanceId, true) as Sourced;
  assert.deepEqual(listed.files.map(file => file.ref), [f.file.ref]);
  assert.equal(typeof listed.source, 'string');
  assert.equal(await f.source.folder(f.first.request().caller, f.instanceId, listed.source, true), f.dir);
  assert.deepEqual(f.opened, [f.dir]);
  assert.equal(await f.source.list(f.first.request().caller, f.instanceId, listed.source), undefined);
  assert.equal(await f.source.folder(f.first.request().caller, f.instanceId, listed.source, true), null);
  assert.deepEqual(f.opened, [f.dir]);
  const renewed = await issue(f);
  assert.notEqual(renewed, listed.source);
  assert.equal(await f.source.folder(f.first.request().caller, f.instanceId, renewed, false), f.dir);
  await assert.rejects(f.source.list(f.first.request().caller, f.instanceId, 7), /INVALID_PARAMS/);
  await assert.rejects(f.source.list(f.first.request().caller, 'not an id', true), /INVALID_PARAMS/);
});

test('a directory recreated at the same path refuses the old ticket and is never opened', async t => {
  const f = await fixture(t);
  const ticket = await issue(f);
  const moved = f.dir + '.moved';
  await fs.rename(f.dir, moved);
  await fs.mkdir(f.dir, { mode: 0o700 });
  assert.equal(await f.source.folder(f.first.request().caller, f.instanceId, ticket, true), null);
  await fs.rm(f.dir, { recursive: true });
  await fs.rename(moved, f.dir);
  assert.equal(await f.source.folder(f.first.request().caller, f.instanceId, ticket, true), null);
  assert.deepEqual(f.opened, []);
  const fresh = await issue(f);
  assert.equal(await f.source.folder(f.first.request().caller, f.instanceId, fresh, true), f.dir);
});

test('a ticket is bound to its issuer and original document', async t => {
  const f = await fixture(t);
  const ticket = await issue(f);
  assert.equal(await f.source.folder(f.second.request().caller, f.instanceId, ticket, true), null);
  const other = createPluginHandoffSource(f.deps);
  assert.equal(await other.folder(f.first.request().caller, f.instanceId, ticket, true), null);
  const third = f.window();
  await issue(f, third);
  assert.equal(await f.source.folder(f.first.request().caller, f.instanceId, ticket, true), f.dir);
  f.first.retire();
  assert.throws(() => f.first.request(), /no longer authorized/);
  assert.deepEqual(f.opened, [f.dir]);
});

for (const key of ['hold', 'account', 'lease', 'retirement', 'disconnect', 'abort', 'runtime']) {
  test(`before dispatch ${key} issues nothing and sweeps nothing`, async t => {
    const f = await fixture(t);
    const stale = await f.expire();
    const request = f.first.request();
    changes[key](f, request);
    await assert.rejects(f.source.list(request.caller, f.instanceId, true));
    assert.equal(await f.exists(stale), true);
  });
}

test('a write-admitted listing sweeps expired entries and keeps fresh ones', async t => {
  const f = await fixture(t);
  const stale = await f.expire();
  const listed = await f.source.list(f.first.request().caller, f.instanceId) as Array<{ ref: string }>;
  assert.deepEqual(listed.map(file => file.ref), [f.file.ref]);
  assert.equal(await f.exists(stale), false);
});

function afterList(f: Fixture, change: () => void) {
  const store = f.runtime.handoff;
  const list = store.list.bind(store);
  store.list = async (...args) => {
    const files = await list(...args);
    change();
    return files;
  };
}

test('after listing only hold still delivers, and the ticket waits for write admission to open', async t => {
  const f = await fixture(t);
  const request = f.first.request();
  afterList(f, () => { f.hold(); f.state.holdGeneration++; });
  const listed = await f.source.list(request.caller, f.instanceId, true) as Sourced;
  assert.ok(listed.source);
  assert.equal(request.deliver(), true);
  await assert.rejects(f.source.folder(f.first.request().caller, f.instanceId, listed.source, true));
  assert.deepEqual(f.opened, []);
  f.state.held = false;
  assert.equal(await f.source.folder(f.first.request().caller, f.instanceId, listed.source, true), f.dir);
});

for (const key of ['account', 'ownerEpoch', 'database', 'lease', 'retirement', 'disconnect', 'abort', 'finish', 'runtime']) {
  for (const sourced of [true, undefined]) test(`after ${sourced ? 'sourced' : 'plain'} listing ${key} refuses delivery`, async t => {
    const f = await fixture(t);
    const request = f.first.request();
    afterList(f, () => changes[key](f, request));
    await assert.rejects(f.source.list(request.caller, f.instanceId, sourced));
    assert.equal(request.deliver(), false);
  });
}

test('after opening only hold delivers; an account change refuses the reply and voids the ticket', async t => {
  const f = await fixture(t);
  const ticket = await issue(f);
  const held = f.first.request();
  f.hooks.afterOpen = () => f.hold();
  assert.equal(await f.source.folder(held.caller, f.instanceId, ticket, true), f.dir);
  assert.equal(held.deliver(), true);
  f.state.held = false;
  const next = await issue(f);
  const switched = f.first.request();
  f.hooks.afterOpen = () => changes.account(f, switched);
  assert.equal(await f.source.folder(switched.caller, f.instanceId, next, true), null);
  assert.equal(switched.deliver(), false);
  commitVolatileAppSession('cloud', ownerId, true);
  f.hooks.afterOpen = undefined;
  await assert.rejects(f.source.folder(f.first.request().caller, f.instanceId, next, true));
  assert.equal(f.opened.length, 2);
});
