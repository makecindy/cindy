import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Maker, Session, type Logger } from '@cindy/maker-core';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { persistSessionFieldsWith } from '../../../desktop/src/main/localDb/sessionFieldPersistence.js';
import { recordClientDirectorySelection, takeClientDirectorySelections } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostSessionReader } from '../agent/companion-assembly.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import { wave4SessionToolsAssembly } from './wave4-session-tools.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchThreeSources, batchTwoSources } from './wiring/services.js';

const tree = 'maker:get-session-tree', preview = 'maker:rewind:preview', writable = 'maker:set-writable-dirs';
const entries = HOST_IPC_FAMILIES['wave4-session-tools'].filter(e => e.channel === tree || e.channel === preview || e.channel === writable);
const lifetime = 'internal:document-lifetime';
const shape = { roots: [], leafId: 'leaf', activePathIds: ['leaf'] };
const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
const timeout = 30_000;

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'session-history-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', 'global'), importSource = path.join(root, 'source'), repo = path.join(root, 'repo');
  for (const dir of [profile, importSource, repo]) fs.mkdirSync(dir, { recursive: true });
  const state = { held: false, generation: 0, starts: 0, reads: 0, windows: 0,
    onStart: async () => {}, onRead: async () => {} };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() {},
    async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); db.db.close(); });
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true });
  const rows = drizzle(db.db);
  rows.insert(sessions).values(['source', 'other'].map(id => ({ id, title: id, workingDir: repo, agentKind: 'pi', sdkSessionId: id + '-native',
    model: 'fixture-model', providerId: 'fixture-provider', status: 'active' as const, source: 'desktop' as const, createdAt: 1, updatedAt: 1 }))).run();
  rows.insert(messages).values([
    { id: 'q', clientId: 'q', sessionId: 'source', role: 'user', content: '"question"', createdAt: 1 },
    { id: 'a', clientId: 'reply', sessionId: 'source', role: 'assistant', content: '"answer"', createdAt: 2 },
  ]).run();
  const history = () => db.db.prepare('SELECT id, client_id, rewind_at, content FROM messages ORDER BY id').all();
  const created: Session[] = [];
  const maker = new (class extends Maker {
    override async createSession(...[opts, , observer]: Parameters<Maker['createSession']>) {
      assert.ok(opts.id === 'source' || opts.id === 'other');
      assert.deepEqual([opts.agentKind, opts.workingDir, opts.resumeSessionId], ['pi', repo, opts.id + '-native']);
      observer?.assertStartCurrent();
      state.starts++;
      const session = makeSession(opts.id);
      created.push(session);
      this.activeSessions.set(session.id, session);
      observer?.onCreated?.(session);
      await state.onStart();
      return session;
    }
  })({ agents: {}, logger } as ConstructorParameters<typeof Maker>[0]);
  const makeSession = (id: string) => {
    let ended = (_: IteratorResult<never>) => {};
    const session: Session = new Session({
      id, agentKind: 'pi', workDir: repo, logger, turnStallMs: 0,
      capabilities: { sessionTree: { supported: true } } as Session['capabilities'],
      handle: {
        id: id + '-native',
        setInteractionResolver() {},
        events: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(resolve => { ended = resolve; }) }) }),
        async getSessionTree() {
          state.reads++;
          await state.onRead();
          return shape;
        },
        async close() {
          ended({ done: true, value: undefined });
          if (maker.getSession(id) === session) Reflect.get(maker, 'activeSessions').delete(id);
        },
      } as unknown as ConstructorParameters<typeof Session>[0]['handle'],
    });
    t.after(() => session.close());
    return session;
  };
  const readOwner = getActiveDataOwnerPushStamp;
  const events = createEventHub();
  const readSession = createHostSessionReader(() => false);
  const refusal = () => state.held ? 'held' : null;
  const authority = { readOwnerStamp: readOwner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent, profileHoldGeneration: () => state.generation };
  const queue = createInputQueue({ getOwner: getCurrentDbClientSnapshot, getMaker: () => maker, readSession, hub: events,
    admitLocalRoute: async () => {}, readOwnerStamp: readOwner });
  t.after(() => queue.dispose());
  Object.assign(queue, { profileHoldGeneration: authority.profileHoldGeneration, profileHoldReason: refusal });
  const original = createHostConfirmations({ current: () => true });
  t.after(original.close);
  const instanceId = 'original-host';
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId, admission: () => occupancy.admission,
    heldReason: refusal, maker: () => null, orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  const graph = { maker, contextRecovery: { async resolveHandoffWindow() { state.windows++; return 200_000; } } };
  const services = { eventHub: events, hostWriteRefusal: refusal, runtime: { owner: 'fixture' }, currentGateway: () => null,
    listProviders: async () => ({ providers: [] }), profileDir: profile, captureWave4: owners.capture, admission: occupancy.admission,
    taskWriteAdmission: authority, generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} }, inputQueue: queue, agentGraph: graph, profileHolds: {},
    hostLog: { warn: (message: string) => context.diagnostic(message) }, ownerBoundary: {}, interactionBroker: {} };
  const members = { getMaker: () => maker, getOrca: () => null, profileHoldReason: refusal,
    persistSessionFields: (id: string, patch: Record<string, unknown>, beforeDirectoryCommit?: () => void) => persistSessionFieldsWith({
      captureOwnerScope: () => null, isOwnerScopeCurrent: () => readOwner().dataOwnerId === 'fixture',
      broadcastSessionPatched() {}, applyContextWindowBudget: () => undefined,
    }, id, patch, { beforeDirectoryCommit }) };
  const source = { current: () => true, layout, idleMaintenance: () => null, sessionCreated() {}, members };
  const mount = async () => (await owners.beginStartup())({ ...source, rotate: async () => assert.fail(), im: { official: () => null },
    third: batchThreeSources(services as never, source as never), second: batchTwoSources(services as never, source as never) });
  await mount();
  t.after(owners.retire);
  const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
  const all = wave4SessionToolsAssembly.bind(assembly);
  const mismatches: unknown[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({ entries, instanceId, readOwnerStamp: readOwner,
    log: (record: { outcome: string }) => { if (record.outcome === 'result_mismatch') mismatches.push(record); },
    assertWritable: authority.assertWritable, bindings: { [tree]: all[tree], [preview]: all[preview], [writable]: all[writable] } });
  const token = randomUUID();
  const server = createHostServer({ token, instanceId, ipcRoute: route, events, requiresNativeOwnerEvent, isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner, connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, readOwner(), deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function window() {
    const owner = readOwner(), doc = randomUUID(), connection = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connection, 'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = (channel: string, body: object) => fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
      method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': doc, 'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]) },
      body: JSON.stringify({ ...body, owner }),
    });
    for (const { channel } of entries) {
      assert.equal((await post(channel, { args: ['source', 'q'] })).status, 403);
      assert.equal((await route.handle({ channel, caller: 'device', headers, body: { args: ['source', 'q'], owner } })).status, 403);
    }
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true, onEvent() {},
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject,
      onState(s) { if (s.status === 'connected') ready.resolve(); } });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    return { ticket, post, call: (channel: string, args: unknown[]) => post(channel, { args, documentTicket: ticket }),
      retire: () => post(lifetime, { operation: 'retire', ticket }),
      async pick(sessionId: string, dir: string) {
        const scope = { instance: instanceId, document: doc, sessionId, owner }, signal = new AbortController().signal;
        await recordClientDirectorySelection(scope, signal, dir);
        return takeClientDirectorySelections(scope, signal, [dir]);
      },
      grant: (dirs: string[], writableSelections: unknown[] = [], sessionId = 'source') =>
        post(writable, { args: [sessionId, dirs], documentTicket: ticket, writableSelections }) };
  }
  const granted = (id = 'source') => JSON.parse(db.db.prepare('SELECT writable_dirs FROM sessions WHERE id=?').pluck().get(id) as string);
  return { t, state, window, mount, maker, created, repo, root, history, queue, granted,
    live: () => maker.getSession('source'), hold() { state.held = true; state.generation++; } };
}

