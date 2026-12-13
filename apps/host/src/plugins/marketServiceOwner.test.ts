import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { PluginMarketLedger } from '../../../desktop/src/main/plugin-market/ledger.js';
import { createHostDocumentRegistry, getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import { createSessionControlAdmission } from '../assembly/wiring/services.js';
import { createHostPluginLifecycle } from '../assembly/plugin-lifecycle-stage5.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWriteAdmission } from '../agent/profile-hold.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostGhostManager } from '../plugins-installed.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import type { MarketInstallAccess } from './market-install.js';
import { createHostPluginRuntime } from './runtime.js';
import { createHostMarketServiceOwner } from './marketServiceOwner.js';

const owner = 'market-reader';
const id = 'c' + 'a'.repeat(24);
const releaseId = 'c' + '1'.repeat(24);
const serverRoot = 'https://plugins.invalid';
const ghostId = 'shared-tool';
const version = '1.0.0';
const manifest = { schemaVersion: 3, minCindyVersion: '0.1.61', id: ghostId, name: 'Shared tool',
  kind: 'chip', version, entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] };
const reviews = JSON.parse(readFileSync(new URL('../../../../packages/plugin-protocol/src/__tests__/fixtures/plugin-review-contract-v1.json', import.meta.url), 'utf8'));
const draft = { stars: 5 as const, anonymous: true, text: '' };
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };
const mine = '/api/plugins/' + id + '/reviews/mine';
type Hop = { path: string; method: string; body: unknown; authorization: string | null; version: string | null };
type Hook = (hop: Hop) => Promise<Response | void> | Response | void;
type Services = Parameters<typeof createHostMarketServiceOwner>[0];

