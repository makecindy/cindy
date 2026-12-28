import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.js';
import { installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { marketCloneSlug } from '../../../desktop/src/main/plugin-market/sources/index.js';
import { PluginMarketService } from '../../../desktop/src/main/plugin-market/service.js';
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
import { createHostAssemblyContext } from '../assembly/context.js';
import { hostAssemblySources } from '../assembly/wiring/index.js';
import { createHostMarketServiceOwner } from './marketServiceOwner.js';
import { MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL } from '../../../../packages/maker-shared/src/hostMarketInstallProtocol.js';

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

async function fixture(
  t: TestContext,
  options: { install?: boolean; legacy?: boolean; downloadFetch?: typeof fetch; urlOptions?: Services['urlOptions'] } = {},
) {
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
    chromium: { available: false, code: 'CHROMIUM_START_FAILED', message: 'Chromium disabled in marketServiceOwner test' },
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
    if (hop.path.endsWith('/reviews')) return Response.json({
      ...reviews.page, items: reviews.page.items.map((item: object, index: number) => index ? item : { ...item, isMine: true }),
    });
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
  const published: Array<{ channel: string; payload: unknown }> = [];
  const ports: Services = {
    plugins: runtime, profileDir: profile, layout: { version: '1.2.3', configDir: base, packaged: true },
    sessionControlAdmission: session, serverApi, admission: options.legacy ? { profile, assertCurrent: () => lease.assertCurrent() } : lease,
    get currentSessionToken() { return state.token; },
    get account() { return { authenticated: true, realm: state.realm }; },
    get accountUser() { return { id: state.account, membershipKind: 'personal' as const, orgId: null, orgSlug: null }; },
    inputQueue: { profileHoldReason: reason, profileHoldGeneration: () => state.generation },
    hostWriteRefusal: createHostWriteAdmission(reason, () => state.drain).reason,
    ...(options.downloadFetch ? { downloadFetch: options.downloadFetch } : {}),
    ...(options.urlOptions ? { urlOptions: options.urlOptions } : {}),
    publish: (channel, payload) => { published.push({ channel, payload }); },
  };
  const commands = createHostMarketServiceOwner(ports);
  cleanup.after(() => commands.close());
  const target = () => commands['plugin-market:review-target'](open().request, { pluginId: id });
  return { commands, open, state, manager, runtime, sent, target, hold, invalidate, endpoint, ledger, ports, published, lease };
}

test('the thirteen market commands read an admitted profile without ledger recovery or installation writes', async t => {
  const { commands, open, target, sent, runtime } = await fixture(t);
  const { localIcons, ...market } = commands;
  assert.equal(typeof localIcons, 'function');
  const ipcKeys = Object.keys(market).filter(key => key.startsWith('plugin-market:'));
  assert.equal(ipcKeys.length, 13);
  assert.ok(ipcKeys.includes('plugin-market:consume-removal-notice'));
  assert.ok(ipcKeys.includes('plugin-market:snapshot-with-attention'));
  assert.ok(ipcKeys.includes('plugin-market:reviews:v2'));
  assert.ok(ipcKeys.includes('plugin-market:reviews:v3'));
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
  const attentionSnapshot = await commands['plugin-market:snapshot-with-attention'](open().request);
  assert.equal(attentionSnapshot.items[0]?.pluginId, id);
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
  const legacy = await commands['plugin-market:reviews'](open().request, review);
  assert.equal(legacy.summary.count, 5);
  assert.equal('isMine' in legacy.items[0], false);
  const filtered = await commands['plugin-market:reviews:v2'](open().request, review, null, true);
  assert.equal(filtered.summary.count, 5);
  assert.equal('isMine' in filtered.items[0], false);
  const page = await commands['plugin-market:reviews:v3'](open().request, review, null, false);
  assert.equal(page.items[0].isMine, true);
  assert.deepEqual(page.items.slice(1), legacy.items.slice(1));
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

async function localMarket(t: TestContext, options: Parameters<typeof fixture>[1] = {}) {
  const f = await fixture(t, options);
  const source = f.runtime.root('local-source');
  const plugin = path.join(source, 'plugins', ghostId);
  const index = path.join(source, '.agents', 'plugins');
  const file = f.runtime.root('plugin-market', 'sources.v1.json');
  const icon = path.join(plugin, 'icon.png');
  const bytes = Buffer.from('89504e470d0a1a0a121212', 'hex');
  const name = 'team';
  await fs.mkdir(index, { recursive: true });
  await fs.mkdir(plugin, { recursive: true });
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(icon, bytes);
  await fs.writeFile(path.join(plugin, 'main.js'), '');
  await fs.writeFile(path.join(plugin, 'ghost.json'), JSON.stringify({ ...manifest, icon: 'icon.png' }));
  await fs.writeFile(path.join(index, 'marketplace.json'), JSON.stringify({
    name, plugins: [{ name: ghostId, source: 'plugins/' + ghostId }],
  }));
  await fs.writeFile(file, JSON.stringify({ schemaVersion: 1, sources: [{
    name, source: { type: 'local', path: source }, addedAt: '2026-07-30T00:00:00.000Z', lastRevision: null, lastSyncedAt: null,
  }] }));
  async function project() {
    const page = await f.commands['plugin-market:query'](f.open().request, { scope: 'custom', counts: false });
    const item = page.items.find(entry => entry.ghostId === ghostId);
    assert.ok(item?.customIconKey);
    return { pluginId: item.pluginId, expectedIconKey: item.customIconKey };
  }
  const input = await project();
  const dataUrl = 'data:image/png;base64,' + bytes.toString('base64');
  const loaded = { ...input, status: 'loaded', dataUrl };
  const read = (doc = f.open()) => f.commands.localIcons(doc.request, [input]);
  return { ...f, file, plugin, icon, source, input, loaded, read, project };
}

test('local icons read matching custom keys in order without repairing the source store or fetching', async t => {
  const f = await localMarket(t);
  await fs.rename(f.file, f.file + '.bak');
  const wrong = { ...f.input, expectedIconKey: f.input.expectedIconKey.slice(0, -1) + (f.input.expectedIconKey.endsWith('a') ? 'b' : 'a') };
  const inventory = async () => {
    const paths = (await fs.readdir(f.runtime.root(), { recursive: true })).sort();
    return Promise.all(paths.map(async name => {
      const stat = await fs.lstat(f.runtime.root(name), { bigint: true });
      return [name, stat.ino, stat.ctimeNs, stat.size];
    }));
  };
  const before = await inventory();
  const doc = f.open();
  assert.deepEqual(await f.commands.localIcons(doc.request, [wrong, f.input]), [{ ...wrong, status: 'missing' }, f.loaded]);
  assert.ok(doc.current());
  assert.deepEqual(await inventory(), before);
  assert.equal(f.sent.length, 0);
  await assert.rejects(f.commands.localIcons(f.open().request, Array(9).fill(f.input)), { code: 'INVALID_PARAMS' });
  await assert.rejects(f.commands.localIcons(f.open().request, [f.input, { ...wrong, expectedIconKey: 'bad' }]), { code: 'INVALID_PARAMS' });
});

test('local icons share a two-batch gate and isolate each authenticated document', async t => {
  const f = await localMarket(t);
  const first = f.open();
  const second = f.open();
  const a = f.read(first);
  const b = f.read(second);
  const extra = f.read();
  first.retire();
  await Promise.all([
    assert.rejects(a),
    assert.rejects(extra, { code: 'PRECONDITION_FAILED' }),
    b.then(result => assert.deepEqual(result, [f.loaded])),
  ]);
  assert.equal(first.current(), false);
  assert.equal(second.current(), true);
  assert.deepEqual(await f.read(), [f.loaded]);
  second.abort.abort();
  assert.equal(second.current(), false);
});

test('a completed local icon read survives only a hold on the same delivery lease', async t => {
  const f = await localMarket(t);
  const doc = f.open();
  const read = PluginMarketService.prototype.localIcons;
  const probe = t.mock.method(PluginMarketService.prototype, 'localIcons', async function (
    this: PluginMarketService, input: Parameters<typeof read>[0],
  ) {
    const result = await read.call(this, input);
    f.hold();
    return result;
  });
  assert.deepEqual(await f.read(doc), [f.loaded]);
  assert.equal(doc.current(), true);
  await assert.rejects(f.read());
  assert.equal(probe.mock.callCount(), 1);
  f.state.held = false;
  assert.equal(doc.current(), true);
  f.state.active = false;
  assert.equal(doc.current(), false);
});

test('legacy icon readers retain strict admission through delivery', async t => {
  const f = await localMarket(t, { legacy: true });
  const doc = f.open();
  assert.deepEqual(await f.read(doc), [f.loaded]);
  f.hold();
  assert.equal(doc.current(), false);
});

test('local icons are tied to the installation that issued the key even before the next dispatch', async t => {
  const f = await localMarket(t, { install: true });
  const doc = f.open();
  assert.deepEqual(await f.read(doc), [f.loaded]);
  await f.manager.runExclusiveMutation(async () => {});
  assert.equal(doc.current(), false);
  await assert.rejects(f.read(), { code: 'PRECONDITION_FAILED' });
  const next = await f.project();
  assert.deepEqual(await f.commands.localIcons(f.open().request, [next]), [{ ...f.loaded, ...next }]);
});

test('a second document requesting detail after installation changes cannot renew the first icon key', async t => {
  const f = await localMarket(t, { install: true });
  const first = f.open();
  const second = f.open();
  assert.deepEqual(await f.read(first), [f.loaded]);
  await f.manager.runExclusiveMutation(async () => {});
  const detail = await f.commands['plugin-market:detail'](second.request, f.input.pluginId, { includeReadme: false });
  assert.ok(detail.customIconKey);
  const next = { pluginId: detail.pluginId, expectedIconKey: detail.customIconKey };
  assert.notEqual(next.expectedIconKey, f.input.expectedIconKey);
  assert.deepEqual(await f.commands.localIcons(second.request, [next]), [{ ...f.loaded, ...next }]);
  await assert.rejects(f.read(first), { code: 'PRECONDITION_FAILED' });
});

test('a missing or replaced installation projection denies a local icon reply even without a revision bump', async t => {
  const f = await localMarket(t, { install: true });
  const doc = f.open();
  assert.deepEqual(await f.read(doc), [f.loaded]);
  const installed = f.manager.readUninstallRoster()!.find(ghost => ghost.manifest.id === ghostId)!;
  await fs.rename(installed.dir, installed.dir + '.retired');
  await fs.cp(installed.dir + '.retired', installed.dir, { recursive: true });
  assert.equal(doc.current(), false);
  await assert.rejects(f.read());
  const mock = t.mock.method(f.manager, 'readUninstallRoster', () => null);
  await assert.rejects(f.read());
  mock.mock.restore();
});

test('a later source directory swap invalidates the registered local icon delivery', async t => {
  const f = await localMarket(t);
  const doc = f.open();
  assert.deepEqual(await f.read(doc), [f.loaded]);
  await fs.rename(f.source, f.source + '.old');
  await fs.mkdir(f.source);
  assert.equal(doc.current(), false);
});

test('an escaped plugin directory never supplies local icon bytes', async t => {
  const f = await localMarket(t);
  const outside = f.runtime.root('other-plugin');
  await fs.rename(f.plugin, outside);
  await fs.symlink(outside, f.plugin, process.platform === 'win32' ? 'junction' : 'dir');
  const result = await f.read();
  assert.notEqual(result[0]?.status, 'loaded');
  assert.equal(f.sent.length, 0);
});

test('local icon replies cannot survive a session change, caller revocation or sign-out', async t => {
  const f = await localMarket(t);
  const invoke = async () => {
    const doc = f.open();
    assert.deepEqual(await f.read(doc), [f.loaded]);
    return doc;
  };
  const a = await invoke();
  f.invalidate();
  assert.equal(a.current(), false);
  const b = await invoke();
  f.state.revoked = true;
  assert.equal(b.current(), false);
  await assert.rejects(f.read());
  f.state.revoked = false;
  const c = await invoke();
  commitVolatileAppSession('signed-out');
  assert.equal(c.current(), false);
  await assert.rejects(f.read());
});

test('the opened source plugin and icon remain pinned through delivery', async t => {
  const f = await localMarket(t);
  const doc = f.open();
  assert.deepEqual(await f.read(doc), [f.loaded]);
  await fs.rename(f.plugin, f.plugin + '.old');
  await fs.mkdir(f.plugin);
  for (const leaf of ['ghost.json', 'icon.png', 'main.js']) {
    await fs.rename(path.join(f.plugin + '.old', leaf), path.join(f.plugin, leaf));
  }
  assert.equal(doc.current(), false);
  const second = f.open();
  const input = await f.project();
  assert.equal((await f.commands.localIcons(second.request, [input]))[0]?.status, 'loaded');
  await fs.rename(f.icon, f.icon + '.old');
  await fs.writeFile(f.icon, 'replacement');
  assert.equal(second.current(), false);
  assert.equal((await f.commands.localIcons(f.open().request, [input]))[0]?.status, 'missing');
});

test('a projection change after reading bytes aborts the batch before it can return', async t => {
  const f = await localMarket(t);
  const read = PluginMarketService.prototype.localIcons;
  t.mock.method(PluginMarketService.prototype, 'localIcons', async function (
    this: PluginMarketService, input: Parameters<typeof read>[0],
  ) {
    const result = await read.call(this, input);
    assert.equal(result[0]?.status, 'loaded');
    await fs.rename(f.file, f.file + '.old');
    return result;
  });
  await assert.rejects(f.read(), { code: 'PRECONDITION_FAILED' });
});

test('a marketplace index replacement invalidates icons even when the plugin files survive', async t => {
  const f = await localMarket(t);
  const doc = f.open();
  assert.deepEqual(await f.read(doc), [f.loaded]);
  await fs.writeFile(path.join(f.source, '.agents', 'plugins', 'marketplace.json'), JSON.stringify({ name: 'team', plugins: [] }));
  assert.equal(doc.current(), false);
  assert.deepEqual(await f.read(), [{ ...f.input, status: 'missing' }]);
});

test('a higher priority marketplace index invalidates a pending icon delivery', async t => {
  const f = await localMarket(t);
  const primary = path.join(f.source, '.agents', 'plugins', 'marketplace.json');
  const fallback = path.join(f.source, '.claude-plugin', 'marketplace.json');
  await fs.mkdir(path.dirname(fallback));
  await fs.rename(primary, fallback);
  const doc = f.open();
  assert.deepEqual(await f.read(doc), [f.loaded]);
  const lower = path.join(f.source, '.cursor-plugin', 'marketplace.json');
  await fs.mkdir(path.dirname(lower));
  await fs.writeFile(lower, JSON.stringify({ name: 'team', plugins: [] }));
  assert.ok(doc.current());
  await fs.writeFile(primary, JSON.stringify({ name: 'team', plugins: [] }));
  assert.equal(doc.current(), false);
  assert.deepEqual(await f.read(), [{ ...f.input, status: 'missing' }]);
});

test('a file link outside the source cannot be followed for an icon', async t => {
  const f = await localMarket(t);
  const other = f.runtime.root('outside.png');
  await fs.rename(f.icon, other);
  await fs.link(other, f.icon);
  assert.notEqual((await f.read())[0]?.status, 'loaded');
  assert.equal(f.sent.length, 0);
});

test('an expired or absent origin is rejected before the market reads icons', async t => {
  const f = await localMarket(t);
  const read = t.mock.method(PluginMarketService.prototype, 'localIcons');
  const invoke = (request: HostIpcHandlerContext) => f.commands.localIcons(request, [f.input]);
  const first = f.open();
  await assert.rejects(invoke({ ...first.request }));
  const second = f.open();
  Object.assign(second.request, { caller: 'remote' });
  await assert.rejects(invoke(second.request));
  first.retire();
  await assert.rejects(f.read(first));
  f.hold();
  await assert.rejects(f.read());
  f.state.held = false;
  f.state.active = false;
  await assert.rejects(f.read());
  assert.equal(read.mock.callCount(), 0);
});

test('an offline git marketplace uses its selected checkout and retires the reply on a pointer change', async t => {
  const f = await localMarket(t);
  const name = 'team';
  const source = { type: 'git' as const, url: 'https://fixture.invalid/team.git', sparsePaths: [] };
  const slot = f.runtime.root('plugin-market', 'sources', marketCloneSlug(name, source));
  await fs.mkdir(path.join(slot, 'versions'), { recursive: true });
  await fs.rename(f.source, path.join(slot, 'versions', 'first'));
  await fs.writeFile(path.join(slot, 'current'), 'first');
  await fs.writeFile(f.file, JSON.stringify({ schemaVersion: 1, sources: [{
    name, source, addedAt: '2026-07-30T00:00:00.000Z', lastRevision: 'a'.repeat(40), lastSyncedAt: null,
  }] }));
  const detail = await f.commands['plugin-market:detail'](f.open().request, f.input.pluginId, { includeReadme: false });
  assert.ok(detail.customIconKey);
  const icon = { pluginId: detail.pluginId, expectedIconKey: detail.customIconKey };
  const doc = f.open();
  assert.deepEqual(await f.commands.localIcons(doc.request, [icon]), [{ ...f.loaded, ...icon }]);
  assert.ok(doc.current());
  await fs.writeFile(path.join(slot, 'current'), 'other');
  assert.equal(doc.current(), false);
  assert.equal(f.sent.length, 0);
});

test('the original document and its market must survive the last await even under a hold', async t => {
  const f = await localMarket(t);
  const read = PluginMarketService.prototype.localIcons;
  let retire = () => {};
  t.mock.method(PluginMarketService.prototype, 'localIcons', async function (
    this: PluginMarketService, input: Parameters<typeof read>[0],
  ) {
    const result = await read.call(this, input);
    f.hold();
    retire();
    return result;
  });
  for (const end of ['document', 'lease', 'session', 'owner']) {
    const doc = f.open();
    retire = () => {
      if (end === 'document') doc.retire();
      if (end === 'lease') f.state.active = false;
      if (end === 'session') f.invalidate();
      if (end === 'owner') commitVolatileAppSession('cloud', owner, true);
    };
    await assert.rejects(f.read(doc));
    assert.equal(doc.current(), false);
    f.state.active = true;
    f.state.held = false;
  }
});

for (const change of ['same', 'endpoint', 'organization'] as const) {
  test(`one market writer stays exclusive when the catalog identity is ${change}`, async t => {
    const { commands, endpoint, ports } = await fixture(t);
    const entered = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const order: string[] = [];
    const first = commands.withWriteLock(async () => {
      order.push('first-enter');
      entered.resolve();
      await unblock.promise;
      order.push('first-leave');
    });
    await entered.promise;
    const original = ports.accountUser;
    let second: Promise<void> | undefined;
    try {
      if (change === 'endpoint') await endpoint('https://replacement.invalid');
      if (change === 'organization') {
        Object.defineProperty(ports, 'accountUser', {
          configurable: true,
          get: () => ({ ...original, membershipKind: 'organization', orgId: 'other', orgSlug: 'other' }),
        });
      }
      second = commands.withWriteLock(async () => { order.push('second-enter'); });
      await new Promise<void>(done => setImmediate(done));
    } finally {
      unblock.resolve();
      await Promise.all([first, second]);
    }
    assert.deepEqual(order, ['first-enter', 'first-leave', 'second-enter']);
  });
}

test('a replaced catalog drops its queued writes and the replacement waits for the failing writer', async t => {
  const { commands, endpoint } = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const order: string[] = [];
  const running = commands.withWriteLock(async () => {
    order.push('first-enter');
    entered.resolve();
    await unblock.promise;
    order.push('first-leave');
    throw new Error('expected failure');
  });
  const runningRejected = assert.rejects(running, /expected failure/);
  await entered.promise;
  const stale = commands.withWriteLock(async () => { order.push('stale'); }).then(() => false, () => true);
  await endpoint('https://replacement.invalid');
  const next = commands.withWriteLock(async () => { order.push('new'); });
  await new Promise<void>(done => setImmediate(done));
  unblock.resolve();
  await Promise.all([runningRejected, next]);
  assert.equal(await stale, true);
  assert.deepEqual(order, ['first-enter', 'first-leave', 'new']);
});

test('closing the market waits for the previous catalog writer and refuses new catalogs', async t => {
  const { commands, endpoint } = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const first = commands.withWriteLock(async () => { entered.resolve(); await unblock.promise; });
  await entered.promise;
  await endpoint('https://replacement.invalid');
  const second = commands.withWriteLock(async () => {}).catch(() => {});
  let closed = false;
  const closing = commands.close().then(() => { closed = true; });
  await new Promise<void>(done => setImmediate(done));
  const early = closed;
  unblock.resolve();
  await Promise.all([first, second, closing]);
  assert.equal(early, false);
  assert.equal(closed, true);
  await assert.rejects(async () => commands.withWriteLock(async () => {}));
});

async function heldUpdateFixture(t: TestContext) {
  const pkgDir = await fs.mkdtemp(path.join(os.tmpdir(), 'market-attention-pkg-'));
  t.after(() => fs.rm(pkgDir, { recursive: true, force: true }));
  const nextReleaseId = 'c' + '2'.repeat(24);
  const upgradedManifest = { ...manifest, version: '2.0.0', fs: true };
  const upgradedBytes = await fs.readFile(
    await writeTestCindyPackage(path.join(pkgDir, 'upgraded.cindy'), upgradedManifest, { 'main.js': '' }),
  );
  const upgradedSha = createHash('sha256').update(upgradedBytes).digest('hex');
  const f = await fixture(t, {
    install: true,
    downloadFetch: async () => new Response(upgradedBytes),
    urlOptions: () => ({ developmentObjectOrigin: 'https://objects.invalid' }),
  });
  const { commands, state, published } = f;
  let current: typeof f.runtime | null = f.runtime;
  const { listUpdateAttention } = createHostAssemblyContext(hostAssemblySources({
    ...f.ports,
    get plugins() { return current; },
    taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, profileHoldGeneration: f.ports.inputQueue.profileHoldGeneration },
    generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} },
    profileHolds: {}, hostLog: log, ownerBoundary: {}, interactionBroker: {},
  } as unknown as Parameters<typeof hostAssemblySources>[0]));
  const upgradedPlugin = {
    id, ghostId, scope: 'public', publisherKind: 'official', namespace: null, organizationId: null, defaultInstall: false,
    name: upgradedManifest.name, description: null, author: null,
    currentRelease: {
      id: nextReleaseId, version: '2.0.0', sha256: upgradedSha,
      sizeBytes: upgradedBytes.length, publishedAt: '2026-07-24T00:00:00.000Z',
    },
  };
  state.after = (hop) => {
    if (hop.path === '/api/plugins/resolve') {
      const targets = (hop.body as { targets: { key: string }[] }).targets;
      return Response.json({
        schemaVersion: 2,
        results: targets.map(({ key }) => ({ key, status: 'available', plugin: upgradedPlugin, matchesQuery: true })),
      });
    }
    if (hop.path === '/api/plugins/catalog' || hop.path === '/api/plugins') {
      return Response.json({ schemaVersion: 2, plugins: [upgradedPlugin], nextCursor: null, counts: null });
    }
    if (hop.path === '/api/plugins/' + id) {
      return Response.json({
        schemaVersion: 2,
        plugin: { ...upgradedPlugin, currentRelease: { ...upgradedPlugin.currentRelease, manifest: { ...upgradedManifest, namespace: null } } },
      });
    }
    if (hop.path === `/api/plugins/${id}/releases/${nextReleaseId}/download`) {
      return Response.json({
        url: 'https://objects.invalid/upgraded.cindy',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        pluginId: id,
        ghostId,
        releaseId: nextReleaseId,
        namespace: null,
        sizeBytes: upgradedBytes.length,
        sha256: upgradedSha,
      });
    }
  };

  assert.deepEqual(listUpdateAttention(), []);
  await commands.reconcileServerRemovals({ trigger: 'owner-ready' });

  assert.deepEqual(listUpdateAttention(), [{
    source: 'server',
    pluginId: id,
    releaseKey: nextReleaseId,
    contentKey: nextReleaseId,
  }]);
  assert.ok(published.some(event => event.channel === MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL));

  return { ...f, listUpdateAttention, setRuntime(value: typeof current) { current = value; } };
}

