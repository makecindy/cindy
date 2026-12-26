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
import type { RequestDocumentScope } from '../../../assembly/request-document.js';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { createHostGhostManager } from '../../../plugins-installed.js';
import { createSnapshotProcess } from '../../../snapshot-process.mjs';
import { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { withMountedPluginLifecycle } from '../../../assembly/plugins-mount.js';
import { consumeGhostRecommendationPriority, readGhostRecommendationEntries } from '../../../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
import { createLogger } from '../../../../../desktop/src/main/logger.js';
import type { createHostPluginLifecycle } from '../../../assembly/plugin-lifecycle-stage5.js';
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
  const state = {
    before: undefined as (() => void) | undefined, after: undefined as (() => void) | undefined,
    onDisk: undefined as (() => void) | undefined, committed: undefined as InstalledGhost | undefined,
    warnings: [] as string[], notifications: [] as string[], prompts: [] as string[], live: true,
    services: new Set<ReturnType<typeof createHostPluginLifecycle>>(), swapped: false,
  };
  const manager = createHostGhostManager({ userDataDir: profile, ownerId,
    onChanged: ghosts => { if (ghosts.length) {
      state.notifications.push(ghosts[0]!.manifest.version);
      state.onDisk?.();
    } } });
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
  const replacement = { ...lease };
  const mount = {
    profileDir: profile, currentAdmission() { lease.assertCurrent(); return state.swapped ? replacement : lease; },
    localDbAdmission: { readOwnerStamp: owner, profileHoldGeneration: () => generation,
      isOwnerBoundaryPending: () => false, assertWritable: lease.assertCurrent },
    pluginLifecycleEnvironment: () => state.live ? { runtime, packaged: true,
      log: { info: log.info, warn(message: string) { state.warnings.push(message); } },
      seedRoots: () => [], provisionIdentity: () => null } : null,
  };
  const choices = new Map<string, { file: string; options: object }>();
  let lastDocument: RequestDocumentScope | undefined;
  const route = createHostIpcRoute({
    instanceId: 'host', entries: [entry], readOwnerStamp: owner, assertWritable: lease.assertCurrent,
    bindings: { [entry.channel]: async ([action, input], ctx) => {
      const scope = controllers.captureDocument(ctx, owner, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(scope);
      const document = action === 'wrong' ? lastDocument! : scope;
      lastDocument = scope;
      const choice = choices.get((input as { key: string }).key);
      assert.ok(choice);
      const result = await withMountedPluginLifecycle(mount, ctx, document, service => {
        state.services.add(service);
        const operate = action === 'install' ? service.install : service.update;
        return operate(choice.file, choice.options, prompt => controllers.installDocument(scope, prompt));
      });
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
              const payload = event.payload as { requestId: string };
              queueMicrotask(() => { handle?.resolve('install', payload.requestId, true); state.before?.(); });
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
      async apply(file: string, old?: InstalledGhost, wrong = false) {
        const key = randomUUID();
        const inspected = await manager.inspect(file);
        assert.ok(!('rejection' in inspected));
        const target = old && { expectedInstalledInstanceId: installedGhostStoragePart(old),
          expectedInstalledApproval: ghostInstallApprovalToken(old.approval), alwaysConfirm: true };
        choices.set(key, { file, options: { ...target, expectedPackageSha256: inspected.packageSha256 } });
        const result = await invoke(wrong ? 'wrong' : old ? 'update' : 'install', { key }) as { ghost: InstalledGhost };
        return result.ghost;
      },
    };
  }
  const write = (version: string) => writeTestCindyPackage(path.join(tmp, version + '.cindy'), manifest(version));
  const file = await write('1.0.0');
  const a = await open();
  return { a, open, retire: controllers.retireDocuments, file, manager, state, write, hold, resume: () => { held = false; },
    reinstall, lease, roster: runtime.root('plugin-usage', 'roster.json'), settings: runtime.root('ghost-recommendations.json') };
}

test('two original documents share one lifecycle and refresh the installed roster exactly once per change', async t => {
  const f = await fixture(t);
  const b = await f.open();
  fs.mkdirSync(path.dirname(f.roster), { recursive: true });
  fs.writeFileSync(f.roster, JSON.stringify({ installedAt: { prior: 73 } }));
  const old = await f.a.apply(f.file);
  const id = installedGhostStoragePart(old);
  const first = readGhostRecommendationEntries().find(item => item.id === id);
  assert.ok(first?.addedAt && first.installedAt);
  assert.ok(fs.readFileSync(f.settings, 'utf8').includes(id));
  const roster = fs.readFileSync(f.roster, 'utf8');
  assert.equal(JSON.parse(roster).installedAt.prior, 73);
  assert.ok(JSON.parse(roster).installedAt[id] > 0);
  consumeGhostRecommendationPriority(id);
  const next = await b.apply(await f.write('2.0.0'), old);
  assert.equal(next.manifest.version, '2.0.0');
  assert.equal(f.state.services.size, 1);
  assert.deepEqual(f.state.prompts, [f.a.doc, b.doc]);
  assert.deepEqual(f.state.notifications, ['1.0.0', '2.0.0']);
  assert.notDeepEqual(old.approval, next.approval);
  const current = readGhostRecommendationEntries().find(item => item.id === id);
  assert.equal(current?.addedAt, first.addedAt);
  assert.equal(current?.installedAt, undefined);
  assert.equal(fs.readFileSync(f.roster, 'utf8'), roster);
  assert.deepEqual(f.state.warnings, []);
});

for (const cause of ['roster', 'history', 'hold', 'update hold']) {
  test('durable receipt survives ' + cause, async t => {
    const f = await fixture(t);
    const old = cause === 'update hold' ? await f.a.apply(f.file) : undefined;
    if (cause === 'history') fs.mkdirSync(f.settings, { recursive: true });
    f.state.onDisk = () => {
      if (cause === 'roster') throw new Error('roster observer failed');
      if (cause.endsWith('hold')) f.hold();
    };
    const result = await f.a.apply(old ? await f.write('2.0.0') : f.file, old);
    assert.ok(result.approval.state === 'approved');
    const id = installedGhostStoragePart(result);
    assert.ok(f.manager.readApprovedInstallReceipt(id, result.approval.revision));
    assert.equal(f.state.notifications.length, old ? 2 : 1);
    const expected = cause === 'roster' ? 'roster refresh' : 'addition history';
    assert.ok(f.state.warnings.some(message => message.includes(expected)));
    if (cause === 'roster') assert.ok(readGhostRecommendationEntries().find(item => item.id === id)?.installedAt);
    if (cause === 'hold') assert.deepEqual([f.settings, f.roster].map(file => fs.existsSync(file)), [false, false]);
    if (cause.endsWith('hold')) assert.throws(f.lease.assertCurrent);
  });
}

for (const cause of ['hold', 'resumed', 'lease', 'swap', 'database', 'account', 'retire', 'runtime']) {
  test('before placement refuses ' + cause, async t => {
    const f = await fixture(t);
    f.state.before = () => {
      if (cause === 'hold') f.hold();
      if (cause === 'resumed') { f.hold(); f.resume(); }
      if (cause === 'lease') f.lease.release();
      if (cause === 'swap') f.state.swapped = true;
      if (cause === 'database') f.reinstall();
      if (cause === 'account') commitVolatileAppSession('cloud', 'other', true);
      if (cause === 'retire') f.retire();
      if (cause === 'runtime') f.state.live = false;
    };
    await assert.rejects(f.a.apply(f.file));
    assert.deepEqual(f.state.prompts, [f.a.doc]);
    assert.deepEqual(f.state.notifications, []);
    assert.equal(f.manager.listReadOnly().length, 0);
    assert.equal(fs.existsSync(f.settings), false);
  });
}

for (const cause of ['account', 'generation', 'database', 'runtime', 'retire', 'lease', 'swap']) {
  test('after commit denies delivery on ' + cause, async t => {
    const f = await fixture(t);
    f.state.after = () => {
      if (cause === 'account') commitVolatileAppSession('cloud', 'other', true);
      if (cause === 'generation') commitVolatileAppSession('cloud', ownerId, true);
      if (cause === 'database') f.reinstall();
      if (cause === 'runtime') f.state.live = false;
      if (cause === 'retire') f.retire();
      if (cause === 'lease') f.lease.release();
      if (cause === 'swap') f.state.swapped = true;
    };
    await assert.rejects(f.a.apply(f.file));
    assert.ok(f.state.committed && fs.existsSync(path.join(f.state.committed.dir, 'ghost.json')));
    assert.deepEqual(f.state.notifications, ['1.0.0']);
  });
}

for (const cause of ['database', 'lease', 'other document', 'hold']) {
  test('update keeps original approval after ' + cause, async t => {
    const f = await fixture(t);
    const b = await f.open();
    const old = await f.a.apply(f.file);
    if (cause === 'database') f.reinstall();
    if (cause === 'lease') f.state.swapped = true;
    if (cause === 'hold') f.state.before = f.hold;
    await assert.rejects(b.apply(await f.write('2.0.0'), old, cause === 'other document'));
    assert.deepEqual(f.manager.listReadOnly()[0]?.approval, old.approval);
    assert.deepEqual(f.state.notifications, ['1.0.0']);
    assert.equal(f.state.prompts.length, cause === 'hold' ? 2 : 1);
  });
}
