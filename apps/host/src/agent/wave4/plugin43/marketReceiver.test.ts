import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { replacePinnedSibling } from '../../../../../desktop/src/main/utils/pinnedDirectory.js';
import type { GhostInstallConsentRequest } from '../../../../../desktop/src/shared/ghostInstallConsent.js';
import { createHostPluginLifecycle } from '../../../assembly/plugin-lifecycle-stage5.js';
import { createHostConfirmations } from '../../../host-confirmations.js';
import { createHostGhostManager } from '../../../plugins-installed.js';
import { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { createHostServerApi } from '../../../server-api.js';
import { createSnapshotProcess } from '../../../snapshot-process.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { createMarketReceiverSource } from './marketReceiver.js';

const owner = 'receiver', snapshotId = 'S'.repeat(32);
const unexpected = (): never => assert.fail('unexpected external operation');
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };

async function openProfile() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'plugin-receiver-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = join(dir, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const layout = hostRuntimeLayout();
  const state = { held: false, generation: 1 };
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() { assert.ok(fs.existsSync(source)); },
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [],
      telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => state.held);
  const lease = occupancy.admission!;
  configureHostOwner({ userDataDir: profile, ownerId: owner, mode: 'cloud' });
  commitVolatileAppSession('cloud', owner, true);
  configureAppDataDir(dir);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: owner, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const replaceDb = () => setCurrentDbClient(db, owner);
  replaceDb();
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: owner });
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: owner, manager, log,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write: unexpected, remove: unexpected },
    getLoginEmail: () => null, getUser: () => null, getSession: () => undefined,
    invalidateFileConfirmations() {}, requestFileConfirmation: unexpected,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish() {},
  });
  const lifecycle = createHostPluginLifecycle({ runtime, log, seedRoots: () => [], provisionIdentity: () => null,
    packaged: true, admission: () => lease });
  async function close() {
    await runtime.close();
    manager.disposeNotificationIndex();
    clearCurrentDbClient(db);
    await db.dispose();
    opened.db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { close, profile, manager, lease, state, lifecycle, replaceDb, release: occupancy.release };
}

let host: Awaited<ReturnType<typeof openProfile>>;
before(async () => { host = await openProfile(); });
after(async () => { await host?.close(); });