async function result(pending: Promise<Response>) {
  const response = await pending;
  const body = await response.text();
  assert.equal(response.status, 200, body);
  return JSON.parse(body).result;
}

function commitChange(repo: string) {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(repo, 'sample.txt'), 'initial\n');
  git('add', 'sample.txt');
  git('commit', '-qm', 'initial');
}

test('two original windows share one cold restore, borrowed tickets and holds read nothing', { timeout }, async context => {
  const f = await fixture(context);
  const a = await f.window(), b = await f.window();
  assert.equal((await b.post(tree, { args: ['source'], documentTicket: a.ticket })).status, 403);
  f.hold();
  assert.notEqual((await a.call(tree, ['source'])).status, 200);
  assert.deepEqual([f.state.starts, f.state.reads], [0, 0]);
  f.state.held = false;
  assert.deepEqual(await result(a.call(tree, ['source'])), shape);
  const restored = f.live();
  assert.ok(restored);
  assert.deepEqual(await result(b.call(tree, ['source'])), shape);
  assert.deepEqual([f.state.starts, f.state.reads], [1, 2]);
  assert.equal(f.live(), restored);
  commitChange(f.repo);
  const before = f.history();
  assert.equal((await result(b.call(preview, ['source', 'q']))).canRewind, true);
  assert.deepEqual(f.history(), before);
  assert.equal(f.live(), restored);
  assert.equal((await a.retire()).status, 200);
  assert.notEqual((await a.call(tree, ['source'])).status, 200);
  assert.deepEqual(await result(b.call(tree, ['source'])), shape);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] };
    assert.ok(trace.first.some(ms => ms > 0));
    context.diagnostic('slow fs seed=' + trace.seed + ' max observed ms=' + Math.max(...trace.first));
  }
});

