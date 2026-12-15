import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../../../desktop/src/main/appSessionState.js';
import { createPluginWindowReplies, resolvePluginWindowReply } from '../../../../../desktop/src/main/cindy-brain/pluginWindowRepliesCore.js';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import type { DocumentRegistration } from '../../../assembly/request-document.js';
import { createHostConfirmations } from '../../../host-confirmations.js';
import { createHostDocumentRegistry, getHostDocumentLifetime } from '../../../ipc/document-lifetime.js';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { createPluginOriginSource, type PluginOriginPorts, type PluginOriginRequest } from './origin.js';

const prompt = { ghostId: 'demo', ghostName: 'Demo', body: 'Allow?', danger: false, cancelText: null, confirmText: null };
type WindowView = NonNullable<ReturnType<NonNullable<PluginOriginPorts['windowForRegistration']>>>;
const unexpected = (): never => assert.fail('unexpected window operation');

async function openProfile() {
  const dir = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'plugin-origin-'));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = join(dir, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const layout = hostRuntimeLayout();
  const state = { held: false };
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() { assert.ok(fs.existsSync(source)); },
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [],
      telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => state.held);
  const lease = occupancy.admission!;
  const ownerId = 'member';
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
  configureAppDataDir(dir);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const replaceDb = () => setCurrentDbClient(db, ownerId);
  replaceDb();
  async function close() {
    clearCurrentDbClient(db);
    await db.dispose();
    opened.db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { close, db: opened.db, profile, lease, state, replaceDb, release: occupancy.release };
}

let host: Awaited<ReturnType<typeof openProfile>>;
before(async () => { host = await openProfile(); });
after(async () => { await host?.close(); });

function fixture(t: TestContext, legacy = false) {
  const { lease, profile, db } = host;
  const owner = { ...getActiveDataOwnerPushStamp() };
  const state = { owner: { ...owner }, boundary: false, held: false, generation: 1, allowed: true,
    instance: 'local-host', attached: true, active: true, writable: true };
  const documents = createHostDocumentRegistry();
  const confirmations = createHostConfirmations({ current: () => state.active });
  const windows = new WeakMap<DocumentRegistration, WindowView>();
  const selected = legacy ? { profile, assertCurrent: lease.assertCurrent } : lease;
  const scopes = new WeakMap<HostIpcHandlerContext, NonNullable<ReturnType<PluginOriginPorts['scope']>>>();
  const ports: PluginOriginPorts = {
    profileDir: profile, get instanceId() { return state.instance; },
    admission: () => selected, readOwnerStamp: () => state.owner, isOwnerBoundaryPending: () => state.boundary,
    profileHoldGeneration: () => state.generation, isHeldForDesktop: () => state.held,
    scope: req => scopes.get(req) ?? null,
    targetedConfirmations: () => state.active && !state.held ? confirmations : null,
    windowForRegistration: registration => windows.get(registration) ?? null,
  };
  const capture = createPluginOriginSource(ports);
  t.after(() => { host.state.held = false; confirmations.close(); });
  const id = randomUUID();
  const write = db.prepare('INSERT INTO sessions(id,created_at,updated_at) VALUES (?,1,1)');
  const read = db.prepare('SELECT id FROM sessions WHERE id=?');
  const commit = db.transaction((origin: PluginOriginRequest) => {
    origin.assertBeforeCommit();
    write.run(id);
  });
  function connect(document: string) {
    const streamLife = new AbortController();
    const stream = { id: randomUUID(), signal: streamLife.signal };
    const scope = { document, instance: state.instance, stream, owner };
    const ticket = documents.control(scope, 'open', Date.now(), undefined, undefined);
    const frame = documents.authenticated(stream.id, document, owner, () => state.allowed)!;
    const disconnect = confirmations.connect('renderer', unexpected);
    const events: string[] = [];
    const connection = disconnect.registerDocument(document, owner, event => {
      events.push((event.payload as { requestId: string }).requestId);
      return true;
    })!;
    frame.signal.addEventListener('abort', connection.retire, { once: true });
    t.after(() => { streamLife.abort(); disconnect(); });
    const forms: unknown[] = [];
    const target: WindowView['target'] = { document: frame, replies: createPluginWindowReplies(),
      picker: unexpected, forge: unexpected, form(_id, answer) { forms.push(answer); return true; } };

    function request() {
      const pending = new AbortController();
      const checks: Array<() => boolean> = [], done: Array<() => void> = [];
      const req: HostIpcHandlerContext = {
        caller: 'local', nativeHostInstance: scope.instance, owner, callerDocument: document, signal: pending.signal,
        assertCallerAuthorized: () => { frame.assertCurrent(); getHostDocumentLifetime(req).throwIfAborted(); },
        registerReplyCheck: check => checks.push(check), onReplyFinished: finish => done.push(finish),
      };
      documents.bind(req, scope, ticket, () => state.allowed, false, []);
      assert.ok(connection.bindAuthenticatedRequest(req));
      const grant = confirmations.captureDocument(req, () => owner, { assertCurrent: lease.assertDeliveryCurrent })!;
      const { registration } = grant;
      scopes.set(req, { ...grant, assertBeforeCommit() {
        grant.assertCurrent();
        if (!state.writable) throw new Error('write retired');
      } });
      if (state.attached && !windows.has(registration)) windows.set(registration, {
        registration, owner, callerDocument: document, target, assertCurrent: frame.assertCurrent,
      });
      return { req, registration, abort: () => pending.abort(), finish: () => done.forEach(fn => fn()),
        deliverable: () => checks.every(check => check()), origin: () => capture(req) };
    }
    return { request, events, connection, frame, target, forms, disconnect, drop: () => streamLife.abort(),
      navigate: () => documents.control(scope, 'retire', undefined, ticket, undefined) };
  }
  return { capture, connect, state, windows, commit, written: () => !!read.get(id) };
}