async function fixture(t: TestContext, options: { install?: boolean; legacy?: boolean } = {}) {
  const cleanup = lifoCleanup(t);
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'market-owner-')));
  const oldApp = process.env.CINDY_HOST_APP_DATA_DIR;
  const oldEndpoints = process.env.CINDY_HOST_ENDPOINT_DIR;
  cleanup.after(async () => {
    if (oldApp === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = oldApp;
    if (oldEndpoints === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = oldEndpoints;
    await fs.rm(base, { recursive: true, force: true });
  });
  process.env.CINDY_HOST_APP_DATA_DIR = base;
  process.env.CINDY_HOST_ENDPOINT_DIR = base;
  const profile = path.join(base, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = path.join(base, 'retired');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(source);
  const endpoint = async (url: string) => {
    const data = JSON.stringify({ authApiBaseUrl: 'https://auth.invalid', pluginApiBaseUrl: url });
    await fs.writeFile(path.join(base, 'endpoint.global.json'), data);
    await fs.writeFile(path.join(base, 'endpoint.json'), data);
  };
  await endpoint(serverRoot);
  const state = {
    active: true, held: false, generation: 0, token: 'synthetic-a', refreshes: 0, invalidations: 0,
    realm: 'global', account: owner, before: undefined as Hook | undefined, after: undefined as Hook | undefined,
    renew: undefined as (() => void) | undefined, revoked: false, drain: false,
  };
  const occupancy = await admitHostProfile(profile, base, {
    target: profile, importSource: source,
    assertCurrent() { if (!state.active) throw new Error('retired'); },
    async verifyRetirement(root) {
      return { profile: root, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  cleanup.after(() => occupancy.release());
  const lease = occupancy.admission!;
  assert.ok(lease);
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  configureAppDataDir(path.join(base, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: owner, trustedSeedRoots: [] });
  cleanup.after(() => manager.disposeNotificationIndex());
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: owner, manager, log,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write() { assert.fail('credential write'); }, remove() { return assert.fail('credential delete'); } },
    getLoginEmail: () => null, getUser: () => null, getSession: () => undefined,
    invalidateFileConfirmations() {}, requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish() {},
  });
  cleanup.after(() => runtime.close());
  const ledger = new PluginMarketLedger(runtime.root('plugin-market', 'ledger.v1.json'));
  const plugin = {
    id, ghostId, scope: 'public', publisherKind: 'official', namespace: null, organizationId: null, defaultInstall: false,
    name: manifest.name, description: null, author: null,
    currentRelease: { id: releaseId, version, sha256: 'a'.repeat(64), sizeBytes: 42, publishedAt: '2026-07-23T00:00:00.000Z' },
  };
  if (options.install) {
    const lifecycle = createHostPluginLifecycle({ runtime, log, seedRoots: () => [], provisionIdentity: () => null,
      packaged: true, admission: () => lease });
    const bytes = await fs.readFile(await writeTestCindyPackage(path.join(base, 'sample.cindy'), manifest, { 'main.js': '' }));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    Object.assign(plugin.currentRelease, { sha256, sizeBytes: bytes.length });
    const detail = { ...plugin, currentRelease: { ...plugin.currentRelease, manifest } };
    const access: MarketInstallAccess = {
      api: {
        resolve: async () => ({ results: [{ status: 'available', key: 'selected', plugin: detail }] }),
        detail: async () => detail,
        download: async () => ({ url: 'https://objects.invalid/package', expiresAt: new Date(Date.now() + 60_000).toISOString(),
          pluginId: id, ghostId, releaseId, namespace: null, sizeBytes: bytes.length, sha256 }),
      } as unknown as MarketInstallAccess['api'],
      fetch: async () => new Response(bytes), endpoint: () => serverRoot,
      effects: { assertDocumentCurrent: () => lease.assertCurrent(), progress() {}, markInstalled() {} },
    };
    await lifecycle.installMarket(id, { expectedReleaseId: releaseId, allowSourceReplacement: false }, async () => true, access);
    assert.equal(ledger.installationForPlugin({ ghostId, namespace: null })?.releaseId, releaseId);
  }
  manager.list();
  assert.ok(manager.readUninstallRoster());
  const sent: Hop[] = [];
  const serverApi = createHostServerApi({
    token: () => state.token,
    locale: () => 'en',
    async refresh(arg) {
      assert.equal(arg?.serverRejectedToken, true);
      state.refreshes++;
      state.token = 'synthetic-b';
      state.renew?.();
      return true;
    },
    async invalidate() { state.invalidations++; },
  });
  const page = { schemaVersion: 2, plugins: [plugin], nextCursor: null, counts: null };
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit, check: () => void) => {
    const dest = new URL(url);
    assert.equal(dest.origin, serverRoot);
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    const hop: Hop = { path: dest.pathname, method: init.method!, body: init.body ? JSON.parse(String(init.body)) : null,
      authorization: headers.get('authorization'), version: headers.get('x-cindy-version') };
    await state.before?.(hop);
    check();
    sent.push(hop);
    const override = await state.after?.(hop);
    if (override) return override;
    if (hop.path === mine) return Response.json(hop.method === 'PUT' ? reviews.created : reviews.unrated);
    if (hop.path.endsWith('/reviews')) return Response.json(reviews.page);
    if (hop.path.endsWith('/resolve')) {
      const targets = (hop.body as { targets: { key: string }[] }).targets;
      return Response.json({ schemaVersion: 2, results: targets.map(({ key }) => ({ key, status: 'available', plugin, matchesQuery: true })) });
    }
    if (hop.path.endsWith('/recommendations')) return Response.json({
      schemaVersion: 2, plugins: [plugin], windowStart: '2026-11-08T08:35:00.000Z', windowEnd: '2026-11-09T08:35:00.000Z',
    });
    if (hop.path.endsWith('/' + id)) return Response.json({
      schemaVersion: 2, plugin: { ...plugin, currentRelease: { ...plugin.currentRelease, manifest: { ...manifest, namespace: null } } },
    });
    if (['/api/plugins', '/api/plugins/catalog', '/api/plugins/defaults'].includes(hop.path)) return Response.json(page);
    throw new Error('Unexpected market path');
  });
  const documents = createHostDocumentRegistry();
  function open() {
    const scope = { instance: 'host', document: randomUUID(), owner: getActiveDataOwnerPushStamp() };
    const ticket = documents.control(scope, 'open', Date.now(), undefined, undefined);
    const retire = () => documents.control(scope, 'retire', null, null, null);
    cleanup.after(() => { retire(); });
    const abort = new AbortController();
    const checks: Array<() => boolean> = [];
    const finish: Array<() => void> = [];
    const request: HostIpcHandlerContext = {
      caller: 'local', callerDocument: scope.document, signal: abort.signal, owner: scope.owner,
      assertCallerAuthorized() { getHostDocumentLifetime(request); },
      registerReplyCheck: check => { checks.push(check); },
      onReplyFinished: close => { finish.push(close); },
    };
    documents.bind(request, scope, ticket, () => !state.revoked, false, []);
    return { request, retire, abort, current: () => checks.length > 0 && checks.every(check => check()), finish: () => finish.forEach(fn => fn()) };
  }
  let invalidate!: () => void;
  const session = createSessionControlAdmission(lease, getActiveDataOwnerPushStamp, listener => {
    invalidate = listener;
    return () => { state.revoked = true; };
  })!;
  cleanup.after(() => session.dispose());
  const hold = () => { state.held = true; state.generation++; };
  const reason = () => state.held ? 'profile held' : null;
  const ports: Services = {
    plugins: runtime, profileDir: profile, layout: { version: '1.2.3', configDir: base, packaged: true },
    sessionControlAdmission: session, serverApi, admission: options.legacy ? { profile, assertCurrent: () => lease.assertCurrent() } : lease,
    get currentSessionToken() { return state.token; },
    get account() { return { authenticated: true, realm: state.realm }; },
    get accountUser() { return { id: state.account, membershipKind: 'personal' as const, orgId: null, orgSlug: null }; },
    inputQueue: { profileHoldReason: reason, profileHoldGeneration: () => state.generation },
    hostWriteRefusal: createHostWriteAdmission(reason, () => state.drain).reason,
  };
  const commands = createHostMarketServiceOwner(ports);
  const target = () => commands['plugin-market:review-target'](open().request, { pluginId: id });
  return { commands, open, state, manager, runtime, sent, target, hold, invalidate, endpoint, ledger, ports };
}

test('the nine market commands read an admitted profile without ledger recovery or installation writes', async t => {
  const { commands, open, target, sent, runtime } = await fixture(t);
  assert.equal(Object.keys(commands).length, 9);
  const inventory = async () => {
    const root = runtime.root();
    const paths = await fs.readdir(root, { recursive: true });
    return Promise.all(paths.sort().map(async name => {
      const stat = await fs.lstat(path.join(root, name), { bigint: true });
      return [name, stat.size, stat.mtimeNs];
    }));
  };
  await fs.mkdir(runtime.root(), { recursive: true });
  const before = await inventory();
  const snapshot = await commands['plugin-market:snapshot'](open().request);
  assert.equal(snapshot.items[0]?.pluginId, id);
  assert.equal((await commands['plugin-market:query'](open().request, { counts: false })).items[0]?.pluginId, id);
  assert.equal((await commands['plugin-market:recommendations'](open().request))[0]?.pluginId, id);
  assert.equal((await commands['plugin-market:lookup'](open().request, [ghostId])).items[0]?.pluginId, id);
  const detail = await commands['plugin-market:detail'](open().request, id);
  assert.equal(detail.pluginId, id);
  assert.equal(detail.readme, null);
  const compact = await commands['plugin-market:detail'](open().request, id, { includeReadme: false });
  assert.equal(Object.hasOwn(compact, 'readme'), false);
  const review = await target();
  assert.equal(review.installedVersion, null);
  assert.deepEqual(await commands['plugin-market:my-review'](open().request, review), reviews.unrated);
  assert.equal((await commands['plugin-market:reviews'](open().request, review)).summary.count, 5);
  await assert.rejects(commands['plugin-market:put-my-review'](open().request, review, draft), { code: 'PLUGIN_NOT_INSTALLED' });
  assert.equal(sent.filter(h => h.method === 'PUT').length, 0);
  assert.ok(sent.every(h => h.version === '1.2.3'));
  assert.deepEqual(await inventory(), before);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] };
    assert.ok(slow.first.some(ms => ms > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});

test('a real Host installation supplies the signed-in version and release on a single review submission', async t => {
  const { commands, target, open, sent } = await fixture(t, { install: true });
  const review = await target();
  assert.equal(review.installedVersion, version);
  const result = await commands['plugin-market:put-my-review'](open().request, { ...review, installedVersion: 'forged' }, draft);
  assert.equal(result.summary.count, 5);
  const puts = sent.filter(h => h.method === 'PUT');
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0]!.body, { ...draft, installedVersion: version, installedReleaseId: releaseId });
});

