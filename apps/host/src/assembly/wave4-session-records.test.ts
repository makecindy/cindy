import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { COMPOSER_DRAFT_CHANGED_CHANNEL, COMPOSER_DRAFT_NEW_SESSION_KEY } from '@cindy/device-link';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { startHostEventBridge } from '../../../desktop/src/main/host-delegation.js';
import { deliverHostDocumentPush } from '../../../desktop/src/main/hostPluginPushDelivery.js';
import { recordProjectRoot } from '../../../desktop/src/main/projectDirectoryStore.js';
import { deepseekAdapter } from '../../../desktop/src/main/session-import/sources/deepseek.js';
import { geminiAdapter } from '../../../desktop/src/main/session-import/sources/gemini.js';
import type { SourceAdapter } from '../../../desktop/src/main/session-import/types.js';
import { SESSION_IMPORT_PROGRESS_CHANNEL, type ImportJobView } from '../../../desktop/src/shared/sessionImport.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { createProviderCatalog } from '../agent/providers.mjs';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { subscribeHostComposerDraftChanges } from '../agent/composer-drafts.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { wave4SessionRecords } from './wave4-session-records.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchThreeSources, batchTwoSources } from './wiring/services.js';

const entries = HOST_IPC_FAMILIES['wave4-session-records'];
const list = 'maker:composer-draft:list', mutate = 'maker:composer-draft:mutate';
const lifetime = 'internal:document-lifetime';

async function fixture(context: TestContext, sources: readonly SourceAdapter[] = [geminiAdapter]) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'session-records-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', 'global'), importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  const state = { held: false, generation: 0, leaseCurrent: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent: () => assert.ok(state.leaseCurrent),
    async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); db.db.close(); });
  const dir = ownerScopedUserDataPath();
  await mkdir(dir, { recursive: true });
  const readOwner = getActiveDataOwnerPushStamp;
  const owner = readOwner();
  const original = createHostConfirmations({ current: () => state.leaseCurrent });
  t.after(original.close);
  const authority = { readOwnerStamp: readOwner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent, profileHoldGeneration: () => state.generation };
  const instanceId = 'original-host';
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId, admission: () => occupancy.admission,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  const events = createEventHub();
  const created: string[] = [];
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const refusal = () => state.held ? 'held' : null;
  const listProviders = createProviderCatalog({
    async readProviders(connected: boolean) {
      assert.equal(connected, false);
      entered.resolve();
      await gate.promise;
      return [];
    },
    fetchModels: async () => assert.fail('offline inventory'),
    readModels: () => [], applyModels: (models: unknown[]) => assert.deepEqual(models, []),
  });
  const services = { eventHub: events, hostWriteRefusal: refusal, runtime: { owner: owner.dataOwnerId },
    currentGateway: () => null, listProviders, profileDir: profile, captureWave4: owners.capture, admission: occupancy.admission,
    taskWriteAdmission: authority, generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} }, inputQueue: { profileHoldGeneration: authority.profileHoldGeneration, profileHoldReason: refusal }, profileHolds: {}, hostLog: { warn: (message: string) => context.diagnostic(message) }, ownerBoundary: {}, interactionBroker: {} };
  const source = { current: () => state.leaseCurrent, layout, idleMaintenance: () => null, sessionCreated(id: string) { created.push(id); } };
  const third = batchThreeSources(services as never, source as never);
  third.imports.sources = sources;
  third.imports.homeDir = root;
  const start = await owners.beginStartup();
  start({ ...source, rotate: async () => assert.fail(), im: { official: () => null },
    third, second: batchTwoSources(services as never, source as never) });
  t.after(owners.retire);
  t.after(gate.resolve);
  const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
  const mismatches: unknown[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({ entries, instanceId, readOwnerStamp: readOwner,
    log: (record: { outcome: string }) => { if (record.outcome === 'result_mismatch') mismatches.push(record); },
    assertWritable: authority.assertWritable, bindings: wave4SessionRecords.bind(assembly) });
  const token = randomUUID();
  const server = createHostServer({ token, instanceId, ipcRoute: route, events, requiresNativeOwnerEvent, isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner, connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function window() {
    const doc = randomUUID(), connection = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connection, 'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = (channel: string, body: object, signal?: AbortSignal) => fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
      method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': doc, 'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]) },
      body: JSON.stringify({ ...body, owner }), signal,
    });
    assert.equal((await post(list, { args: [] })).status, 403);
    assert.equal((await route.handle({ channel: list, caller: 'device', headers, body: { args: [], owner } })).status, 403);
    for (const { channel } of entries.filter(e => e.channel.startsWith(prefix))) {
      assert.equal((await post(channel, { args: [] })).status, 403);
      assert.equal((await route.handle({ channel, caller: 'device', headers, body: { args: [], owner } })).status, 403);
    }
    const completed = Promise.withResolvers<ImportJobView>();
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject,
      onEvent(event) {
        if (event.channel === SESSION_IMPORT_PROGRESS_CHANNEL && event.payload.status !== 'running') {
          try { assert.deepEqual(event.ownerStamp, owner); completed.resolve(event.payload); }
          catch (error) { completed.reject(error); }
        }
      }, onState(s) { if (s.status === 'connected') ready.resolve(); } });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    return { ticket, post, completed: completed.promise, call: (channel: string, args: unknown[], signal?: AbortSignal) =>
      post(channel, { args, documentTicket: ticket }, signal),
      retire: () => post(lifetime, { operation: 'retire', ticket }) };
  }
  async function replay(stamp: typeof owner, native = true) {
    const seen: unknown[] = [];
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      open: (query, signal) => fetch(url + '/events' + query + '&since=0&runtime=' + events.replay({}).runtime, {
        headers: { authorization: 'Bearer ' + token, ...(native ? { 'x-cindy-host-instance': instanceId } : {}),
          'x-cindy-host-owner': stamp.dataOwnerId!, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration) }, signal,
      }),
      onEvent(event) { seen.push(event); }, onError: ready.reject,
      onState(s) { if (s.status === 'connected') ready.resolve(); },
    });
    try { await ready.promise; return seen; } finally { stream.stop(); }
  }
  return { t, state, window, replay, events, connection: { baseUrl: url, token, instanceId, owner: readOwner },
    gate, entered, created, root, raw: db.db, client, release: occupancy.release,
    grant: async (dir: string) => recordProjectRoot(await captureProjectRoot(dir), authority.assertWritable),
    hold() { state.held = true; state.generation++; }, file: path.join(dir, 'composer-drafts.json') };
}