test('only the attention snapshot exposes the rendered release identity', async t => {
  const { commands, open, listUpdateAttention } = await heldUpdateFixture(t);
  const original = await commands['plugin-market:snapshot'](open().request);
  const enriched = await commands['plugin-market:snapshot-with-attention'](open().request);
  const [hold] = listUpdateAttention();
  assert.ok(hold);
  const item = original.items.find(candidate => candidate.pluginId === hold.pluginId);
  assert.equal(item?.installState, 'update-available');
  assert.equal(item?.automaticUpdateContentKey, undefined);
  assert.deepEqual(enriched.items.find(candidate => candidate.pluginId === hold.pluginId), {
    ...item, automaticUpdateContentKey: hold.contentKey,
  });
});

test('assembled attention reads follow the active runtime and release a closed catalog', async t => {
  const { commands, listUpdateAttention, runtime, setRuntime } = await heldUpdateFixture(t);
  setRuntime(null);
  assert.deepEqual(listUpdateAttention(), []);
  setRuntime(runtime);
  assert.equal(listUpdateAttention().length, 1);
  await commands.close();
  assert.deepEqual(listUpdateAttention(), []);
});

test('organization access errors leave a public plugin confirmation visible through the Host assembly', async t => {
  const { commands, state, open, listUpdateAttention } = await heldUpdateFixture(t);
  const initial = listUpdateAttention();
  state.after = () => Response.json({
    schemaVersion: 2, plugins: [], nextCursor: null, counts: null, currentOrganization: { organizationId: 'org-1', orgSlug: 'acme', pluginPrefix: 'acme' },
    organizationAccessError: { code: 'PLUGIN_NAMESPACE_CONFIG_REQUIRED', message: 'Organization unavailable' },
  });
  const result = await commands['plugin-market:query'](open().request, { counts: false });
  assert.equal(result.organizationAccessError, 'PLUGIN_NAMESPACE_CONFIG_REQUIRED');
  assert.deepEqual(listUpdateAttention(), initial);
});

