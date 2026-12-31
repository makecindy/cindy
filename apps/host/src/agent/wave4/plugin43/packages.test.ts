import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../../../desktop/src/main/appSessionState.js';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import type { DocumentRegistration } from '../../../assembly/request-document.js';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { createHostGhostManager } from '../../../plugins-installed.js';
import { createSnapshotProcess } from '../../../snapshot-process.mjs';
import { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { createPluginPackages } from './packages.js';
import { createLogger } from '../../../../../desktop/src/main/logger.js';
import { createHostPluginLifecycle } from '../../../assembly/plugin-lifecycle-stage5.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../../events.mjs';
import { createHostConfirmations } from '../../../host-confirmations.js';
import { createHostIpcRoute } from '../../../ipc-route.mjs';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { createHostServer } from '../../../server.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';

const manifest = (version: string) => ({ schemaVersion: 3, minCindyVersion: '0.1.61', id: 'shared-tool', name: 'Shared tool',
  kind: 'chip', version, entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] });
const ownerId = 'owner';
const entry: HostIpcEntry = {
  channel: 'fixture:package', nativeOnly: true, documentScope: 'connection',
  sender: 'trusted-app-renderer', contractVersion: 1, audience: ['local'], access: 'write',
  params: [{ type: 'string' }, { type: 'json' }], result: { type: 'json' },
};

async function listen(server: http.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

function close(server: http.Server) {
  server.closeAllConnections();
  return new Promise<void>(resolve => server.close(() => resolve()));
}

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'package-session-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const importSource = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  cleanup.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  let held = false;
  let generation = 0;
  const hold = () => { held = true; generation++; };
  const occupancy = await admitHostProfile(profile, tmp, {
    target: profile, importSource, assertCurrent() { assert.equal(fs.realpathSync.native(profile), profile); },
    async verifyRetirement(root) {
      assert.equal(root, profile);
      assert.deepEqual(fs.readdirSync(importSource), []);
      return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => held);
  cleanup.after(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId });

  const db = new Database(path.join(profile, 'plugin.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  const reinstall = () => setCurrentDbClient(client, ownerId);
  reinstall();
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });
  const owner = getActiveDataOwnerPushStamp, log = createLogger('package-test');
  const controllers = createHostConfirmations({ current: () => owner().dataOwnerId === ownerId });
  cleanup.after(() => controllers.close());
  const unexpected = (): never => assert.fail('unexpected external write');
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId,
    onChanged: ghosts => { if (ghosts.length) state.onDisk?.(); } });
  cleanup.after(() => manager.disposeNotificationIndex());
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager, log, isProfileHeld: () => held, assertWritable: lease.assertCurrent,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write: unexpected, remove: unexpected },
    getLoginEmail: () => null, getUser: () => null, getSession: () => undefined,
    invalidateFileConfirmations() {}, requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish() {},
  });
  cleanup.after(() => runtime.close());
  createHostPluginLifecycle({ runtime, log, seedRoots: () => [], provisionIdentity: () => null,
    packaged: true, admission: () => lease });
  const state = { committed: undefined as InstalledGhost | undefined, approve: true, prompts: [] as string[], before: undefined as (() => void) | undefined,
    after: undefined as (() => void) | undefined, onDisk: undefined as (() => void) | undefined, sourceChanged: false,
    onCheck: undefined as (() => void) | undefined };
  const choices = new Map<string, { doc: string; file: string }>();
  const packages = createPluginPackages({
    runtime, admission: () => lease,
    capture(ctx) {
      const scope = controllers.captureDocument(ctx, owner, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(scope);
      const epoch = generation;
      return { ...scope, assertDeliveryCurrent: scope.assertCurrent,
        assertBeforeCommit() { scope.assertCurrent(); lease.assertCurrent(); assert.equal(epoch, generation); },
        install: prompt => controllers.installDocument(scope, prompt) };
    },
    selection(registration: DocumentRegistration, ref) {
      const choice = choices.get(ref);
      if (choice?.doc !== registration.document) return null;
      return { file: choice.file, assertCurrent() { state.onCheck?.(); assert.equal(choices.get(ref), choice); } };
    },
  });
  const route = createHostIpcRoute({
    instanceId: 'host', entries: [entry], readOwnerStamp: owner, assertWritable: () => lease.assertCurrent(),
    bindings: { [entry.channel]: async ([action, input], ctx) => {
      const { reference, target, ticket } = input as { reference: string; target?: object; ticket: string };
      if (action === 'inspect') return packages.inspect(ctx, reference, target);
      const result = action === 'install' ? await packages.install(ctx, ticket) : await packages.update(ctx, ticket);
      state.committed = result.ghost;
      state.after?.();
      return result;
    } },
  });
  const secret = randomUUID();
  const server = createHostServer({
    instanceId: 'host', token: secret, ipcRoute: route, events: createEventHub(), readSessionOwnerStamp: owner,
    isOwnerReady: () => !!owner().dataOwnerId,
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument(document: string, deliver: Parameters<typeof disconnect.registerDocument>[2]) {
          const handle = disconnect.registerDocument(document, owner(), event => {
            if (event.channel.endsWith(':request')) {
              state.prompts.push(document);
              const payload = event.payload as { requestId: string; target: { sourceChanged: boolean } };
              state.sourceChanged = payload.target.sourceChanged;
              queueMicrotask(() => { state.before?.(); handle?.resolve('install', payload.requestId, state.approve); });
            }
            return deliver(event);
          });
          return handle;
        },
      });
    },
  });
  const host = await listen(server);
  cleanup.after(() => close(server));

  async function open() {
    const stream = new AbortController();
    const stamp = owner();
    const doc = randomUUID();
    const headers = {
      authorization: 'Bearer ' + secret, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': ownerId, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    };
    const events = await fetch(host + '/events?protocol=2&confirmations=1', { headers, signal: stream.signal });
    assert.equal(events.status, 200);
    const reading = events.text().catch(error => {
      if (!stream.signal.aborted) throw error;
    });
    cleanup.after(async () => { stream.abort(); await reading; });
    async function post(channel: string, input: object, connection: string = headers['x-cindy-model-connection'], web = false) {
      const response = await fetch(host + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, ...(web ? { origin: host } : {}), 'content-type': 'application/json', 'x-cindy-model-connection': connection,
          'x-cindy-ipc-document': doc, 'x-cindy-ipc-contract': hostIpcFingerprint(entry) },
        body: JSON.stringify({ owner: stamp, ...input }),
      });
      const body = await response.json() as { result?: unknown; error?: unknown };
      if (!response.ok) throw Error(response.status + ' ' + JSON.stringify(body.error));
      return body.result;
    }
    const ticket = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(typeof ticket, 'string');
    const invoke = (action: string, input: object) => post(entry.channel, { args: [action, input], documentTicket: ticket });
    return {
      doc, navigate: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
      inspect(file: string, ghost?: InstalledGhost) {
        const reference = randomUUID();
        choices.set(reference, { doc, file });
        const target = ghost && { expectedInstalledInstanceId: installedGhostStoragePart(ghost),
          expectedInstalledApproval: ghostInstallApprovalToken(ghost.approval) };
        return invoke('inspect', { reference, target }) as ReturnType<typeof packages.inspect>;
      },
      raw: (reference: string) => invoke('inspect', { reference }),
      install: (ticket: string) => invoke('install', { ticket }) as ReturnType<typeof packages.install>,
      update: (ticket: string) => invoke('update', { ticket }) as ReturnType<typeof packages.update>,
    };
  }
  const write = (version: string) => writeTestCindyPackage(path.join(tmp, version + '.cindy'), manifest(version));
  const file = await write('1.0.0');
  const a = await open();
  const install = async () => (await a.install((await a.inspect(file)).ticket)).ghost;
  return { a, open, install, retire: controllers.retireDocuments, file, manager, state, write, hold, resume: () => { held = false; }, reinstall, lease, choices };
}