test('a successful PUT tolerates a later hold only on a delivery-aware lease', async t => {
  const { commands, open, state, target, hold, sent } = await fixture(t, { install: true });
  const doc = open();
  const review = await target();
  state.after = hop => { if (hop.method === 'PUT') hold(); };
  const result = await commands['plugin-market:put-my-review'](doc.request, review, draft);
  assert.equal(result.summary.count, 5);
  assert.equal(doc.current(), true);
  assert.equal(sent.filter(h => h.method === 'PUT').length, 1);
  await assert.rejects(commands['plugin-market:put-my-review'](open().request, review, draft));
  assert.equal(sent.filter(h => h.method === 'PUT').length, 1);
  state.drain = true;
  assert.equal(doc.current(), false);
  state.drain = false;
  state.active = false;
  assert.equal(doc.current(), false);
});

test('a legacy lease checks write admission even after a successful write', async t => {
  const { commands, target, open, sent, state, hold } = await fixture(t, { install: true, legacy: true });
  const review = await target();
  state.after = hop => { if (hop.method === 'PUT') hold(); };
  const doc = open();
  await assert.rejects(commands['plugin-market:put-my-review'](doc.request, review, draft));
  assert.equal(sent.filter(h => h.method === 'PUT').length, 1);
  assert.equal(doc.current(), false);
});