for (const channel of [tree, preview]) {
  for (const cut of ['none', 'retire', 'account'] as const) {
    test(`same document ${cut === 'none' ? 'keeps' : 'rejects'} a pending ${channel} after a second history call finishes (${cut})`,
      { timeout }, async context => {
        const f = await fixture(context);
        if (channel === preview) commitChange(f.repo);
        const a = await f.window();
        const before = f.history();
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        f.state.onStart = async () => {
          f.state.onStart = async () => {};
          started.resolve();
          await release.promise;
        };
        const first = a.call(channel, channel === tree ? ['source'] : ['source', 'q']);
        try {
          await started.promise;
          assert.deepEqual(await result(a.call(tree, ['other'])), shape);
          if (cut === 'retire') assert.equal((await a.retire()).status, 200);
          if (cut === 'account') commitVolatileAppSession('cloud', 'successor', true);
        } finally {
          release.resolve();
        }
        if (cut === 'none') {
          const reply = await result(first);
          if (channel === tree) assert.deepEqual(reply, shape);
          else assert.equal(reply.canRewind, true);
        } else {
          assert.notEqual((await first).status, 200);
          assert.equal(f.live(), undefined);
        }
        assert.equal(f.state.starts, 2);
        assert.deepEqual(f.history(), before);
        if (cut === 'account') commitVolatileAppSession('cloud', 'fixture', true);
      });
  }
}

test('a cold preview closes only its own runtime and never rewrites the task history', { timeout }, async context => {
  const f = await fixture(context);
  const a = await f.window();
  commitChange(f.repo);
  const before = f.history();
  assert.equal((await result(a.call(preview, ['source', 'q']))).canRewind, true);
  assert.deepEqual([f.state.starts, f.live(), f.created[0]?.getStatus()], [1, undefined, 'closed']);
  assert.deepEqual([f.history(), f.state.windows], [before, 0]);
});