test('only the original window can consume a selection and commit the reviewed archive once', async t => {
  const f = await fixture(t);
  const b = await f.open();
  await assert.rejects(f.a.raw(f.file));
  const inspected = await f.a.inspect(f.file);
  assert.equal(inspected.manifest.id, 'shared-tool');
  await assert.rejects(b.install(inspected.ticket));
  const revoked = await b.inspect(f.file);
  await b.navigate();
  await assert.rejects(b.install(revoked.ticket));
  const { ghost } = await f.a.install(inspected.ticket);
  assert.ok(fs.existsSync(path.join(ghost.dir, 'ghost.json')));
  assert.equal(f.manager.readApprovedInstallReceipt(installedGhostStoragePart(ghost))?.packageSha256, inspected.packageSha256);
  await assert.rejects(f.a.install(inspected.ticket));
  const next = await f.a.inspect(await f.write('2.0.0'), ghost);
  const updated = (await f.a.update(next.ticket)).ghost;
  assert.equal(updated.manifest.version, '2.0.0');
  assert.equal(f.manager.readApprovedInstallReceipt(installedGhostStoragePart(ghost))?.packageSha256, next.packageSha256);
  assert.deepEqual(f.state.prompts, [f.a.doc, f.a.doc]);
});

test('manual broker and reserved names are rejected during inspection', async t => {
  const f = await fixture(t);
  const broker = { ...manifest('1.0.0'), settingsHtml: 'settings.html',
    network: { hosts: ['accounts.example.com'], secrets: [{ key: 'account', label: 'Account', source: 'oauth',
      inject: { hosts: ['accounts.example.com'], header: 'Authorization', format: 'Bearer {value}' }, oauth: { authorizeUrl: 'https://accounts.example.com/auth',
        tokenUrl: 'https://accounts.example.com/token', clientId: 'test-id', tokenBroker: 'jira', redirectPort: 53682 } }] } };
  await writeTestCindyPackage(f.file, broker, { 'main.js': '', 'settings.html': 'Settings' });
  assert.equal('rejection' in await f.manager.inspect(f.file), false);
  await assert.rejects(f.a.inspect(f.file), /GHOST_BROKER_MANUAL_INSTALL_NOT_AUTHORIZED/);
  await writeTestCindyPackage(f.file, { ...manifest('1.0.0'), id: 'xd-publisher' });
  await assert.rejects(f.a.inspect(f.file), /GHOST_ID_RESERVED/);
});