test('one authenticated GET refreshes once and rechecks the second hop', async t => {
  const { commands, target, open, sent, state } = await fixture(t);
  const review = await target();
  const expired = () => Response.json({ error: { code: 'TOKEN_EXPIRED', message: 'private' } }, { status: 401 });
  state.after = hop => hop.authorization === 'Bearer synthetic-a' ? expired() : undefined;
  assert.deepEqual(await commands['plugin-market:my-review'](open().request, review), reviews.unrated);
  assert.equal(state.refreshes, 1);
  assert.deepEqual(sent.filter(h => h.path === mine).map(h => h.authorization), ['Bearer synthetic-a', 'Bearer synthetic-b']);
  state.after = expired;
  await assert.rejects(commands['plugin-market:my-review'](open().request, review));
  assert.equal(state.refreshes, 2);
  assert.equal(sent.filter(h => h.path === mine).length, 4);
  const stale = open();
  state.renew = () => { stale.retire(); };
  await assert.rejects(commands['plugin-market:my-review'](stale.request, review));
  assert.equal(state.refreshes, 3);
  assert.equal(sent.filter(h => h.path === mine).length, 5);
  assert.equal(state.invalidations, 0);
});

test('the document registry must authenticate the original local request before any market read', async t => {
  const { commands, open, state, sent } = await fixture(t);
  const read = commands['plugin-market:snapshot'];
  const doc = open();
  await assert.rejects(read({ ...doc.request }));
  const disconnected = open();
  disconnected.retire();
  await assert.rejects(read(disconnected.request));
  const aborted = open();
  aborted.abort.abort();
  await assert.rejects(read(aborted.request));
  const remote = open();
  Object.assign(remote.request, { caller: 'remote' });
  await assert.rejects(read(remote.request));
  const stale = open();
  Object.assign(stale.request, { owner: { ...stale.request.owner, ownerGeneration: -1 } });
  await assert.rejects(read(stale.request));
  state.revoked = true;
  await assert.rejects(read(doc.request));
  assert.equal(sent.length, 0);
});

test('two documents using the same market can finish independently across navigation', async t => {
  const { state, open, commands, target, sent } = await fixture(t);
  const review = await target();
  const read = commands['plugin-market:my-review'];
  const first = open();
  const second = open();
  const arrived = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  state.after = async hop => {
    if (hop.path !== mine) return;
    state.after = undefined;
    arrived.resolve();
    await resume.promise;
  };
  const pending = read(first.request, review);
  await Promise.race([arrived.promise, pending]);
  try {
    assert.deepEqual(await read(second.request, review), reviews.unrated);
    first.retire();
  } finally {
    resume.resolve();
  }
  await assert.rejects(pending);
  assert.equal(first.current(), false);
  assert.equal(second.current(), true);
  assert.equal(sent.filter(h => h.path === mine).length, 2);
  second.finish();
  assert.equal(second.current(), false);
});

test('the session lease cannot be resurrected after invalidation for the same account', async t => {
  const { commands, target, open, invalidate, state, sent } = await fixture(t);
  const review = await target();
  const doc = open();
  const read = commands['plugin-market:my-review'];
  state.before = () => invalidate();
  await assert.rejects(read(doc.request, review));
  assert.equal(doc.current(), false);
  assert.equal(sent.filter(h => h.path === mine).length, 0);
  state.before = undefined;
  assert.deepEqual(await read(open().request, review), reviews.unrated);
  assert.equal(doc.current(), false);
});