const edit = (text: string) => ({ op: 'setText', sessionKey: 'test-session', text, baseRevision: 0, updatedAt: Date.now() });

test('open documents receive a committed new draft once and only its owner generation can replay it', { timeout: 30_000 }, async context => {
  const f = await fixture(context);
  const a = await f.window(), b = await f.window();
  const owner = getActiveDataOwnerPushStamp();
  const ready = Promise.withResolvers<void>();
  const received: unknown[][] = [];
  const windows = [a, b].map(document => ({ webContents: {
    send(...args: unknown[]) { received.push([document.ticket, ...args]); },
  } }));
  let delivered = Promise.withResolvers<void>();
  const broadcasts: unknown[] = [];
  f.t.after(startHostEventBridge({
    ...f.connection, broadcast: event => broadcasts.push(event), onError: ready.reject,
    onConnectionState(state) { if (state.status === 'connected') ready.resolve(); },
    onPluginPush(channel, payload, stamp) {
      deliverHostDocumentPush(channel, payload, stamp, windows, () => true, getActiveDataOwnerPushStamp);
      delivered.resolve();
    },
  }));
  await ready.promise;
  const mutation = { ...edit('first'), sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY };
  const saved = await result(a.call(mutate, [mutation]));
  assert.equal(saved.applied, true);
  const changes = f.events.getEventsSince(0);
  assert.equal(changes.length, 1);
  assert.partialDeepStrictEqual(changes[0], { type: 'plugin_push', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
    ownerStamp: owner, payload: { op: 'setText', sessionKey: mutation.sessionKey, revision: saved.revision, draft: saved.draft } });
  await delivered.promise;
  assert.deepEqual(received, [a, b].map(doc => [doc.ticket, COMPOSER_DRAFT_CHANGED_CHANNEL, changes[0].payload, owner]));
  assert.deepEqual(await f.replay(owner), changes);
  assert.deepEqual(await f.replay(owner, false), []);
  assert.deepEqual(await f.replay({ ...owner, dataOwnerId: 'other' }), []);
  assert.deepEqual(await f.replay({ ...owner, ownerGeneration: owner.ownerGeneration + 1 }), []);
  delivered = Promise.withResolvers<void>();
  const second = await result(b.call(mutate, [{ ...mutation, baseRevision: saved.revision, text: saved.draft.text + ' second' }]));
  await delivered.promise;
  assert.equal(received.length, 4);
  assert.partialDeepStrictEqual(received[2], [a.ticket, COMPOSER_DRAFT_CHANGED_CHANNEL, { draft: second.draft }, owner]);
  assert.deepEqual(broadcasts, []);
  const c = await f.window();
  assert.equal(second.draft.text, 'first second');
  assert.deepEqual((await result(c.call(list, []))).drafts, [second.draft]);
  commitVolatileAppSession('cloud', 'successor', true);
  assert.deepEqual(await f.replay(owner), []);
});