for (const cut of ['hold', 'account', 'generation', 'retire'] as const) {
  for (const channel of [tree, preview]) {
    test(channel + ' interrupted by ' + cut + ' mid-restore closes its own runtime and the restored account reads again',
      { timeout }, async context => {
        const f = await fixture(context);
        if (channel === preview) commitChange(f.repo);
        const a = await f.window();
        const args = channel === tree ? ['source'] : ['source', 'q'];
        const before = f.history();
        f.state.onStart = async () => {
          f.state.onStart = async () => {};
          if (cut === 'hold') f.hold();
          if (cut === 'account') commitVolatileAppSession('cloud', 'successor', true);
          if (cut === 'generation') commitVolatileAppSession('cloud', 'fixture', true);
          if (cut === 'retire') assert.equal((await a.retire()).status, 200);
        };
        assert.notEqual((await a.call(channel, args)).status, 200);
        assert.deepEqual([f.state.starts, f.state.reads, f.live(), f.created[0]?.getStatus()], [1, 0, undefined, 'closed']);
        assert.deepEqual(f.history(), before);
        if (cut === 'hold') f.state.held = false;
        if (cut === 'account') {
          assert.notEqual((await a.call(channel, args)).status, 200);
          commitVolatileAppSession('cloud', 'fixture', true);
        }
        if (cut !== 'hold') assert.notEqual((await a.call(channel, args)).status, 200);
        assert.equal(f.state.starts, 1);
        if (cut === 'account' || cut === 'generation') await f.mount();
        const next = cut === 'hold' ? a : await f.window();
        await result(next.call(channel, args));
        assert.equal(f.state.starts, 2);
        assert.equal(!!f.live(), channel === tree);
        assert.deepEqual(f.history(), before);
      });
  }
}

test('writable directories accept only the original window\'s own picker receipt for that task and account, never while held', { timeout }, async context => {
  const f = await fixture(context);
  const a = await f.window(), b = await f.window();
  const [one, two] = ['one', 'two'].map(name => {
    const dir = path.join(f.root, 'writable-' + name);
    fs.mkdirSync(dir);
    return fs.realpathSync.native(dir);
  });
  assert.deepEqual(await result(a.grant([one], await a.pick('source', one))), [one]);
  assert.deepEqual(f.granted(), [one]);
  assert.deepEqual(await result(a.grant([one])), [one]);
  for (const forged of [[], await b.pick('source', two), await a.pick('other', two)]) {
    assert.notEqual((await a.grant([one, two], forged)).status, 200);
  }
  assert.notEqual((await a.grant([two], await a.pick('source', two), 'other')).status, 200);
  assert.notEqual((await b.post(writable, { args: ['source', [one, two]], documentTicket: a.ticket,
    writableSelections: await a.pick('source', two) })).status, 200);
  assert.deepEqual([f.granted(), f.granted('other')], [[one], []]);
  const receipt = await a.pick('source', two);
  f.hold();
  assert.notEqual((await a.grant([one, two], receipt)).status, 200);
  assert.deepEqual(f.granted(), [one]);
  f.state.held = false;
  assert.notEqual((await a.grant([one, two])).status, 200);
  const stale = await a.pick('source', two);
  commitVolatileAppSession('cloud', 'fixture', true);
  assert.notEqual((await a.grant([one, two], stale)).status, 200);
  assert.deepEqual(f.granted(), [one]);
  await f.mount();
  const next = await f.window();
  assert.deepEqual(await result(next.grant([one, two], await next.pick('source', two))), [one, two]);
  assert.deepEqual(f.granted(), [one, two]);
  assert.deepEqual(await result(next.grant([])), []);
  assert.deepEqual([f.granted(), f.state.starts], [[], 0]);
});