async function fixture(t: TestContext, id = 'shared-tool') {
  const { profile, lease } = host;
  const write = (version: string) => writeTestCindyPackage(join(profile, version + '.cindy'), {
    schemaVersion: 3, minCindyVersion: '0.1.61', id, name: 'Shared tool', kind: 'chip', version, entry: 'main.js',
    tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
  }, { 'main.js': '' });
  const bytes = fs.readFileSync(await write('2.0.0'));
  const snapshot = { schemaVersion: 1, snapshotId, ghostId: id, version: '2.0.0',
    sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length,
    createdAt: new Date().toISOString(), name: 'Shared tool', description: null, author: null, icon: null };
  const cloud = { userId: owner, realm: 'global', revision: 'r1', token: 'fixture' };
  const state = { authorized: true, accept: true, corrupt: false, stall: false, disconnected: false,
    requests: 0, downloads: 0, ticketBytes: 0, ttl: 60_000, wrongWindow: false };
  const ticket: Record<string, unknown> = {};
  const hooks = { deliver: () => {}, staged: () => {}, prompt: () => {} };
  const tempRoot = fs.mkdtempSync(join(profile, 'downloads-'));
  const staged = () => join(tempRoot, fs.readdirSync(tempRoot)[0], 'package.cindy');
  let resolveClosed!: () => void;
  const closed = new Promise<void>(done => { resolveClosed = done; });
  const server = createServer((req, res) => {
    if (req.url === '/api/local-plugin-shares/' + snapshotId + '/download') {
      state.requests++;
      assert.equal(req.method, 'GET');
      assert.equal(req.headers.authorization, 'Bearer fixture');
      assert.equal(req.headers['x-cindy-auth-realm'], 'global');
      const text = JSON.stringify({ ...snapshot, url: base + '/dev-local/object',
        expiresAt: new Date(Date.now() + state.ttl).toISOString(), ...ticket });
      state.ticketBytes = Buffer.byteLength(text);
      res.writeHead(200, { 'content-type': 'application/json' }).end(text);
      return;
    }
    assert.equal(req.url, '/dev-local/object');
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    state.downloads++;
    res.writeHead(200, { 'content-length': bytes.length });
    if (!state.stall) { res.end(state.corrupt ? Buffer.alloc(bytes.length) : bytes); return; }
    res.write(bytes.subarray(0, 32));
    const watch = setInterval(() => {
      if (fs.readdirSync(tempRoot).length && fs.statSync(staged() + '.part', { throwIfNoEntry: false })?.size) {
        clearInterval(watch);
        hooks.staged();
      }
    }, 10);
    // real-wait: 回环响应保持半包，若真实连接未被取消，发完剩余字节使断连断言失败。
    const fallback = setTimeout(() => res.end(bytes.subarray(32)), 4000);
    res.on('close', () => { state.disconnected = !res.writableEnded; resolveClosed(); clearInterval(watch); clearTimeout(fallback); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = 'http://127.0.0.1:' + addr.port;
  const controller = createHostConfirmations({ current: () => true });
  const stamp = getActiveDataOwnerPushStamp();
  const sibling = controller.connect('native', unexpected).registerDocument('other', stamp, unexpected)!;
  const prompts: GhostInstallConsentRequest[] = [];
  const document = controller.connect('native', unexpected).registerDocument('source', stamp, event => {
    if (event.channel !== 'ghosts:install-consent:request') return true;
    const payload = event.payload as GhostInstallConsentRequest;
    prompts.push(payload);
    queueMicrotask(() => {
      state.wrongWindow = sibling.resolve('install', payload.requestId, true);
      hooks.prompt();
      document.resolve('install', payload.requestId, state.accept);
    });
    return true;
  })!;
  const capture = createMarketReceiverSource({
    profileDir: profile, tempRoot, packaged: false, version: '1.0.0', lifecycle: () => host.lifecycle,
    admission: () => lease, profileHoldGeneration: () => host.state.generation, isHeldForDesktop: () => host.state.held,
    endpoint: () => ({ realm: 'global', plugin: base }), cloud: () => cloud,
    request: createHostServerApi({ token: unexpected, refresh: unexpected, invalidate: unexpected, locale: () => 'en' }),
    origin(req) {
      const grant = controller.captureDocument(req, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(grant);
      return { ...grant, assertDeliveryCurrent() { grant.assertCurrent(); hooks.deliver(); }, assertBeforeCommit: grant.assertCurrent,
        install: payload => controller.installDocument(grant, payload) };
    },
  });
  function prepare() {
    const checks: Array<() => boolean> = [];
    const req: HostIpcHandlerContext = { owner: stamp, caller: 'local', callerDocument: 'source',
      signal: new AbortController().signal, assertCallerAuthorized: () => assert.ok(state.authorized),
      registerReplyCheck: fn => checks.push(fn), onReplyFinished() {} };
    assert.ok(document.bindAuthenticatedRequest(req));
    const run = capture(req);
    return { run, invoke: () => run([snapshotId, snapshot]), req, valid: () => checks.every(fn => fn()) };
  }
  t.after(async () => {
    host.state.held = false;
    controller.close();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  const roster = () => host.manager.listReadOnly().filter(g => g.manifest.id === id);
  return { closed, cloud, state, hooks, document, prompts, ticket, write, snapshot, prepare, tempRoot, staged, roster };
}

test('the authenticated recipient decides replacement in the original window only', async t => {
  const f = await fixture(t, 'replacement');
  const old = await host.manager.install(await f.write('1.0.0'), { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in old));
  const file = join(old.ghost.dir, 'ghost.json');
  const original = fs.readFileSync(file);
  f.state.accept = false;
  await assert.rejects(f.prepare().invoke());
  assert.equal(f.state.wrongWindow, false);
  assert.equal(f.prompts[0]?.purpose, 'share-replace');
  assert.equal(f.prompts[0].facts.kind, 'update');
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(f.roster()[0].approval, old.ghost.approval);
  f.state.accept = true;
  const result = await f.prepare().invoke();
  assert.equal(result.ghost.manifest.version, '2.0.0');
  assert.deepEqual(Object.keys(result), ['ghost']);
  assert.equal(f.roster().length, 1);
  assert.equal(f.state.downloads, 2);
  assert.deepEqual(fs.readdirSync(f.tempRoot), []);
});

test('cloud recipient and realm are checked before requesting a ticket', async t => {
  const f = await fixture(t);
  for (const field of ['userId', 'realm', 'token'] as const) {
    const saved = f.cloud[field];
    const req = f.prepare();
    f.cloud[field] = field === 'token' ? '' : 'other';
    await assert.rejects(req.invoke());
    assert.equal(req.valid(), false);
    f.cloud[field] = saved;
  }
  await assert.rejects(f.prepare().run([snapshotId, { ...f.snapshot, url: 'https://example.invalid/' }]));
  await assert.rejects(f.prepare().run(['T'.repeat(32), f.snapshot]));
  assert.equal(f.state.requests, 0);
});

test('server ticket must bind the same snapshot, digest, recipient and realm', async t => {
  const f = await fixture(t);
  for (const [key, value] of Object.entries({ snapshotId: 'T'.repeat(32), recipientId: 'other', realm: 'cn',
    sha256: '0'.repeat(64), version: '3.0.0', sizeBytes: 2, expiresAt: new Date(0).toISOString() })) {
    f.ticket[key] = value;
    await assert.rejects(f.prepare().invoke(), Error, key);
    delete f.ticket[key];
  }
  assert.equal(f.state.requests, 7);
  assert.equal(f.state.downloads, 0);
  assert.deepEqual(fs.readdirSync(f.tempRoot), []);
  f.state.corrupt = true;
  await assert.rejects(f.prepare().invoke(), /SHA-256/);
  assert.equal(f.state.downloads, 1);
  assert.deepEqual(fs.readdirSync(f.tempRoot), []);
  assert.equal(f.prompts.length, 0);
});

test('the preflight denies a changed document, database, hold or authority without staging', async t => {
  const f = await fixture(t);
  const window = f.prepare();
  Object.assign(window.req, { callerDocument: 'other' });
  await assert.rejects(window.invoke());
  const database = f.prepare();
  host.replaceDb();
  await assert.rejects(database.invoke());
  const authority = f.prepare();
  f.state.authorized = false;
  await assert.rejects(authority.invoke());
  f.state.authorized = true;
  const held = f.prepare();
  host.state.generation++;
  await assert.rejects(held.invoke());
  const retired = f.prepare();
  f.document.retire();
  await assert.rejects(retired.invoke());
  assert.equal(f.state.requests, 0);
  assert.deepEqual(fs.readdirSync(f.tempRoot), []);
});

for (const reason of ['expiry', 'revocation', 'retirement', 'hold']) {
  test('stalled download stops on ' + reason, async t => {
    const f = await fixture(t);
    let partial = false;
    f.state.stall = true;
    if (reason === 'expiry') f.state.ttl = 1200;
    f.hooks.staged = () => {
      partial = true;
      if (reason === 'revocation') f.cloud.revision = 'r2';
      if (reason === 'retirement') f.document.retire();
      if (reason === 'hold') host.state.held = true;
    };
    await assert.rejects(f.prepare().invoke());
    assert.ok(partial);
    await f.closed;
    assert.ok(f.state.disconnected);
    assert.equal(f.state.downloads, 1);
    assert.deepEqual(fs.readdirSync(f.tempRoot), []);
    assert.equal(f.prompts.length, 0);
    assert.equal(f.roster().length, 0);
  });
}

test('a successor at the published path survives cleanup', async t => {
  const f = await fixture(t);
  let successor = '';
  f.hooks.prompt = () => {
    successor = f.staged();
    replacePinnedSibling(successor, successor + '.old', fs.lstatSync(successor, { bigint: true }).ino, true);
    fs.writeFileSync(successor, 'successor');
  };
  await assert.rejects(f.prepare().invoke());
  assert.equal(fs.readFileSync(successor, 'utf8'), 'successor');
  assert.equal(f.roster().length, 0);
});

test('a second link or a hold during confirmation prevents placement', async t => {
  const f = await fixture(t);
  f.hooks.prompt = () => fs.linkSync(f.staged(), join(f.tempRoot, 'other-link'));
  await assert.rejects(f.prepare().invoke());
  assert.equal(f.roster().length, 0);
  fs.unlinkSync(join(f.tempRoot, 'other-link'));
  f.hooks.prompt = () => { host.state.held = true; };
  await assert.rejects(f.prepare().invoke());
  assert.equal(f.roster().length, 0);
  assert.deepEqual(fs.readdirSync(f.tempRoot), []);
});

test('a committed receipt survives hold once and expires on authorization, database or window changes', async t => {
  const f = await fixture(t, 'receipt');
  const req = f.prepare();
  f.hooks.deliver = () => {
    if (f.prompts.length && !fs.readdirSync(f.tempRoot).length) host.state.held = true;
  };
  const { ghost } = await req.invoke();
  assert.ok(host.state.held);
  assert.equal(ghost.manifest.id, 'receipt');
  assert.ok(req.valid());
  await assert.rejects(req.invoke());
  assert.equal(f.state.downloads, 1);
  assert.equal(f.roster().length, 1);
  t.diagnostic('bytes ticket/object/args/reply ' + [f.state.ticketBytes, f.snapshot.sizeBytes,
    Buffer.byteLength(JSON.stringify([snapshotId, f.snapshot])), Buffer.byteLength(JSON.stringify({ ghost }))].join('/'));
  f.cloud.revision = 'r2';
  assert.equal(req.valid(), false);
  f.cloud.revision = 'r1';
  assert.ok(req.valid());
  f.cloud.userId = 'other';
  assert.equal(req.valid(), false);
  f.cloud.userId = owner;
  assert.ok(req.valid());
  host.replaceDb();
  assert.equal(req.valid(), false);
});

test('an installed receipt expires when its window retires', async t => {
  const f = await fixture(t, 'window');
  const req = f.prepare();
  await req.invoke();
  assert.ok(req.valid());
  f.document.retire();
  assert.equal(req.valid(), false);
});

test('lease release stops an in-flight download and rejects an earlier queued receipt', async t => {
  const f = await fixture(t, 'lease');
  const req = f.prepare();
  await req.invoke();
  assert.ok(req.valid());
  f.state.stall = true;
  f.hooks.staged = host.release;
  await assert.rejects(f.prepare().invoke());
  assert.deepEqual(fs.readdirSync(f.tempRoot), []);
  assert.equal(f.roster().length, 1);
  assert.equal(req.valid(), false);
});