test('foreground catalog failures and recovery update the background attention owner', async t => {
  const { commands, state, open, listUpdateAttention } = await heldUpdateFixture(t);
  const healthy = state.after;
  const initial = listUpdateAttention();
  state.after = () => new Response(null, { status: 503 });
  await commands['plugin-market:query'](open().request, { counts: false });
  assert.deepEqual(listUpdateAttention(), [{ ...initial[0], sourceUnavailable: true }]);
  state.after = healthy;
  const recovered = await commands['plugin-market:query'](open().request, { counts: false });
  assert.equal(recovered.unavailableReason, null);
  assert.deepEqual(listUpdateAttention(), initial);
});

test('an older foreground discovery cannot prune a newer background consent hold', async t => {
  const { commands, state, open, listUpdateAttention } = await heldUpdateFixture(t);
  const healthy = state.after!;
  for (let i = 0; i < 5; i++) await commands['plugin-market:snapshot'](open().request);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let blocked = false;
  state.after = async hop => {
    const response = await healthy(hop);
    if (!blocked && (hop.path === '/api/plugins' || hop.path === '/api/plugins/resolve')) {
      blocked = true;
      entered.resolve();
      await release.promise;
    }
    return response;
  };
  const stale = commands['plugin-market:snapshot'](open().request);
  await entered.promise;
  const v3 = 'c' + '3'.repeat(24);
  state.after = async hop => {
    const response = await healthy({ ...hop, path: hop.path.replace(v3, 'c' + '2'.repeat(24)) });
    if (!response) return response;
    const value = await response.json() as Record<string, unknown>;
    if (hop.path.includes('/download')) value.releaseId = v3;
    const update = (candidate: unknown) => {
      const plugin = candidate as { currentRelease?: { id: string; version: string } };
      if (plugin.currentRelease) Object.assign(plugin.currentRelease, { id: v3 });
    };
    if (Array.isArray(value.plugins)) value.plugins.forEach(update);
    if (value.plugin) update(value.plugin);
    if (Array.isArray(value.results)) value.results.forEach(result => update(result.plugin));
    return Response.json(value);
  };
  try {
    await commands.reconcileServerRemovals({ trigger: 'owner-ready' });
    assert.equal(listUpdateAttention()[0]?.releaseKey, v3);
  } finally {
    release.resolve();
  }
  await stale;
  assert.equal(listUpdateAttention()[0]?.releaseKey, v3);
});