test('a changed runtime permanently retires an earlier reply even if the old object returns', async t => {
  const { commands, target, open, runtime, ports } = await fixture(t);
  const review = await target();
  const first = open();
  const read = commands['plugin-market:my-review'];
  await read(first.request, review);
  assert.equal(first.current(), true);
  Object.assign(ports, { plugins: { ...runtime } });
  const second = open();
  await read(second.request, review);
  assert.equal(first.current(), false);
  assert.equal(second.current(), true);
  Object.assign(ports, { plugins: runtime });
  await read(open().request, review);
  assert.equal(first.current(), false);
  assert.equal(second.current(), false);
});

test('a missing initialized roster fails closed before fetching a catalog page', async t => {
  const { commands, manager, open, sent } = await fixture(t);
  const scan = t.mock.method(manager, 'readUninstallRoster', () => null);
  await assert.rejects(commands['plugin-market:query'](open().request, { counts: false }));
  assert.equal(scan.mock.callCount(), 1);
  assert.equal(sent.length, 0);
  scan.mock.restore();
  assert.equal((await commands['plugin-market:query'](open().request, { counts: false })).items.length, 1);
});

test('a transient profile hold invalidates reads even when released before dispatch', async t => {
  const { commands, target, open, state, hold, sent } = await fixture(t);
  const review = await target();
  state.before = () => {
    hold();
    state.held = false;
  };
  await assert.rejects(commands['plugin-market:my-review'](open().request, review));
  assert.equal(sent.filter(h => h.path === mine).length, 0);
});

test('the credential actually used for a hop must still be current when it is dispatched', async t => {
  const { state, target, commands, sent, open } = await fixture(t);
  const review = await target();
  state.before = () => { state.token = 'rotated'; };
  await assert.rejects(commands['plugin-market:my-review'](open().request, review));
  assert.equal(sent.filter(h => h.path === mine).length, 0);
});

test('changes in membership, realm or endpoint revoke dispatch and never send to a redirect', async t => {
  const { commands, target, open, sent, state, endpoint } = await fixture(t);
  const review = await target();
  const read = () => commands['plugin-market:my-review'](open().request, review);
  state.before = () => { state.account = 'replacement'; };
  await assert.rejects(read);
  state.account = owner;
  state.before = () => { state.realm = 'cn'; };
  await assert.rejects(read);
  state.realm = 'global';
  state.before = () => endpoint('https://replacement.invalid');
  await assert.rejects(read);
  assert.equal(sent.filter(h => h.path === mine).length, 0);
  await endpoint(serverRoot);
  state.before = undefined;
  state.after = () => Response.redirect('https://another.invalid/private?session=secret-value', 307);
  await assert.rejects(read, error => !String(error).includes('secret-value'));
  assert.equal(sent.filter(h => h.path === mine).length, 1);
});

test('a 401 returned to a retired document cannot initiate a refresh', async t => {
  const { state, open, sent, target, commands } = await fixture(t);
  const review = await target();
  const doc = open();
  state.after = () => {
    doc.retire();
    return Response.json({ error: { code: 'TOKEN_EXPIRED' } }, { status: 401 });
  };
  await assert.rejects(commands['plugin-market:my-review'](doc.request, review));
  assert.equal(state.refreshes, 0);
  assert.equal(sent.filter(h => h.path === mine).length, 1);
});

test('a foreign review target is rejected before resolving the installation', async t => {
  const { commands, sent, target, open } = await fixture(t);
  const review = await target();
  const count = sent.length;
  for (const change of [{ ownerKey: 'forged' }, { serverRoot: 'https://elsewhere.invalid' }]) {
    await assert.rejects(commands['plugin-market:put-my-review'](open().request, { ...review, ...change }, draft));
  }
  assert.equal(sent.length, count);
});

test('a completed manager mutation invalidates earlier catalog replies', async t => {
  const { commands, open, manager } = await fixture(t);
  const doc = open();
  await commands['plugin-market:query'](doc.request, { counts: false });
  assert.equal(doc.current(), true);
  const previous = manager.installationRevision();
  await manager.runExclusiveMutation(async () => manager.installationRevision());
  assert.ok(manager.installationRevision() > previous);
  assert.equal(doc.current(), false);
});