for (const cause of ['inode', 'bytes', 'source', 'deny', 'hold', 'resumed', 'database', 'lease']) {
  test('install refuses before placement on ' + cause, async t => {
    const f = await fixture(t);
    const { ticket } = await f.a.inspect(f.file);
    f.state.before = () => {
      if (cause === 'inode') {
        fs.renameSync(f.file, f.file + '.old');
        fs.copyFileSync(f.file + '.old', f.file);
      }
      if (cause === 'bytes') fs.appendFileSync(f.file, 'changed');
      if (cause === 'source') f.choices.clear();
      if (cause === 'deny') f.state.approve = false;
      if (cause === 'hold') f.hold();
      if (cause === 'resumed') { f.hold(); f.resume(); }
      if (cause === 'database') f.reinstall();
      if (cause === 'lease') f.lease.release();
    };
    await assert.rejects(f.a.install(ticket));
    assert.deepEqual(f.state.prompts, [f.a.doc]);
    assert.equal(f.state.committed, undefined);
    assert.equal(f.manager.listReadOnly().length, 0);
  });
}

test('source replacement explicitly requires fresh consent and cancellation leaves the old receipt intact', async t => {
  const f = await fixture(t);
  const original = await f.manager.install(f.file, { namespace: 'local', trustOverride: 'cindy-official', uiCapabilityApproved: true });
  assert.ok(!('rejection' in original));
  const review = await f.a.inspect(await f.write('2.0.0'), original.ghost);
  f.state.approve = false;
  await assert.rejects(f.a.update(review.ticket));
  assert.equal(f.state.sourceChanged, true);
  assert.deepEqual(f.manager.listReadOnly()[0]?.approval, original.ghost.approval);
});

for (const cause of ['successor', 'replaced package', 'same approval new directory', 'denied', 'lost selection after backup']) {
  test('update rejects ' + cause, async t => {
    const f = await fixture(t);
    const old = await f.install();
    const next = await f.write('2.0.0');
    const review = await f.a.inspect(next, old);
    let expected = old;
    if (cause === 'successor') expected = (await f.a.update((await f.a.inspect(await f.write('3.0.0'), old)).ticket)).ghost;
    if (cause === 'denied') f.state.approve = false;
    let aborted = false;
    if (cause === 'lost selection after backup') f.state.onCheck = () => {
      if (!fs.existsSync(old.dir)) { aborted = true; f.choices.clear(); }
    };
    f.state.before = () => {
      if (cause === 'same approval new directory') {
        fs.renameSync(old.dir, old.dir + '.old');
        fs.cpSync(old.dir + '.old', old.dir, { recursive: true });
      }
      if (cause === 'replaced package') {
        fs.renameSync(next, next + '.old');
        fs.copyFileSync(next + '.old', next);
      }
    };
    await assert.rejects(f.a.update(review.ticket));
    assert.equal(aborted, cause === 'lost selection after backup');
    assert.deepEqual(f.manager.listReadOnly()[0]?.approval, expected.approval);
    assert.equal(JSON.parse(fs.readFileSync(path.join(old.dir, 'ghost.json'), 'utf8')).version, expected.manifest.version);
  });
}

for (const cause of ['hold', 'generation', 'account', 'database', 'release', 'retired', 'updated']) {
  test('post-commit reply rechecks ' + cause, async t => {
    const f = await fixture(t);
    const update = cause === 'updated';
    const review = update ? await f.a.inspect(await f.write('2.0.0'), await f.install()) : await f.a.inspect(f.file);
    if (cause === 'hold' || update) f.state.onDisk = f.hold;
    f.state.after = () => {
      if (cause === 'generation') commitVolatileAppSession('cloud', ownerId, true);
      if (cause === 'account') commitVolatileAppSession('cloud', 'other', true);
      if (cause === 'database') f.reinstall();
      if (cause === 'release') f.lease.release();
      if (cause === 'retired') f.retire();
    };
    const request = update ? f.a.update(review.ticket) : f.a.install(review.ticket);
    if (cause === 'hold' || update) assert.equal((await request).ghost.manifest.version, update ? '2.0.0' : '1.0.0');
    else await assert.rejects(request);
    if (cause === 'hold' || update) assert.throws(f.lease.assertCurrent);
    assert.ok(f.state.committed && fs.existsSync(path.join(f.state.committed.dir, 'ghost.json')));
  });
}