test('a successful local-file replacement clears the old market hold and a rejected update preserves it', async t => {
  const { runtime, manager, lease, ledger, published, listUpdateAttention } = await heldUpdateFixture(t);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'market-attention-local-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = await writeTestCindyPackage(path.join(dir, 'local.cindy'), { ...manifest, version: '3.0.0' }, { 'main.js': '' });
  const inspected = await manager.inspect(file);
  assert.ok(!('rejection' in inspected));
  const [ghost] = manager.listReadOnly();
  assert.ok(ghost);
  const installed = ledger.installationForPlugin({ ghostId, namespace: null });
  assert.ok(installed);
  ledger.upsertInstallation({ ...installed, source: 'local-market', sourceKey: 'fixture-local-market' });
  const lifecycle = createHostPluginLifecycle({ runtime, log, seedRoots: () => [], provisionIdentity: () => null,
    packaged: true, admission: () => lease });
  manager.configureSourceArchive({
    captureArchiveAdmission: () => () => lease.assertCurrent(),
    settleMarketReplacement: (runtimeId, change, revision, check) =>
      ledger.settleReplacedRoute(runtimeId, change, revision, owner, check),
    async onArchiveSourceState() {},
    async onCommittedSourceArchive() {},
  });
  const selection = {
    expectedInstalledInstanceId: installedGhostStoragePart(ghost),
    expectedInstalledApproval: ghostInstallApprovalToken(ghost.approval),
    expectedPackageSha256: inspected.packageSha256,
  };
  const initial = listUpdateAttention();
  assert.equal(initial.length, 1);
  const eventCount = () => published.filter(event => event.channel === MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL).length;
  const before = eventCount();
  await assert.rejects(lifecycle.update(file, selection, async () => false));
  assert.deepEqual(listUpdateAttention(), initial);
  assert.equal(eventCount(), before);
  const result = await lifecycle.update(file, selection, async () => true);
  assert.equal(result.ghost.manifest.version, '3.0.0');
  assert.equal(ledger.installationForPlugin({ ghostId, namespace: null })?.installed, false);
  assert.deepEqual(listUpdateAttention(), []);
  assert.equal(eventCount(), before + 1);
});