test('a ledger revision between resolution and PUT revokes both dispatch and earlier replies', async t => {
  const { commands, state, open, ledger, sent, target } = await fixture(t, { install: true });
  const review = await target();
  const doc = open();
  await commands['plugin-market:my-review'](doc.request, review);
  const record = ledger.installationForPlugin({ ghostId, namespace: null })!;
  let changed = false;
  state.before = hop => {
    if (hop.method === 'PUT') changed = ledger.updateDefaultInstall(record, !record.defaultInstall);
  };
  await assert.rejects(commands['plugin-market:put-my-review'](open().request, review, draft));
  assert.equal(changed, true);
  assert.equal(doc.current(), false);
  assert.equal(sent.filter(h => h.method === 'PUT').length, 0);
});

test('an untracked manifest edit at the last dispatch boundary cannot submit a review', async t => {
  const { commands, state, open, sent, target, manager } = await fixture(t, { install: true });
  const review = await target();
  const ghost = manager.readUninstallRoster()!.find(g => g.manifest.id === ghostId)!;
  let replaced = false;
  state.before = async hop => {
    if (hop.method !== 'PUT') return;
    const file = path.join(ghost.dir, 'ghost.json');
    const contents = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, contents + ' ');
    replaced = true;
  };
  await assert.rejects(commands['plugin-market:put-my-review'](open().request, review, draft));
  assert.equal(replaced, true);
  assert.equal(sent.filter(h => h.method === 'PUT').length, 0);
});

test('a hold or a revoked lease before sending a review never reaches the server', async t => {
  const { commands, open, state, target, hold, sent } = await fixture(t, { install: true });
  const review = await target();
  let arrivals = 0;
  state.before = hop => {
    if (hop.method !== 'PUT') return;
    if (++arrivals === 1) hold();
    else state.active = false;
  };
  const put = () => commands['plugin-market:put-my-review'](open().request, review, draft);
  await assert.rejects(put);
  state.held = false;
  await assert.rejects(put);
  assert.equal(arrivals, 2);
  assert.equal(sent.filter(h => h.method === 'PUT').length, 0);
});

test('failed review submissions neither refresh, retry nor probe the account with a follow-up GET', async t => {
  const { commands, open, state, target, sent } = await fixture(t, { install: true });
  const review = await target();
  const secret = 'sensitive-body-and-token';
  const cases = [
    () => Response.json({ error: { code: 'TOKEN_EXPIRED', message: secret } }, { status: 401 }),
    () => Response.json({ error: { code: 'BAD_GATEWAY', message: secret } }, { status: 502 }),
    () => Response.json({ private: secret }),
    () => { throw new Error(secret); },
  ];
  for (const fail of cases) {
    const offset = sent.length;
    state.after = hop => hop.method === 'PUT' ? fail() : undefined;
    await assert.rejects(commands['plugin-market:put-my-review'](open().request, review, draft), error => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message + JSON.stringify(error), /sensitive-body-and-token|synthetic-a/);
      return true;
    });
    const hops = sent.slice(offset);
    assert.equal(hops.filter(h => h.method === 'PUT').length, 1);
    assert.equal(hops.at(-1)?.method, 'PUT');
  }
  assert.equal(state.refreshes, 0);
  assert.equal(state.invalidations, 0);
});

test('a commit cannot release a reply across navigation, session invalidation or an owner generation change', async t => {
  const { commands, state, open, sent, target, invalidate, hold } = await fixture(t, { install: true });
  const review = await target();
  for (const transition of ['navigate', 'invalidate', 'change-owner']) {
    const doc = open();
    state.after = hop => {
      if (hop.method !== 'PUT') return;
      hold();
      if (transition === 'navigate') doc.retire();
      else if (transition === 'invalidate') invalidate();
      else commitVolatileAppSession('cloud', owner, true);
    };
    await assert.rejects(commands['plugin-market:put-my-review'](doc.request, review, draft));
    assert.equal(doc.current(), false);
    state.held = false;
  }
  assert.equal(sent.filter(h => h.method === 'PUT').length, 3);
});

test('sign-out cancels the outgoing review even when the old runtime is still referenced', async t => {
  const { commands, open, state, target, sent } = await fixture(t, { install: true });
  const review = await target();
  let signOut = false;
  state.before = hop => {
    if (hop.method !== 'PUT') return;
    commitVolatileAppSession('signed-out');
    signOut = true;
  };
  await assert.rejects(commands['plugin-market:put-my-review'](open().request, review, draft));
  assert.equal(signOut, true);
  assert.equal(sent.filter(h => h.method === 'PUT').length, 0);
});