test('two authenticated windows share committed drafts across hold and reject retired writers', async context => {
  const f = await fixture(context);
  const a = await f.window(), b = await f.window();
  const mutation = edit('saved draft');
  const changes: string[] = [];
  const stop = subscribeHostComposerDraftChanges(e => { changes.push(e.op); f.state.held = true; f.state.generation++; });
  f.t.after(stop);
  assert.equal((await b.post(mutate, { args: [mutation], documentTicket: a.ticket })).status, 403);
  f.state.held = true;
  assert.notEqual((await a.call(mutate, [mutation])).status, 200);
  await assert.rejects(readFile(f.file), { code: 'ENOENT' });
  f.state.held = false;
  const committed = await a.call(mutate, [mutation]);
  assert.equal(committed.status, 200, await committed.text());
  assert.equal(f.state.held, true);
  assert.match(await readFile(f.file, 'utf8'), /saved draft/);
  f.state.held = false;
  const read = await b.call(list, []);
  assert.equal(read.status, 200);
  assert.match(await read.text(), /saved draft/);
  assert.equal((await a.retire()).status, 200);
  assert.notEqual((await a.call(mutate, [edit('retired')])).status, 200);
  assert.deepEqual(changes, ['setText']);
  f.state.leaseCurrent = false;
  assert.notEqual((await b.call(list, [])).status, 200);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(trace.first.some(ms => ms > 0));
    context.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
  }
});

test('aborted draft delivery keeps the single committed revision and rejects the previous account ticket', async context => {
  const f = await fixture(context);
  const a = await f.window();
  const ctrl = new AbortController();
  let writes = 0;
  const stop = subscribeHostComposerDraftChanges(() => { writes++; ctrl.abort(); });
  f.t.after(stop);
  const mutation = edit('committed before disconnect');
  await assert.rejects(a.call(mutate, [mutation], ctrl.signal), { name: 'AbortError' });
  assert.equal(writes, 1);
  assert.match(await readFile(f.file, 'utf8'), /committed before disconnect/);
  assert.equal((await a.call(mutate, [mutation])).status, 200);
  assert.equal(writes, 1);
  commitVolatileAppSession('cloud', 'successor', true);
  assert.notEqual((await a.call(list, [])).status, 200);
  commitVolatileAppSession('cloud', 'fixture', true);
  assert.notEqual((await a.call(list, [])).status, 200);
});

const prefix = 'local-db:session-import:';
const timeout = 30_000;

async function result(pending: Promise<Response>) {
  const response = await pending;
  const body = await response.text();
  assert.equal(response.status, 200, body);
  return JSON.parse(body).result;
}

async function imported(context: TestContext) {
  const f = await fixture(context);
  const a = await f.window(), b = await f.window();
  const project = path.join(f.root, 'workspace');
  const dir = path.join(f.root, '.gemini', 'tmp', 'example', 'chats');
  await mkdir(project);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, '..', '.project_root'), project);
  await writeFile(path.join(dir, 'session-first.json'), JSON.stringify({
    sessionId: 'first', messages: [{ id: 'q', type: 'user', content: 'Hello' }],
  }));
  const payload = { keys: ['gemini:first'] };
  const count = () => f.raw.prepare('SELECT count(*) FROM session_imports').pluck().get();
  return { ...f, a, b, payload, count };
}

