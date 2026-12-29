import assert from 'node:assert/strict';
import crypto, { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import type { User } from '../../../desktop/src/shared/authUser.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { wave4PluginAuthorReview } from './wave4-plugin-author-review.js';
import { wave4PluginLifecycle } from './wave4-plugin-lifecycle.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchOneSources, batchThreeSources } from './wiring/services.js';

const authorEntries = HOST_IPC_FAMILIES['wave4-plugin-author-review'];
const lifecycleEntries = HOST_IPC_FAMILIES['wave4-plugin-lifecycle'];
const entries = [...authorEntries, ...lifecycleEntries];
const authorChannel = 'plugin-author:review-updates';
const personalChannel = 'plugin-contributions:review-updates';
const markChannel = 'plugin-contributions:mark-review-read';
const listChannel = 'plugin-contributions:list';
const lifetime = 'internal:document-lifetime';
const PLUGIN = 'plugin-1';
const T0 = '2026-12-01T00:00:00.000Z';

function token(issuer: string, sub: string, ctx: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ iss: issuer, sub, ctx })}.sig`;
}

function member(
  id: string,
  kind: 'personal' | 'org',
  extra: Partial<Pick<User, 'membershipRole' | 'orgId' | 'orgName' | 'orgSlug' | 'passportId'>> = {},
): User {
  return {
    id,
    name: id,
    avatar: null,
    email: null,
    defaultModel: 'fixture',
    defaultEffort: 'medium',
    membershipKind: kind,
    membershipRole: extra.membershipRole ?? 'member',
    orgId: kind === 'org' ? (extra.orgId ?? 'org-1') : null,
    orgName: extra.orgName ?? (kind === 'org' ? 'Acme' : null),
    orgSlug: kind === 'org' ? (extra.orgSlug ?? 'acme') : null,
    orgLogoUrl: null,
    passportId: extra.passportId ?? 'passport-1',
  };
}

async function fixture(context: TestContext, initialUser: User = member('fixture', 'org')) {
  const t = lifoCleanup(context);
  const hits: string[] = [];
  const serverState = {
    changedAt: T0,
    eventCount: 1,
    teamReads: {} as Record<string, string>,
    personalReads: {} as Record<string, string>,
    keySuffix: '',
    eventKey: () => `event-${user.orgId ?? 'none'}-${user.membershipRole}-${user.passportId}-${user.orgSlug ?? 'none'}${serverState.keySuffix}`,
    onRoute: undefined as undefined | ((route: string, req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>),
  };
  let user = initialUser;
  let origin = '';
  const revision = { releaseId: 'release-1', sha256: 'a'.repeat(64), displayUpdatedAt: T0 };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, origin);
    const pathname = url.pathname;
    const method = req.method ?? 'GET';
    const route = `${method} ${pathname}`;
    hits.push(route);
    const chunks: Buffer[] = [];
    if (method === 'PUT' || method === 'POST') {
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
    } else {
      req.resume();
    }
    const send = (value: object, status = 200) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    };
    try {
      await serverState.onRoute?.(route, req, res);
    } catch {
      if (!res.writableEnded && !res.destroyed) res.destroy();
      return;
    }
    if (res.writableEnded || res.destroyed) return;
    const expectedAuth = 'Bearer ' + token(origin, user.id, user.membershipKind);
    if (pathname === '/.well-known/openid-configuration') return send({ issuer: origin });
    if (req.headers.authorization !== expectedAuth) return send({}, 401);
    if (pathname === '/api/personal/plugins/changes') {
      return send({ changedAt: serverState.changedAt, eventCount: serverState.eventCount, readUpdatedAt: serverState.changedAt });
    }
    if (pathname === '/api/personal/plugins') {
      return send({
        plugins: [{
          id: PLUGIN,
          ghostId: 'sample',
          name: 'Sample Team Plugin',
          myRole: 'creator',
          status: 'active',
          latestReviewEvent: {
            id: serverState.eventKey(),
            kind: 'approved',
            at: serverState.changedAt,
            releaseId: 'team-rel-1',
            actorType: 'admin',
          },
          latestRelease: { id: 'team-rel-1', version: '2.0.0', reviewStatus: 'approved' },
        }],
        nextCursor: null,
      });
    }
    if (pathname === '/api/personal/plugins/review-reads') {
      if (method === 'PUT') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          reads?: Array<{ pluginId: string; key: string }>;
        };
        for (const item of body.reads ?? []) serverState.teamReads[item.pluginId] = item.key;
      }
      return send({ readUpdatedAt: serverState.changedAt, reads: { ...serverState.teamReads } });
    }
    const envelope = { subject: { authority: origin, membershipId: user.id }, queriedAt: T0 };
    const submission = {
      submissionId: 'submission-1', releaseId: revision.releaseId, version: '1.0.0', submittedAt: T0,
      publishSource: 'member_upload', source: 'manual', revision, revisionState: 'current',
      reviewStatus: 'pending', decidedAt: null, reason: null, actions: { canCancelReview: true },
    };
    const plugin = {
      pluginId: PLUGIN, ghostId: 'sample', scope: 'public', namespace: null, name: 'Sample', description: null,
      icon: null, market: { pluginStatus: 'active', currentRelease: null, available: false, unavailableReason: 'not_listed' },
      latestSubmission: submission, updatedAt: T0, actions: { canSubmit: true, canViewMarket: false },
    };
    if (pathname === '/api/plugin-contributions/changes') {
      return send({ ...envelope, changedAt: T0, eventCount: 1, readUpdatedAt: T0 });
    }
    if (pathname === '/api/plugin-contributions/review-reads') {
      if (method === 'PUT') serverState.personalReads[PLUGIN] = JSON.stringify(['event', 'disabled', T0]);
      return send({ ...envelope, readUpdatedAt: T0, reads: { ...serverState.personalReads } });
    }
    if (pathname === '/api/plugin-contributions/plugins') {
      return send({ ...envelope, plugins: [plugin], nextCursor: null });
    }
    if (pathname === '/api/plugin-contributions/plugins/' + PLUGIN) {
      return send({
        ...envelope, plugin, latestSubmissionContent: null,
        history: {
          events: [{ eventId: 'event', type: 'disabled', at: T0, releaseId: null, version: null, submissionId: null, revision: null, reason: null }],
          nextCursor: null,
        },
      });
    }
    send({}, 404);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });

  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);
  const root = fs.realpathSync.native(await mkdtemp(path.join(tmpdir(), 'plugin-author-review-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prior;
  });
  const profile = path.join(root, 'CindyHost', 'global');
  const importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  const state = { held: false, generation: 0, leaseCurrent: true, authenticated: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent: () => assert.ok(state.leaseCurrent),
    async verifyRetirement(p) {
      return { profile: p, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: user.id });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({
    userDataDir: profile, ownerId: user.id, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, user.id);
  t.after(() => { clearCurrentDbClient(client); db.db.close(); });
  await mkdir(ownerScopedUserDataPath(), { recursive: true });
  const readOwner = getActiveDataOwnerPushStamp;
  const owner = readOwner();
  const original = createHostConfirmations({ current: () => state.leaseCurrent });
  t.after(original.close);
  const authority = {
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent,
    profileHoldGeneration: () => state.generation,
  };
  const instanceId = 'original-host';
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId, admission: () => occupancy.admission,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: user.id, trustedSeedRoots: [] });
  t.after(() => manager.disposeNotificationIndex());
  const pkg = await writeTestCindyPackage(path.join(root, 'sample.cindy'), {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'sample', name: 'sample', kind: 'chip', version: '1.0.0',
    entry: 'main.js', settingsHtml: 'settings.html',
    network: { hosts: ['api.example.invalid'], secrets: [{ key: 'token', label: 'Test', inject: { header: 'Authorization', format: 'Bearer {value}' } }] },
    tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
  }, { 'main.js': 'export default 1;', 'settings.html': '<main></main>' });
  const installed = await manager.install(pkg, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed), JSON.stringify(installed));
  installedGhostStoragePart(installed.ghost);
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: user.id, manager, credentials,
    isProfileHeld: () => state.held, assertWritable: authority.assertWritable,
    getLoginEmail: () => null, getSession: () => undefined,
    requestFileConfirmation: async () => assert.fail(),
    invalidateFileConfirmations() {}, publish() {},
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
  });
  t.after(() => runtime.close());

  const upstreamSignals: Array<{ route: string; signal: AbortSignal | undefined }> = [];
  let fetchHook: ((route: string, signal: AbortSignal | undefined) => void | Promise<void>) | undefined;
  const services = {
    plugins: runtime, profileDir: profile, captureWave4: owners.capture, admission: occupancy.admission,
    taskWriteAdmission: authority, generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} }, inputQueue: { profileHoldGeneration: authority.profileHoldGeneration },
    runtime: { owner: owner.dataOwnerId }, layout,
    account: { realm: 'global', get authenticated() { return state.authenticated; } },
    get currentSessionToken() { return state.authenticated ? token(origin, user.id, user.membershipKind) : null; },
    get accountUser() { return state.authenticated ? user : null; },
    eventHub: createEventHub(),
    hostWriteRefusal: () => state.held ? 'held' : null,
    profileHolds: {},
    hostLog: { warn: (message: string) => context.diagnostic(message) },
    ownerBoundary: {},
    interactionBroker: {},
  };
  const source = { plugins: () => services.plugins, current: () => state.leaseCurrent };
  const start = await owners.beginStartup();
  const third = batchThreeSources(services as never, { ...source, layout, idleMaintenance: () => null } as never);
  start({
    ...source,
    rotate: async () => assert.fail(),
    im: { official: () => null },
    batch: batchOneSources(services as never, source as never),
    third: {
      ...third,
      plugin: life => {
        const base = third.plugin(life);
        return {
          ...base,
          pluginEndpoint: () => origin,
          authEndpoint: () => origin,
          async fetch(input, init) {
            const url = new URL(input instanceof Request ? input.url : input.toString());
            const route = `${(init?.method ?? 'GET').toUpperCase()} ${url.pathname}`;
            upstreamSignals.push({ route, signal: init?.signal ?? undefined });
            await fetchHook?.(route, init?.signal ?? undefined);
            return base.fetch(input, init);
          },
        };
      },
    },
  });
  t.after(owners.retire);
  const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
  const bound = { ...wave4PluginLifecycle.bind(assembly), ...wave4PluginAuthorReview.bind(assembly) };
  let afterRead: (() => void | Promise<void>) | undefined;
  let onInvoke: ((channel: string) => void) | undefined;
  const route = createHostIpcRoute({
    entries, instanceId, readOwnerStamp: readOwner, assertWritable: authority.assertWritable,
    bindings: Object.fromEntries(entries.map(({ channel }) => [
      channel,
      async (args: readonly unknown[], request: Parameters<typeof bound[string]>[1]) => {
        const task = bound[channel]!(args, request);
        onInvoke?.(channel);
        const value = await task;
        await afterRead?.();
        return value;
      },
    ])),
  });
  const serverToken = randomUUID();
  const hostServer = createHostServer({
    token: serverToken, instanceId, ipcRoute: route, events: createEventHub(), isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send);
      const register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, readOwner(), deliver) });
    },
  });
  await new Promise<void>(resolve => hostServer.listen(0, '127.0.0.1', resolve));
  t.after(() => { hostServer.closeAllConnections(); return new Promise<void>(resolve => hostServer.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (hostServer.address() as AddressInfo).port;

  async function window() {
    const winOwner = readOwner();
    const doc = randomUUID();
    const connection = randomUUID();
    const headers = {
      authorization: 'Bearer ' + serverToken,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connection,
      'x-cindy-host-owner': winOwner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(winOwner.ownerGeneration),
    };
    const post = (channel: string, body: object, signal?: AbortSignal, document = doc) => fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
      method: 'POST',
      headers: {
        ...headers,
        'x-cindy-ipc-document': document,
        'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]),
      },
      body: JSON.stringify({ ...body, owner: winOwner }),
      signal,
    });
    assert.equal((await post(authorChannel, { args: [] })).status, 403);
    assert.equal((await route.handle({ channel: authorChannel, caller: 'device', headers, body: { args: [], owner: winOwner } })).status, 403);
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onError: ready.reject,
      onEvent() {},
      onState(s) { if (s.status === 'connected') ready.resolve(); },
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    return {
      ticket,
      post,
      call: (channel: string, ...args: unknown[]) => post(channel, { args, documentTicket: ticket }),
      readAuthor: (signal?: AbortSignal) => post(authorChannel, { args: [], documentTicket: ticket }, signal),
      retire: () => post(lifetime, { operation: 'retire', ticket }),
      disconnect: () => stream.stop(),
    };
  }

  const contribDir = () => path.join(ownerScopedUserDataPath(), 'plugin-contributions');
  const orgMarkerFiles = () => {
    const dir = contribDir();
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(name => name.includes('.org-') && !name.endsWith('.lock') && !name.endsWith('.tmp'));
  };
  const setUser = (next: User) => { user = next; };
  const hold = () => { state.held = true; state.generation++; };
  return {
    state,
    serverState,
    hits,
    upstreamSignals,
    window,
    setUser,
    getUser: () => user,
    hold,
    contribDir,
    orgMarkerFiles,
    release: occupancy.release,
    afterRead(fn?: () => void | Promise<void>) { afterRead = fn; },
    onInvoke(fn?: (channel: string) => void) { onInvoke = fn; },
    onFetch(fn?: (route: string, signal: AbortSignal | undefined) => void | Promise<void>) { fetchHook = fn; },
    accountHash: () => crypto.createHash('sha256').update(JSON.stringify(['global', user.id])).digest('hex'),
  };
}

test('personal identity is rejected without querying team endpoints while team reviews share the contribution runtime', async t => {
  const f = await fixture(t, member('fixture', 'personal'));
  const a = await f.window();
  const b = await f.window();
  assert.equal((await b.post(authorChannel, { args: [], documentTicket: a.ticket })).status, 403);

  const personalRejected = await a.readAuthor();
  assert.notEqual(personalRejected.status, 200);
  assert.equal(f.hits.some(hit => hit.includes('/api/personal/plugins')), false);
  assert.deepEqual(f.orgMarkerFiles(), []);

  const publicOk = await a.call(personalChannel);
  const publicBody = await publicOk.json();
  assert.equal(publicOk.status, 200, JSON.stringify({ publicBody, hits: f.hits }));
  assert.equal(publicBody.result[0].pluginId, PLUGIN);
  assert.equal(f.hits.some(hit => hit.includes('/api/personal/plugins')), false);

  f.setUser(member('fixture', 'org', { orgId: 'org-1', orgName: 'Acme', orgSlug: 'acme', membershipRole: 'member', passportId: 'passport-1' }));
  const teamResp = await a.readAuthor();
  const teamBody = await teamResp.json();
  assert.equal(teamResp.status, 200, JSON.stringify({ teamBody, hits: f.hits }));
  assert.equal(teamBody.result.changeToken, JSON.stringify([T0, 1]));
  assert.equal(teamBody.result.updates.length, 1);
  assert.equal(teamBody.result.updates[0].pluginId, 'org:' + PLUGIN);
  assert.equal(teamBody.result.updates[0].key, 'event-org-1-member-passport-1-acme');
  assert.equal(teamBody.result.updates[0].unread, true);
  assert.ok(f.hits.includes('GET /api/personal/plugins/changes'));
  assert.ok(f.hits.includes('GET /api/personal/plugins'));

  const marked = await a.call(markChannel, { pluginId: 'org:' + PLUGIN, key: 'event-org-1-member-passport-1-acme' });
  assert.equal(marked.status, 200, await marked.text());
  assert.equal(f.orgMarkerFiles().length, 1);

  const afterMark = await (await a.readAuthor()).json();
  assert.equal(afterMark.result.updates[0].unread, false);

  const listed = await a.call(listChannel, { query: '', filter: 'all' });
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).result.plugins[0].pluginId, PLUGIN);
});

test('identical orgName with changed orgId, membershipRole, passportId, orgSlug or personal downgrade never leaks stale flight or cache', async t => {
  const f = await fixture(t, member('fixture', 'org', {
    orgId: 'org-1', orgName: 'Acme', orgSlug: 'acme', membershipRole: 'member', passportId: 'passport-1',
  }));
  const win = await f.window();
  const initial = await (await win.readAuthor()).json();
  assert.equal(initial.result.updates[0].key, 'event-org-1-member-passport-1-acme');
  assert.equal(f.hits.filter(hit => hit === 'GET /api/personal/plugins').length, 1);

  const cases: Array<{ label: string; mutate: () => void; expectKey: string | null }> = [
    {
      label: 'same orgName and orgSlug with changed orgId',
      mutate: () => f.setUser(member('fixture', 'org', { orgId: 'org-2', orgName: 'Acme', orgSlug: 'acme', membershipRole: 'member', passportId: 'passport-1' })),
      expectKey: 'event-org-2-member-passport-1-acme',
    },
    {
      label: 'same orgName and orgId with changed membershipRole',
      mutate: () => f.setUser(member('fixture', 'org', { orgId: 'org-2', orgName: 'Acme', orgSlug: 'acme', membershipRole: 'admin', passportId: 'passport-1' })),
      expectKey: 'event-org-2-admin-passport-1-acme',
    },
    {
      label: 'same orgName, orgId and role with changed passportId',
      mutate: () => f.setUser(member('fixture', 'org', { orgId: 'org-2', orgName: 'Acme', orgSlug: 'acme', membershipRole: 'admin', passportId: 'passport-2' })),
      expectKey: 'event-org-2-admin-passport-2-acme',
    },
    {
      label: 'same orgName and orgId with changed orgSlug',
      mutate: () => f.setUser(member('fixture', 'org', { orgId: 'org-2', orgName: 'Acme', orgSlug: 'acme-renamed', membershipRole: 'admin', passportId: 'passport-2' })),
      expectKey: 'event-org-2-admin-passport-2-acme-renamed',
    },
    {
      label: 'same orgName downgraded to personal identity',
      mutate: () => f.setUser(member('fixture', 'personal', { orgName: 'Acme', passportId: 'passport-2' })),
      expectKey: null,
    },
  ];

  let expectedLists = 1;
  for (const item of cases) {
    let mutated = false;
    f.onFetch(route => {
      if (route === 'GET /api/personal/plugins/changes' && !mutated) {
        mutated = true;
        item.mutate();
      }
    });
    const inFlight = await win.readAuthor();
    assert.notEqual(inFlight.status, 200, item.label + ' must reject in-flight');
    f.onFetch(undefined);

    const next = await win.readAuthor();
    if (item.expectKey === null) {
      assert.notEqual(next.status, 200, item.label + ' must refuse subsequent call');
    } else {
      assert.equal(next.status, 200, item.label + ' fresh read must succeed');
      const body = await next.json();
      assert.equal(body.result.updates[0].key, item.expectKey, item.label + ' must bypass stale cache');
      expectedLists++;
      assert.equal(f.hits.filter(hit => hit === 'GET /api/personal/plugins').length, expectedLists, item.label);
    }
  }
});

test('dual windows coalesce one upstream refresh, first departure keeps survivor alive, and last window leaving aborts upstream', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const b = await f.window();

  const entered1 = Promise.withResolvers<void>();
  const release1 = Promise.withResolvers<void>();
  let signal1: AbortSignal | undefined;
  f.onFetch(async (route, signal) => {
    if (route === 'GET /api/personal/plugins/changes' && !signal1) {
      signal1 = signal;
      entered1.resolve();
      await release1.promise;
    }
  });
  const callA = a.readAuthor();
  await entered1.promise;
  const joinedB = Promise.withResolvers<void>();
  f.onInvoke(channel => { if (channel === authorChannel) joinedB.resolve(); });
  const callB = b.readAuthor();
  await joinedB.promise;
  f.onInvoke(undefined);
  await turn();
  assert.equal((await a.retire()).status, 200);
  const resA = await callA;
  assert.notEqual(resA.status, 200);
  assert.equal(signal1?.aborted, false);
  release1.resolve();
  const resB = await callB;
  assert.equal(resB.status, 200);
  assert.equal((await resB.json()).result.updates[0].pluginId, 'org:' + PLUGIN);
  assert.equal(f.hits.filter(hit => hit === 'GET /api/personal/plugins/changes').length, 1);

  f.serverState.changedAt = '2026-12-02T00:00:00.000Z';
  f.serverState.eventCount = 2;
  const c = await f.window();
  const d = await f.window();
  const entered2 = Promise.withResolvers<void>();
  const aborted2 = Promise.withResolvers<void>();
  let signal2: AbortSignal | undefined;
  f.onFetch((route, signal) => {
    if (route === 'GET /api/personal/plugins/changes' && !signal2) {
      signal2 = signal;
      signal?.addEventListener('abort', () => aborted2.resolve(), { once: true });
      entered2.resolve();
    }
  });
  f.serverState.onRoute = async (route, _req, res) => {
    if (route === 'GET /api/personal/plugins/changes') {
      await new Promise<void>(resolve => res.once('close', () => resolve()));
    }
  };
  const callC = c.readAuthor();
  await entered2.promise;
  const joinedD = Promise.withResolvers<void>();
  f.onInvoke(channel => { if (channel === authorChannel) joinedD.resolve(); });
  const callD = d.readAuthor();
  await joinedD.promise;
  f.onInvoke(undefined);
  await turn();
  c.disconnect();
  const resC = await callC;
  assert.notEqual(resC.status, 200);
  assert.equal(signal2?.aborted, false);
  d.disconnect();
  const resD = await callD;
  assert.notEqual(resD.status, 200);
  await aborted2.promise;
  assert.equal(signal2?.aborted, true);
  assert.equal(f.hits.filter(hit => hit === 'GET /api/personal/plugins').length, 1);
  assert.deepEqual(f.orgMarkerFiles(), []);
});

test('hold, logout, account switch, lease release and unbound assembly enforce write and delivery boundaries', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const b = await f.window();
  const unbound = wave4PluginAuthorReview.bind({} as never);
  await assert.rejects(
    async () => unbound[authorChannel]!([], {} as never),
    { code: 'PRECONDITION_FAILED', message: /Original plugin author review operation unavailable/ },
  );

  f.hold();
  assert.notEqual((await a.readAuthor()).status, 200);
  assert.equal(f.hits.length, 0);
  f.state.held = false;

  f.serverState.teamReads[PLUGIN] = 'event-org-1-member-passport-1-acme';
  const rename = fs.renameSync;
  let heldOnRename = false;
  t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    rename(...args);
    if (!heldOnRename && String(args[1]).includes('.org-')) {
      heldOnRename = true;
      f.hold();
    }
  });
  const afterRename = await a.readAuthor();
  assert.equal(afterRename.status, 200);
  assert.equal((await afterRename.json()).result.updates[0].unread, false);
  assert.equal(heldOnRename, true);
  assert.equal(f.orgMarkerFiles().length, 1);
  assert.notEqual((await a.readAuthor()).status, 200);
  t.mock.restoreAll();
  f.state.held = false;

  f.serverState.changedAt = '2026-12-03T00:00:00.000Z';
  f.serverState.eventCount = 3;
  f.serverState.keySuffix = '-v2';
  f.serverState.teamReads[PLUGIN] = 'event-org-1-member-passport-1-acme-v2';
  const write = fs.writeFileSync;
  let heldOnTmp = false;
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    write(...args);
    if (!heldOnTmp && String(args[0]).includes('.org-') && String(args[0]).endsWith('.tmp')) {
      heldOnTmp = true;
      f.hold();
    }
  });
  const projected = await a.readAuthor();
  assert.equal(projected.status, 200);
  const projectedBody = await projected.json();
  assert.equal(projectedBody.result.updates[0].key, 'event-org-1-member-passport-1-acme-v2');
  assert.equal(projectedBody.result.updates[0].unread, false);
  assert.equal(heldOnTmp, true);
  assert.equal(f.hits.filter(hit => hit.startsWith('PUT ')).length, 0);
  const markerPath = path.join(f.contribDir(), f.orgMarkerFiles()[0]!);
  assert.equal(JSON.parse(fs.readFileSync(markerPath, 'utf8')).read['org:' + PLUGIN], 'event-org-1-member-passport-1-acme');
  assert.equal(fs.readdirSync(f.contribDir()).some(name => name.endsWith('.tmp')), false);
  t.mock.restoreAll();
  f.state.held = false;
  f.serverState.keySuffix = '';

  f.onFetch(route => {
    if (route === 'GET /api/personal/plugins/changes') f.state.authenticated = false;
  });
  assert.notEqual((await a.readAuthor()).status, 200);
  f.state.authenticated = true;
  f.onFetch(undefined);

  f.afterRead(() => { commitVolatileAppSession('cloud', 'successor', true); });
  assert.notEqual((await b.readAuthor()).status, 200);
  commitVolatileAppSession('cloud', 'fixture', true);
  f.afterRead();
  assert.notEqual((await b.readAuthor()).status, 200);

  const f2 = await fixture(t);
  const c = await f2.window();
  assert.equal((await c.readAuthor()).status, 200);
  f2.afterRead(f2.release);
  assert.notEqual((await c.readAuthor()).status, 200);
  f2.afterRead();
  assert.notEqual((await c.readAuthor()).status, 200);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(trace.first.some(ms => ms > 0));
    t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
  }
});
