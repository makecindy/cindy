import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { User } from '../../../desktop/src/shared/authUser.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { wave4PluginLifecycle } from './wave4-plugin-lifecycle.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchThreeSources, batchOneSources } from './wiring/services.js';

const entries = HOST_IPC_FAMILIES['wave4-plugin-lifecycle'];
const overview = 'plugin-contributions:list';
const query = { query: '', filter: 'all' };
const lifetime = 'internal:document-lifetime';

const PLUGIN = 'plugin-1';
const T0 = '2026-12-01T00:00:00.000Z';

async function marketplace(t: TestContext) {
  const hits: string[] = [];
  let origin = '';
  const revision = { releaseId: 'release-1', sha256: 'a'.repeat(64), displayUpdatedAt: T0 };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, origin);
    const route = url.pathname.replace('/api/plugin-contributions', '');
    req.resume();
    const method = req.method;
    hits.push(method + ' ' + route);
    const envelope = { subject: { authority: origin, membershipId: 'fixture' }, queriedAt: T0 };
    const submission = { submissionId: 'submission-1', releaseId: revision.releaseId, version: '1.0.0', submittedAt: T0,
      publishSource: 'member_upload', source: 'manual', revision, revisionState: 'current',
      reviewStatus: 'pending', decidedAt: null, reason: null, actions: { canCancelReview: true } };
    const plugin = { pluginId: PLUGIN, ghostId: 'sample', scope: 'public', namespace: null, name: 'Sample', description: null,
      icon: null, market: { pluginStatus: 'active', currentRelease: null, available: false, unavailableReason: 'not_listed' },
      latestSubmission: submission, updatedAt: T0, actions: { canSubmit: true, canViewMarket: false } };
    function send(value: object, status = 200) {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    }
    if (route === '/.well-known/openid-configuration') return send({ issuer: origin });
    if (req.headers.authorization !== 'Bearer ' + token(origin, 'fixture', 'personal')) return send({}, 401);
    if (route === '/changes') return send({ ...envelope, changedAt: T0, eventCount: 1, readUpdatedAt: T0 });
    if (route === '/review-reads') return send({ ...envelope, readUpdatedAt: T0,
      reads: method === 'PUT' ? { [PLUGIN]: JSON.stringify(['event', 'disabled', T0]) } : {} });
    if (method === 'POST' && route === '/plugins/' + PLUGIN + '/releases/release-1/cancel-review')
      return send({ ...envelope, pluginId: PLUGIN, submission: { ...submission, reviewStatus: 'cancelled', decidedAt: T0,
        cancelledAt: T0, actions: { canCancelReview: false } } });
    if (route === '/plugins') return send({ ...envelope, plugins: [plugin], nextCursor: null });
    if (route === '/plugins/' + PLUGIN) return send({ ...envelope, plugin, latestSubmissionContent: null,
      history: { events: [{ eventId: 'event', type: 'disabled', at: T0, releaseId: null, version: null,
        submissionId: null, revision: null, reason: null }], nextCursor: null } });
    if (route === '/plugins/' + PLUGIN + '/releases') return send({ ...envelope, releases: [submission], nextCursor: null });
    if (route === '/plugins/' + PLUGIN + '/submissions/submission-1') return send({ ...envelope, submission, content: null,
      receipt: { submissionId: submission.submissionId, operationId: 'operation', pluginId: PLUGIN, releaseId: revision.releaseId,
        ghostId: plugin.ghostId, version: submission.version, source: 'manual', submittedAt: T0,
        uploadedPackage: { sha256: revision.sha256, sizeBytes: 256 }, releaseRevision: revision, outcome: 'submitted_for_review' } });
    send({}, 404);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  return { origin, hits };
}