test('a registration shares its view but not request cancellation or prompt ownership', async t => {
  const f = fixture(t);
  const a = f.connect('a');
  const first = a.request(), second = a.request();
  const one = first.origin(), two = second.origin();
  assert.equal(first.origin(), one);
  assert.equal(one.view, two.view);
  const { bridge } = one.view;
  const window = bridge.windowForDocument('a')!;
  assert.equal(two.view.bridge.windowForDocument('a'), window);
  assert.equal(window.target.document, a.frame);
  assert.equal(window.registration, one.registration);
  assert.equal(bridge.windowForDocument('b'), null);
  const captured = bridge.captureDocument(first.req, { assertCurrent: host.lease.assertDeliveryCurrent })!;
  assert.equal(captured.registration, one.registration);
  captured.assertCurrent();
  first.finish();
  assert.ok(captured.signal.aborted);
  assert.throws(one.assertDeliveryCurrent);
  assert.throws(captured.assertCurrent);
  assert.ok(second.deliverable());
  const install = two.install({ origin: 'market', initiator: 'user',
    facts: { kind: 'install', ghostId: 'demo', name: 'Demo', version: '1', permissions: [] } });
  await assert.rejects(two.confirm(prompt));
  assert.equal(a.events.length, 1);
  assert.ok(a.connection.resolve('install', a.events[0], true));
  assert.equal(await install, true);
  assert.deepEqual(a.events, [a.events[0], a.events[0]]);
});

test('reconnecting with the same document name never inherits the original frame or form', async t => {
  const f = fixture(t);
  const a = f.connect('same');
  const old = a.request().origin();
  a.target.replies.issue(a.frame, 'form', 'q', () => !old.signal.aborted, 60_000);
  const pending = old.confirm(prompt);
  a.drop();
  await assert.rejects(pending);
  const b = f.connect('same');
  const next = b.request().origin();
  assert.notEqual(next.view, old.view);
  assert.throws(old.view.assertCurrent);
  const target = next.view.bridge.windowForDocument('same')!.target;
  assert.equal(target.document, b.frame);
  const form = () => resolvePluginWindowReply('ghosts:form:resolve', { requestId: 'q', answer: 42 }, target, next.assertBeforeCommit);
  assert.deepEqual(await form(), { handled: false });
  target.replies.issue(b.frame, 'form', 'q', () => !next.signal.aborted, 60_000);
  assert.deepEqual(await form(), { handled: true });
  assert.deepEqual(b.forms, [42]);
  assert.deepEqual(a.forms, []);
  assert.equal(a.connection.resolve('confirm', a.events[0], true), false);
});

test('a second authenticated window cannot capture the first request or confirm its prompt', async t => {
  const f = fixture(t);
  const a = f.connect('a'), b = f.connect('b');
  const first = a.request(), second = b.request();
  const one = first.origin(), two = second.origin();
  assert.equal(two.view.bridge.captureDocument(first.req, { assertCurrent: host.lease.assertDeliveryCurrent }), null);
  const scope = one.view.bridge.captureDocument(first.req, { assertCurrent: host.lease.assertDeliveryCurrent })!;
  await assert.rejects(two.view.bridge.targetedConfirmations()!.confirmDocument(scope, prompt));
  assert.deepEqual(a.events, []);
  const decision = one.view.bridge.targetedConfirmations()!.confirmDocument(scope, prompt);
  await assert.rejects(one.confirm(prompt));
  assert.equal(b.connection.resolve('confirm', a.events[0], true), false);
  assert.deepEqual(b.events, []);
  assert.ok(a.connection.resolve('confirm', a.events[0], false));
  assert.equal(await decision, false);
  f.windows.set(one.registration, f.windows.get(two.registration)!);
  assert.throws(first.origin);
  assert.equal(first.deliverable(), false);
});

test('real confirmation does not require a reply target and cannot cross a hold cycle', async t => {
  const f = fixture(t);
  f.state.attached = false;
  const a = f.connect('a');
  const origin = a.request().origin();
  assert.equal(origin.view.bridge.windowForDocument('a'), null);
  const promptResult = origin.confirm(prompt);
  f.state.generation++;
  assert.ok(a.connection.resolve('confirm', a.events[0], true));
  await assert.rejects(promptResult);
  assert.equal(f.written(), false);
});