test('scan and start import a real transcript once and status reconciles its terminal receipt', { timeout }, async t => {
  const { a, b, payload, count, gate, created, raw } = await imported(t);
  const scan = await result(a.call(prefix + 'scan', [{ force: true }]));
  assert.deepEqual(scan.sourceErrors, []);
  assert.equal(scan.candidates.length, 1);
  assert.equal(scan.candidates[0].key, payload.keys[0]);
  assert.equal(scan.candidates[0].missingDir, false);
  assert.equal(await result(a.call(prefix + 'status', [])), null);
  assert.equal((await b.post(prefix + 'start', { args: [payload], documentTicket: a.ticket })).status, 403);
  const { requestId } = await result(a.call(prefix + 'start', [payload]));
  gate.resolve();
  const terminal = await a.completed;
  assert.equal(terminal.requestId, requestId);
  assert.equal(terminal.status, 'done');
  assert.equal(terminal.items[0].messagesWritten, 1);
  assert.deepEqual(await result(b.call(prefix + 'status', [{ requestId }])), terminal);
  assert.deepEqual(await result(a.call(prefix + 'status', [])), terminal);
  assert.equal(await result(a.call(prefix + 'cancel', [{ requestId }])), false);
  assert.deepEqual(created, [terminal.items[0].sessionId]);
  assert.equal(count(), 1);
  const rows = raw.prepare("SELECT content FROM messages WHERE session_id=? AND role='user'").pluck().all(created[0]);
  assert.equal(rows.length, 1);
  assert.match(String(rows[0]), /Hello/);
});

test('cancel only accepts the starting document while an import is in flight', { timeout }, async t => {
  const { a, b, payload, count, gate, entered } = await imported(t);
  const { requestId } = await result(a.call(prefix + 'start', [payload]));
  await entered.promise;
  assert.notEqual((await b.call(prefix + 'cancel', [{ requestId }])).status, 200);
  assert.equal((await result(b.call(prefix + 'status', [{ requestId }]))).status, 'running');
  assert.equal(await result(a.call(prefix + 'cancel', [{ requestId }])), true);
  gate.resolve();
  const terminal = await a.completed;
  assert.equal(terminal.status, 'cancelled');
  assert.deepEqual(await result(a.call(prefix + 'status', [{ requestId }])), terminal);
  assert.equal(count(), 0);
});

async function relocation(context: TestContext) {
  const f = await fixture(context);
  const a = await f.window();
  const sessionId = randomUUID(), workingDir = path.join(f.root, 'project');
  await mkdir(workingDir);
  f.raw.prepare("INSERT INTO sessions (id,working_dir,created_at,updated_at) VALUES (?,'old',1,1)").run(sessionId);
  f.raw.prepare(`INSERT INTO session_imports (session_id,source,source_session_id,mode,status,imported_at,updated_at)
    VALUES (?, 'gemini', 'first', 'handoff', 'action',1,1)`).run(sessionId);
  const read = () => f.raw.prepare('SELECT working_dir FROM sessions WHERE id=?').pluck().get(sessionId);
  const move = (signal?: AbortSignal) => a.call(prefix + 'relocate', [{ sessionId, workingDir }], signal);
  const hooks = { before: undefined as undefined | (() => Promise<void> | void), after: undefined as undefined | (() => void), writes: 0 };
  const tx = f.client.tx.bind(f.client);
  f.client.tx = (async (name: string, args: unknown, transfers?: unknown[], check?: () => void) => {
    if (name === 'sessionImport.execute') await hooks.before?.();
    const receipt = await tx(name, args, transfers, check);
    if (name === 'sessionImport.execute') { hooks.writes++; hooks.after?.(); }
    return receipt;
  }) as typeof f.client.tx;
  return { ...f, a, workingDir, read, move, hooks };
}