function token(issuer: string, sub: string, ctx: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ iss: issuer, sub, ctx })}.sig`;
}

function member(id: string, kind: 'personal' | 'org'): User {
  return {
    id, name: id, avatar: null, email: null, defaultModel: 'fixture', defaultEffort: 'medium',
    membershipKind: kind, membershipRole: 'member', orgId: kind === 'org' ? 'org-1' : null,
    orgName: kind === 'org' ? 'Acme' : null, orgSlug: kind === 'org' ? 'acme' : null, orgLogoUrl: null, passportId: 'passport',
  };
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const remote = await marketplace(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);
  const root = fs.realpathSync.native(await mkdtemp(path.join(tmpdir(), 'plugin-lifecycle-')));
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
  await mkdir(ownerScopedUserDataPath(), { recursive: true });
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
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: 'fixture', trustedSeedRoots: [] });
  t.after(() => manager.disposeNotificationIndex());
  async function install(id: string) {
    const pkg = await writeTestCindyPackage(path.join(root, id + '.cindy'), { schemaVersion: 3,
      minCindyVersion: '0.1.61', id, name: id, kind: 'chip', version: '1.0.0', entry: 'main.js', settingsHtml: 'settings.html',
      network: { hosts: ['api.example.invalid'], secrets: [{ key: 'token', label: 'Test',
        inject: { header: 'Authorization', format: 'Bearer {value}' } }] },
      tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] }, { 'main.js': 'export default 1;', 'settings.html': '<main></main>' });
    const installed = await manager.install(pkg, { namespace: 'local', uiCapabilityApproved: true });
    assert.ok(!('rejection' in installed), JSON.stringify(installed));
    return installedGhostStoragePart(installed.ghost);
  }
  await install('sample');
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const runtime = await createHostPluginRuntime({ profileDir: profile, ownerId: 'fixture', manager, credentials,
    isProfileHeld: () => state.held, assertWritable: authority.assertWritable,
    getLoginEmail: () => null, getSession: () => undefined, requestFileConfirmation: async () => assert.fail(),
    invalidateFileConfirmations() {}, publish() {}, modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
  });
  t.after(() => runtime.close());
  const services = { plugins: runtime, profileDir: profile, captureWave4: owners.capture, admission: occupancy.admission,
    taskWriteAdmission: authority, generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} }, inputQueue: { profileHoldGeneration: authority.profileHoldGeneration },
    runtime: { owner: owner.dataOwnerId }, layout, account: { realm: 'global', authenticated: true }, currentSessionToken: token(remote.origin, 'fixture', 'personal'),
    accountUser: member('fixture', 'personal'), eventHub: createEventHub(), hostWriteRefusal: () => state.held ? 'held' : null, profileHolds: {}, hostLog: { warn: (message: string) => context.diagnostic(message) }, ownerBoundary: {}, interactionBroker: {} };
  const source = { plugins: () => services.plugins, current: () => state.leaseCurrent };
  const start = await owners.beginStartup();
  const third = batchThreeSources(services as never, { ...source, layout, idleMaintenance: () => null } as never);
  start({ ...source, rotate: async () => assert.fail(), im: { official: () => null },
    batch: batchOneSources(services as never, source as never),
    third: { ...third, plugin: life => ({ ...third.plugin(life), pluginEndpoint: () => remote.origin, authEndpoint: () => remote.origin }) },
  });
  t.after(owners.retire);
  const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
  const bound = wave4PluginLifecycle.bind(assembly);
  let afterRead: (() => void | Promise<void>) | undefined;
  const route = createHostIpcRoute({ entries, instanceId, readOwnerStamp: readOwner,
    assertWritable: authority.assertWritable, bindings: Object.fromEntries(
      entries.map(({ channel }) => [channel, async (args: readonly unknown[], request: Parameters<typeof bound[string]>[1]) => {
        const value = await bound[channel]!(args, request);
        await afterRead?.();
        return value;
      }])) });
  const serverToken = randomUUID();
  const server = createHostServer({ token: serverToken, instanceId, ipcRoute: route, events: createEventHub(), isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner, connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function window() {
    const doc = randomUUID(), connection = randomUUID();
    const headers = { authorization: 'Bearer ' + serverToken, 'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connection, 'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = (channel: string, body: object, signal?: AbortSignal, document = doc) => fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
      method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': document, 'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]) },
      body: JSON.stringify({ ...body, owner }), signal,
    });
    assert.equal((await post(overview, { args: [query] })).status, 403);
    assert.equal((await route.handle({ channel: overview, caller: 'device', headers, body: { args: [query], owner } })).status, 403);
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject,
      onEvent() {}, onState(s) { if (s.status === 'connected') ready.resolve(); } });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    return { ticket, post, call: (channel: string, ...args: unknown[]) => post(channel, { args, documentTicket: ticket }), read: (signal?: AbortSignal) => post(overview, { args: [query], documentTicket: ticket }, signal),
      retire: () => post(lifetime, { operation: 'retire', ticket }) };
  }
  return { state, window, root, profile, remote, release: occupancy.release,
    afterRead(fn?: () => void | Promise<void>) { afterRead = fn; } };
}


test('native contribution lifecycle uses its original window, installation and account', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  async function invoke(action: string, ...args: unknown[]) {
    const response = await a.call('plugin-contributions:' + action, ...args);
    const body = await response.json();
    assert.equal(response.status, 200, action + ': ' + JSON.stringify(body));
    return body.result;
  }
  assert.equal((await b.post(overview, { args: [query], documentTicket: a.ticket })).status, 403);
  assert.equal((await invoke('list', query)).plugins[0].pluginId, PLUGIN);
  assert.equal((await invoke('detail', { pluginId: PLUGIN })).plugin.name, 'Sample');
  const submission = await invoke('submission', { pluginId: PLUGIN, submissionId: 'submission-1' });
  assert.equal(submission.uploadedSizeBytes, 256);
  f.afterRead(() => { f.state.held = true; f.state.generation++; });
  const release = (await invoke('releases', { pluginId: PLUGIN })).releases[0];
  assert.equal(release.submissionId, 'submission-1');
  assert.ok(f.remote.hits.every(hit => hit.startsWith('GET ')));
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(trace.first.some(ms => ms > 0));
    t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
  }
});

test('only the original document can receive a query response', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  const cancel = new AbortController();
  f.afterRead(() => cancel.abort());
  await assert.rejects(a.read(cancel.signal), { name: 'AbortError' });
  f.afterRead(async () => { assert.equal((await a.retire()).status, 200); });
  assert.notEqual((await a.read()).status, 200);
  f.afterRead();
  const nextDoc = randomUUID();
  const next = await a.post(lifetime, { operation: 'open', born: Date.now() }, undefined, nextDoc);
  assert.equal(next.status, 200);
  const nextTicket = (await next.json()).result;
  assert.equal((await a.post(overview, { args: [query], documentTicket: nextTicket }, undefined, nextDoc)).status, 200);
  assert.notEqual((await a.read()).status, 200);
  assert.equal((await b.read()).status, 200);
  f.afterRead(() => { commitVolatileAppSession('cloud', 'successor', true); });
  assert.notEqual((await b.read()).status, 200);
  commitVolatileAppSession('cloud', 'fixture', true);
  assert.notEqual((await b.read()).status, 200);
});

test('review operations use the same account and dispatch one mutation per action', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  const updates = 'plugin-contributions:review-updates';
  const mark = 'plugin-contributions:mark-review-read';
  const cancel = 'plugin-contributions:cancel-review';
  const { result } = await (await a.call(updates)).json();
  assert.equal(result[0].unread, true);
  const read = { pluginId: PLUGIN, key: result[0].key };
  const input = { pluginId: PLUGIN, release: { releaseId: 'release-1', sha256: 'a'.repeat(64), revision: T0 } };
  assert.equal((await b.post(mark, { args: [read], documentTicket: a.ticket })).status, 403);
  f.state.held = true;
  assert.notEqual((await a.call(mark, read)).status, 200);
  assert.notEqual((await a.call(cancel, input)).status, 200);
  f.state.held = false;
  assert.notEqual((await a.call(cancel, { ...input, release: { ...input.release, sha256: 'bad' } })).status, 200);
  f.afterRead(() => { f.state.held = true; f.state.generation++; });
  const marked = await a.call(mark, read);
  assert.equal(marked.status, 200, await marked.text());
  f.state.held = false;
  const response = await a.call(cancel, input);
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.result.reviewStatus, 'cancelled');
  assert.deepEqual(f.remote.hits.filter(hit => !hit.startsWith('GET ')),
    ['PUT /review-reads', 'POST /plugins/plugin-1/releases/release-1/cancel-review']);
  f.state.held = false;
  f.afterRead(f.release);
  assert.notEqual((await a.call(updates)).status, 200);
});