test('successful Host market uninstall clears its consent hold and publishes the change', async t => {
  const { listUpdateAttention, runtime, manager, lease, ledger, published } = await heldUpdateFixture(t);
  const db = { drizzle: {
    select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  } } as unknown as Parameters<typeof setCurrentDbClient>[0];
  setCurrentDbClient(db, owner);
  t.after(() => clearCurrentDbClient(db));
  const lifecycle = createHostPluginLifecycle({ runtime, log, seedRoots: () => [], provisionIdentity: () => null,
    packaged: true, admission: () => lease });
  const [ghost] = manager.listReadOnly();
  assert.ok(ghost);
  const confirmed = {
    owner: getActiveDataOwnerPushStamp(),
    physicalId: installedGhostPhysicalRelId(ghost),
    approval: ghostInstallApprovalToken(ghost.approval),
    version: ghost.manifest.version,
  };
  const eventCount = () => published.filter(event => event.channel === MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL).length;
  const before = eventCount();
  await assert.rejects(lifecycle.uninstallMarket(id, { ...confirmed, version: '0.0.0' }));
  assert.equal(listUpdateAttention().length, 1);
  assert.equal(eventCount(), before);
  assert.deepEqual(await lifecycle.uninstallMarket(id, confirmed), { ok: true });
  assert.equal(ledger.installationForPlugin({ ghostId, namespace: null })?.installed, false);
  assert.deepEqual(listUpdateAttention(), []);
  assert.equal(eventCount(), before + 1);
});