test('losing the confirmation service invalidates a pending approval, not a read', async t => {
  const f = fixture(t);
  const a = f.connect('a');
  const r = a.request();
  const origin = r.origin();
  const answer = origin.confirm(prompt);
  assert.ok(a.connection.resolve('confirm', a.events[0], true));
  f.state.active = false;
  await assert.rejects(answer);
  origin.assertCurrent();
  assert.ok(r.deliverable());
  assert.equal(f.written(), false);
});

test('unbound requests, wrong Host instances and device contexts are rejected before prompting', t => {
  const f = fixture(t);
  const a = f.connect('a');
  const { req, origin } = a.request();
  assert.throws(() => f.capture({ ...req }));
  runDeviceLinkInvokeContext({ channel: 'plugin', controllerDeviceId: 'remote' }, () => assert.throws(origin));
  f.state.instance = 'other';
  assert.throws(origin);
  assert.deepEqual(a.events, []);
});

test('a hold after SQLite commit preserves only the receipt and reads, including final reply checks', t => {
  const f = fixture(t);
  const a = f.connect('a');
  const r = a.request(), origin = r.origin();
  const lease = { assertCurrent: host.lease.assertDeliveryCurrent };
  const document = origin.captureDeliveryDocument(r.req, lease)!;
  assert.equal(origin.captureDeliveryDocument(a.request().req, lease), null);
  const writer = origin.view.bridge.captureDocument(r.req, lease)!;
  f.commit(origin);
  host.state.held = f.state.held = true;
  f.state.generation++;
  assert.ok(f.written());
  origin.assertCurrent();
  document.assertCurrent();
  assert.throws(writer.assertCurrent);
  assert.equal(origin.view.bridge.targetedConfirmations(), null);
  origin.assertDeliveryCurrent();
  assert.ok(r.deliverable());
  assert.throws(origin.assertBeforeCommit);
  const held = a.request().origin();
  held.assertCurrent();
  host.state.held = f.state.held = false;
  assert.throws(held.assertBeforeCommit);
  a.request().origin().assertBeforeCommit();
});

test('a legacy admission without a delivery guard refuses the old receipt after a hold cycle', t => {
  const f = fixture(t, true);
  const r = f.connect('a').request();
  const origin = r.origin();
  f.commit(origin);
  f.state.generation++;
  assert.throws(origin.assertDeliveryCurrent);
  assert.equal(r.deliverable(), false);
  assert.ok(f.written());
});

for (const reason of ['held', 'cycle', 'admission', 'grant']) {
  test('no write or prompt before commit on ' + reason, async t => {
    const f = fixture(t);
    const a = f.connect('a');
    const r = a.request(), origin = r.origin();
    if (reason === 'held') f.state.held = true;
    if (reason === 'cycle') f.state.generation++;
    if (reason === 'admission') host.state.held = true;
    if (reason === 'grant') f.state.writable = false;
    assert.throws(() => f.commit(origin));
    await assert.rejects(origin.confirm(prompt));
    assert.equal(f.written(), false);
    assert.deepEqual(a.events, []);
    assert.ok(r.deliverable());
  });
}

for (const reason of ['owner', 'generation', 'boundary', 'database', 'frame', 'navigation', 'disconnect',
  'stream', 'request', 'permission', 'instance', 'replies', 'signal']) {
  test('rejects writes and queued receipts after changing ' + reason, async t => {
    const f = fixture(t);
    const a = f.connect('a');
    const r = a.request(), origin = r.origin();
    f.commit(origin);
    assert.ok(r.deliverable());
    switch (reason) {
      case 'owner': f.state.owner.dataOwnerId = 'other'; break;
      case 'generation': f.state.owner.ownerGeneration++; break;
      case 'boundary': f.state.boundary = true; break;
      case 'database': host.replaceDb(); break;
      case 'signal': Object.assign(r.req, { signal: new AbortController().signal }); break;
      case 'replies': a.target.replies = createPluginWindowReplies(); break;
      case 'frame': a.target.document = {}; break;
      case 'navigation': a.navigate(); break;
      case 'disconnect': a.disconnect(); break;
      case 'stream': a.drop(); break;
      case 'request': r.abort(); break;
      case 'permission': f.state.allowed = false; break;
      case 'instance': f.state.instance = 'new'; break;
    }
    assert.throws(origin.assertBeforeCommit);
    assert.throws(origin.assertDeliveryCurrent);
    assert.equal(r.deliverable(), false);
    await assert.rejects(origin.confirm(prompt));
    assert.deepEqual(a.events, []);
    assert.ok(f.written());
  });
}

test('losing the actual profile lease invalidates delivery even for an unchanged owner', t => {
  const f = fixture(t);
  const r = f.connect('a').request();
  const origin = r.origin();
  f.commit(origin);
  host.release();
  assert.throws(origin.view.assertCurrent);
  assert.throws(origin.assertDeliveryCurrent);
  assert.throws(origin.assertBeforeCommit);
  assert.equal(r.deliverable(), false);
  assert.ok(f.written());
});