test('relocate requires an approved directory and delivers the committed change across hold', { timeout }, async t => {
  const f = await relocation(t);
  assert.notEqual((await f.move()).status, 200);
  assert.equal(f.read(), 'old');
  await f.grant(f.workingDir);
  f.hooks.after = f.hold;
  assert.deepEqual(await result(f.move()), { ok: true });
  assert.equal(f.state.held, true);
  assert.equal(f.read(), normalizeWorkingDirForStorage(f.workingDir));
  assert.equal(f.hooks.writes, 1);
});

for (const reason of ['hold', 'replacement', 'symlink', 'navigation'] as const) {
  test('relocate writes nothing when the last SQLite check observes ' + reason, { timeout }, async t => {
    const f = await relocation(t);
    await f.grant(f.workingDir);
    let checked = false;
    f.hooks.before = async () => {
      if (reason === 'hold') f.hold();
      else if (reason === 'navigation') assert.equal((await f.a.retire()).status, 200);
      else {
        const old = f.workingDir + '-old';
        await rename(f.workingDir, old);
        if (reason === 'symlink') await symlink(old, f.workingDir, 'junction');
        else await mkdir(f.workingDir);
      }
      checked = true;
    };
    assert.notEqual((await f.move()).status, 200);
    assert.ok(checked);
    assert.equal(f.read(), 'old');
    assert.equal(f.hooks.writes, 0);
  });
}

for (const reason of ['release', 'account', 'generation', 'abort'] as const) {
  test('relocate refuses late delivery without repeating the transaction after ' + reason, { timeout }, async t => {
    const f = await relocation(t);
    await f.grant(f.workingDir);
    const ctrl = new AbortController();
    f.hooks.after = () => {
      if (reason === 'release') f.release();
      if (reason === 'account') commitVolatileAppSession('cloud', 'successor', true);
      if (reason === 'generation') commitVolatileAppSession('cloud', 'fixture', true);
      if (reason === 'abort') ctrl.abort();
    };
    if (reason === 'abort') await assert.rejects(f.move(ctrl.signal), { name: 'AbortError' });
    else assert.notEqual((await f.move()).status, 200);
    assert.equal(f.read(), normalizeWorkingDirForStorage(f.workingDir));
    assert.equal(f.hooks.writes, 1);
  });
}

test('mounted session import reads authorized source images and safely skips unauthorized or missing images', { timeout }, async t => {
  const f = await fixture(t, [deepseekAdapter]);
  const a = await f.window();
  const prevDsh = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(f.root, '.dsh');
  f.t.after(() => { if (prevDsh === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDsh; });
  const project = path.join(f.root, 'authorized-repo');
  const outside = path.join(f.root, 'unregistered-dir');
  await mkdir(project);
  await mkdir(outside);
  await f.grant(project);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6g2AAAAAASUVORK5CYII=', 'base64');
  const allowed = path.join(project, 'allowed.png');
  const secret = path.join(outside, 'secret.png');
  const missing = path.join(project, 'missing.png');
  await writeFile(allowed, png);
  await writeFile(secret, png);
  const sessionDir = path.join(process.env.DSH_HOME, 'sessions', 'ipc-mix');
  await mkdir(sessionDir, { recursive: true });
  await writeFile(path.join(sessionDir, 'session.jsonl'), [
    { type: 'session', id: 'ipc-mix', cwd: project, version: 1, createdAt: 1000 },
    {
      type: 'user/message', seq: 1, time: 1100,
      data: {
        content: [
          { type: 'text', text: 'IPC mixed message' },
          { type: 'image', attachment: { path: allowed, mimeType: 'image/png' } },
          { type: 'image', attachment: { path: secret, mimeType: 'image/png' } },
          { type: 'image', attachment: { path: missing, mimeType: 'image/png' } },
        ],
      },
    },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  const { requestId } = await result(a.call(prefix + 'start', [{ keys: ['deepseek:ipc-mix'] }]));
  f.gate.resolve();
  const terminal = await a.completed;
  assert.equal(terminal.requestId, requestId);
  assert.equal(terminal.status, 'done');
  assert.equal(terminal.items[0].status, 'ready');
  const rows = f.raw.prepare("SELECT content FROM messages WHERE session_id=? AND role='user'").pluck().all(f.created[0]);
  assert.equal(rows.length, 1);
  const content = JSON.parse(String(rows[0]));
  assert.equal(content.text, 'IPC mixed message');
  assert.equal(content.images.length, 1);
});
