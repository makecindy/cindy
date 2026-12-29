import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServer } from '../../server.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { PROVIDER_IMPORT_EXAMPLE_JSON } from '../../../../desktop/src/shared/providerImportExample.js';
import { createCredentialStore } from '../../credentials/store.mjs';
import { createHostProviderAdmin } from '../provider-admin.js';
import { createHostProviderConfig } from '../provider-config.js';
import { createProviderImportCommit, type ProviderImportPorts } from './providerImportCommit.js';

type Approval = Parameters<ProviderImportPorts['approve']>[0];
type Registration = Approval['registration'];
const builtin = JSON.stringify({ kind: 'builtin', provider: 'gemini', apiKey: 'invalid-fixture' });
const channel = 'maker:provider:import:test';
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
type Hook = () => void;

async function fixture(t: TestContext, contents = builtin) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'provider-import-')));
  const profile = join(root, 'CindyHost', resolveHostRegion());
  const importSource = join(root, 'source'), picked = join(root, 'picked');
  for (const dir of [profile, importSource, picked]) fs.mkdirSync(dir, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const state = {
    active: true, held: false, generation: 0, writes: 0, changes: 0, accept: true, fetches: 0,
    selected: undefined as Hook | undefined, approved: undefined as Hook | undefined, committed: undefined as Hook | undefined,
    onReply: undefined as Hook | undefined, wrong: undefined as Registration | undefined, seen: undefined as Registration | undefined,
    approval: undefined as Approval | undefined, replace: undefined as Partial<Approval> | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission; assert.ok(lease);
  configureAppDataDir(root); configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp(), dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  db.exec(`CREATE TABLE custom_providers(id TEXT PRIMARY KEY, name TEXT NOT NULL, runtimes TEXT DEFAULT '{}',
    auth TEXT, sort_order INTEGER DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  const file = path.join(picked, 'selection.json');
  fs.writeFileSync(file, contents);
  const store = await createCredentialStore({ userDataDir: profile, platform: 'linux',
    keyPromise: Promise.resolve(Buffer.alloc(16, 7)) } as Parameters<typeof createCredentialStore>[0]);
  const config = createHostProviderConfig({
    ownerId: 'A', profileDir: profile, openExternal: async () => assert.fail(), isProfileHeld: () => state.held,
    credentials: { ...store, write(key, value, guard) {
      store.write(key, value, guard);
      state.writes++;
      state.committed?.();
    } },
  });
  cleanup.push(() => config.close());
  const admin = createHostProviderAdmin({
    withAvailabilityPolicyMutation: (_, run) => run(), stageClearRemoteProviderAccess: () => () => true, enqueueDisableWrite: async run => run(),
    codexHostChange: () => null, hasProviderGroup: () => false, withProviderGroupMutation: run => run(),
    pruneProviderGroupBindings: async () => assert.fail(), broadcastReferenceModelPricingChanged: () => assert.fail(),
    broadcastProviderChanged() { state.changes++; },
  });
  const results: Parameters<ProviderImportPorts['settle']>[0][] = [];
  const lifetime = new AbortController();
  const api = createProviderImportCommit({
    config, admin, retired: lifetime.signal, admission: () => lease,
    scope: ctx => controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent }),
    authority: { readOwnerStamp: getActiveDataOwnerPushStamp, profileHoldGeneration: () => state.generation,
      isOwnerBoundaryPending: () => false, assertWritable: lease.assertCurrent },
    async pick(registration) {
      state.seen = registration;
      const stat = fs.lstatSync(file, { bigint: true });
      state.selected?.();
      return { registration: state.wrong ?? registration, document: registration.document, file,
        ino: String(stat.ino), dev: String(stat.dev), ctime: String(stat.ctimeNs), size: String(stat.size) };
    },
    async approve(request) {
      state.approval = request;
      await state.approved?.();
      return { ...request, ...state.replace, accepted: state.accept };
    },
    async fetchModels(spec) {
      assert.equal(spec.redirect, 'error'); assert.equal(spec.responseByteLimit, 1048576);
      state.fetches++;
      return { ok: false };
    },
    async builtinChanged() { state.changes++; },
    settle: result => results.push(result),
  });
  cleanup.push(api.close);
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { async [channel](args, ctx) {
      const [action, id, target, interrupt] = args[0] as [string, string, string?, true?];
      if (action === 'file') return id === undefined ? api.file(ctx) : api.file(ctx, id);
      if (action === 'preview') return api.preview(ctx, id, target ?? undefined);
      if (action === 'cancel') { api.cancel(ctx, id); return true; }
      const result = await api.confirm(ctx, id, target ?? undefined, interrupt);
      await state.onReply?.();
      return result;
    } },
  });
  const server = createHostServer({
    instanceId, token, events: createEventHub(), ipcRoute: route,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => !!getCurrentDbClientSnapshot(),
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument: (id: string, deliver: typeof send) => disconnect.registerDocument(id, owner, deliver),
      });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  cleanup.push(async () => {
    controllers.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  async function window() {
    const document = randomUUID();
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': 'A', 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(entry), 'content-type': 'application/json',
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
      onState: s => { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject, onEvent: () => assert.fail('Unexpected event'),
    });
    cleanup.push(stream.stop);
    await ready.promise;
    const post = async (key: string, body: object) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
        method: 'POST', headers, body: JSON.stringify({ owner, ...body }),
      });
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: { code: string } } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    return {
      call: (action: string, ...params: unknown[]) => post(channel, {
        documentTicket: opened.result, args: [[action, ...params]],
      }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: opened.result }),
    };
  }
  const a = await window();
  async function draft(target?: string) {
    const opened = await a.call('file');
    assert.equal(opened.status, 200, JSON.stringify(opened));
    assert.equal(typeof opened.result, 'string');
    const preview = await a.call('preview', opened.result, target);
    assert.equal(preview.status, 200, JSON.stringify(preview));
    return opened.result as string;
  }
  return { state, window, a, draft, config, db, file, results, lifetime, client, occupancy,
    hold() { state.held = true; state.generation++; },
    rows() { return db.prepare('SELECT id FROM custom_providers').pluck().all(); },
  };
}

test('builtin persists exactly once and consumes the draft', async t => {
  const f = await fixture(t), id = await f.draft();
  const result = await f.a.call('confirm', id);
  assert.deepEqual(result.result, { ok: true, providerId: 'gemini', authMethod: 'apiKey' }, JSON.stringify(result));
  assert.equal(f.config.hasBuiltinApiKey('gemini'), true);
  assert.equal((await f.a.call('confirm', id)).ok, false);
  assert.equal(f.state.writes, 1);
  assert.equal(f.results[0]?.outcome, 'committed');
});

test('creates then updates an approved destination using the real connection writer', async t => {
  const f = await fixture(t, PROVIDER_IMPORT_EXAMPLE_JSON);
  const result = await f.a.call('confirm', await f.draft());
  assert.equal(result.ok, true, JSON.stringify([result, f.results]));
  const [id] = f.rows() as string[];
  assert.ok(id && f.config.readKey(id, 'pi'));
  const target = (await f.config.publicViewsReadOnly()).find(v => v.name === 'Example AI')!.id;
  fs.writeFileSync(f.file, PROVIDER_IMPORT_EXAMPLE_JSON.replace('REPLACE_WITH_YOUR_API_KEY', 'fixture-replacement'));
  const next = await f.draft(target);
  f.state.accept = false;
  assert.equal((await f.a.call('confirm', next, target)).ok, false);
  f.state.accept = true; f.state.committed = f.hold;
  assert.equal((await f.a.call('confirm', next, target)).ok, true);
  assert.equal(f.config.readKey(id, 'pi'), 'fixture-replacement');
  assert.deepEqual(f.rows(), [id]);
  assert.equal(f.state.changes, 2);
});

for (const fault of ['replace', 'edit', 'link', 'window', 'path']) test('file rejects ' + fault, async t => {
  const f = await fixture(t);
  if (fault === 'window') { await (await f.window()).call('file'); f.state.wrong = f.state.seen; }
  f.state.selected = () => {
    if (fault === 'edit') fs.appendFileSync(f.file, ' ');
    if (fault === 'replace' || fault === 'link') {
      fs.renameSync(f.file, f.file + '.old');
      if (fault === 'replace') fs.writeFileSync(f.file, builtin);
      else if (process.platform === 'win32') fs.symlinkSync(path.dirname(f.file), f.file, 'junction');
      else fs.symlinkSync(f.file + '.old', f.file, 'file');
    }
  };
  assert.equal((await f.a.call('file', ...fault === 'path' ? [f.file] : [])).ok, false);
  assert.equal(f.state.writes, 0);
});

for (const fault of ['source', 'config', 'draft', 'denied', 'revision', 'target', 'document', 'closed']) test('confirm rejects ' + fault, async t => {
  const f = await fixture(t), id = await f.draft(), b = await f.window();
  if (fault === 'source') fs.appendFileSync(f.file, ' ');
  if (fault === 'config') f.db.exec("INSERT INTO custom_providers(id,name,created_at,updated_at) VALUES('added','Other',1,1)");
  if (fault === 'denied') f.state.accept = false;
  if (fault === 'revision') {
    f.state.accept = false; await f.a.call('confirm', id);
    f.state.replace = f.state.approval; f.state.accept = true;
    assert.equal((await f.a.call('preview', id)).ok, true);
  }
  if (fault === 'target') f.state.replace = { providerId: 'other' };
  if (fault === 'document') { await b.call('file'); f.state.replace = { registration: f.state.seen }; }
  if (fault === 'closed') f.lifetime.abort();
  assert.equal((await (fault === 'draft' ? b : f.a).call('confirm', id)).ok, false);
  assert.equal(f.state.writes, 0);
});

for (const phase of ['before', 'after']) for (const fault of ['hold', 'generation', 'owner', 'lease', 'db', 'retire']) {
  test(phase + ' commit ' + fault, async t => {
    const f = await fixture(t), id = await f.draft();
    const change = async () => {
      if (fault === 'hold') f.hold();
      if (fault === 'generation') f.state.generation++;
      if (fault === 'owner') commitVolatileAppSession('cloud', 'B', true);
      if (fault === 'lease') f.occupancy.release();
      if (fault === 'db') setCurrentDbClient(f.client, 'A');
      if (fault === 'retire') await f.a.retire();
    };
    if (phase === 'before') f.state.approved = change;
    else if (fault === 'retire' || fault === 'db') f.state.onReply = change;
    else f.state.committed = change;
    const result = await f.a.call('confirm', id);
    assert.equal(result.ok, phase === 'after' && ['hold', 'generation'].includes(fault));
    assert.equal(f.state.writes, phase === 'before' ? 0 : 1);
    assert.deepEqual(f.rows(), []);
  });
}

test('credential persisted before an exception is accounted for without replay', async t => {
  const f = await fixture(t), id = await f.draft();
  f.state.committed = () => { throw Error('interrupted'); };
  assert.equal((await f.a.call('confirm', id)).ok, false);
  assert.equal(f.results[0]?.outcome, 'committed');
  assert.equal((await f.a.call('confirm', id)).ok, false);
  assert.equal(f.state.writes, 1);
});

test('aborted SQLite insert compensates the staged key and cannot repeat', async t => {
  const f = await fixture(t, PROVIDER_IMPORT_EXAMPLE_JSON), id = await f.draft();
  f.db.exec("CREATE TRIGGER stop BEFORE INSERT ON custom_providers BEGIN SELECT RAISE(ABORT,'stop'); END;");
  assert.equal((await f.a.call('confirm', id)).ok, false);
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(f.results.map(item => item.outcome), ['unchanged']);
  assert.equal(f.config.readKey(f.results[0]!.providerId, 'pi'), null);
  assert.equal((await f.a.call('confirm', id)).ok, false);
  assert.equal(f.state.writes, 1);
});