test('reconcileServerRemovals keeps consent holds until the manual market install completes', async t => {
  const { commands, state, published, listUpdateAttention, ledger } = await heldUpdateFixture(t);
  state.active = false;
  assert.deepEqual(listUpdateAttention(), []);
  state.active = true;

  await commands.withWriteLock(async () => {
    const eventCount = () => published.filter(event => event.channel === MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL).length;
    const before = eventCount();
    commands.settleManualMarketInstall(id, true);
    assert.equal(listUpdateAttention().length, 1);
    assert.equal(eventCount(), before);

    const installed = ledger.installationForPlugin({ ghostId, namespace: null });
    assert.ok(installed);
    ledger.upsertInstallation({ ...installed, releaseId: 'c' + '2'.repeat(24), version: '2.0.0' });
    commands.settleManualMarketInstall(id, false);
    assert.deepEqual(listUpdateAttention(), []);
    assert.equal(eventCount(), before + 1);

    commands.settleManualMarketInstall(id, false);
    assert.equal(eventCount(), before + 1);
  });
});


test('replacing a market source retains the old hold until installation completes', async t => {
  const { commands, manager, listUpdateAttention } = await heldUpdateFixture(t);
  const [ghost] = manager.listReadOnly();
  assert.ok(ghost);
  const runtimeId = installedGhostStoragePart(ghost);
  commands.settleManualMarketInstall('different-source-plugin', true, runtimeId);
  assert.equal(listUpdateAttention().length, 1);
  commands.settleManualMarketInstall('different-source-plugin', false, 'another-runtime');
  assert.equal(listUpdateAttention().length, 1);
  commands.settleManualMarketInstall('different-source-plugin', false, runtimeId);
  assert.deepEqual(listUpdateAttention(), []);
});
