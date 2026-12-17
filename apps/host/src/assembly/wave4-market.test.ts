import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { isFocusedAppContentWindow, markAppContentWindow } from '../../../desktop/src/main/windowFocusClassifier.js';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { PluginMarketService } from '../../../desktop/src/main/plugin-market/service.js';
import { PluginMarketLedger } from '../../../desktop/src/main/plugin-market/ledger.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createHostGhostManager } from '../plugins-installed.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.js';
import type { MarketInstallAccess } from '../plugins/market-install.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { createHostPluginLifecycle } from './plugin-lifecycle-stage5.js';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { marketCloneSlug } from '../../../desktop/src/main/plugin-market/sources/index.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostWriteAdmission, createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { createSessionControlAdmission } from './wiring/services.js';
import type { Wave4MarketServices } from './wiring/wave4-market.js';

const family = 'wave4-market';
const channel = 'plugin-market:list-sources';
const entries = HOST_IPC_FAMILIES[family];
const entry = entries.find(item => item.channel === channel)!;

const id = 'c' + 'a'.repeat(24);
const releaseId = 'c' + '1'.repeat(24);
const serverRoot = 'https://plugins.invalid';
const shareRoot = 'https://share.invalid';
const objectRoot = 'https://objects.invalid';
const snapshotId = 'S'.repeat(32);
const shareId = 's'.repeat(32);
const shareOperationId = 'wave4-share-op-' + '1'.repeat(16);
const ghostId = 'shared-tool';
const version = '1.0.0';
const manifest = { schemaVersion: 3, minCindyVersion: '0.1.61', id: ghostId, name: 'Shared tool',
  kind: 'chip', version, entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] };
const reviews = JSON.parse(fs.readFileSync(new URL('../../../../packages/plugin-protocol/src/__tests__/fixtures/plugin-review-contract-v1.json', import.meta.url), 'utf8'));
const draft = { stars: 5 as const, anonymous: true, text: '' };
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };
const mine = '/api/plugins/' + id + '/reviews/mine';
type Hop = { path: string; method: string; body: unknown; authorization: string | null; version: string | null };
type Hook = (hop: Hop) => Promise<Response | void> | Response | void;

async function prepareMarket(t: TestContext, cleanup: ReturnType<typeof lifoCleanup>, base: string, profile: string,
  lease: NonNullable<Wave4MarketServices['admission']>, install: boolean) {
  const owner = 'owner-a';
  const state = { token: 'synthetic', before: undefined as Hook | undefined, after: undefined as Hook | undefined };
  const endpoints = process.env.CINDY_HOST_ENDPOINT_DIR;
  cleanup.after(() => {
    if (endpoints === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = endpoints;
  });
  process.env.CINDY_HOST_ENDPOINT_DIR = base;
  for (const file of ['endpoint.json', 'endpoint.global.json']) {
    fs.writeFileSync(path.join(base, file), JSON.stringify({
      authApiBaseUrl: 'https://auth.invalid', pluginApiBaseUrl: serverRoot, shareBaseUrl: shareRoot,
    }));
  }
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
  if (install) {
    const lifecycle = createHostPluginLifecycle({ runtime, log, seedRoots: () => [], provisionIdentity: () => null,
      packaged: true, admission: () => lease });
    const bytes = await fs.promises.readFile(await writeTestCindyPackage(path.join(base, 'sample.cindy'), manifest, { 'main.js': '' }));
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
  const localPkg = await writeTestCindyPackage(path.join(base, 'local-share-tool.cindy'), {
    ...manifest, id: 'local-share-tool', name: 'Local share tool',
  }, { 'main.js': 'export {}' });
  const localInstalled = await manager.install(localPkg, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in localInstalled));
  const localShareTarget = {
    instanceId: installedGhostStoragePart(localInstalled.ghost),
    expected: { version: localInstalled.ghost.manifest.version, approvalToken: ghostInstallApprovalToken(localInstalled.ghost.approval) },
  };
  manager.list();
  assert.ok(manager.readUninstallRoster());
  const sent: Hop[] = [];
  const serverApi = createHostServerApi({
    token: () => state.token,
    locale: () => 'en',
    async refresh() { return assert.fail('unexpected refresh'); },
    async invalidate() { assert.fail('unexpected invalidation'); },
  });
  const page = { schemaVersion: 2, plugins: [plugin], nextCursor: null, counts: null };
  const localShareSnapshot = {
    schemaVersion: 1 as const, snapshotId, ghostId: 'local-share-tool', version, name: 'Local share tool',
    description: null, author: null, icon: null, createdAt: '2026-12-17T00:00:00.000Z',
    sizeBytes: 1, sha256: 'a'.repeat(64), contentSha256: 'b'.repeat(64),
  };
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit, check: () => void) => {
    const dest = new URL(url);
    assert.ok([serverRoot, shareRoot, objectRoot].includes(dest.origin), dest.origin);
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    const bodyText = typeof init.body === 'string' ? init.body : '';
    const hop: Hop = { path: dest.pathname, method: init.method!, body: bodyText ? JSON.parse(bodyText) : null,
      authorization: headers.get('authorization'), version: headers.get('x-cindy-version') };
    await state.before?.(hop);
    check();
    sent.push(hop);
    const override = await state.after?.(hop);
    if (override) return override;
    if (dest.origin === objectRoot && hop.path === '/upload') {
      assert.equal(hop.method, 'PUT');
      assert.equal(hop.authorization, null);
      if (init.body && typeof init.body !== 'string') {
        for await (const _chunk of init.body as AsyncIterable<Uint8Array>) void _chunk;
      }
      return Response.json({});
    }
    if (hop.path === `/api/local-plugin-shares/${snapshotId}`) return Response.json(localShareSnapshot);
    if (hop.path === '/api/local-plugin-shares/check') {
      const input = hop.body as { contentSha256: string };
      return Response.json({ status: 'upload_required', contentSha256: input.contentSha256 });
    }
    if (hop.path === '/api/local-plugin-shares/uploads') {
      const input = hop.body as { sha256: string; contentSha256: string; sizeBytes: number };
      Object.assign(localShareSnapshot, { sha256: input.sha256, contentSha256: input.contentSha256, sizeBytes: input.sizeBytes });
      return Response.json({
        status: 'uploading', snapshotId, expiresAt: new Date(Date.now() + 60_000).toISOString(),
        putUrl: `${objectRoot}/upload`,
        headers: { 'Content-Type': 'application/octet-stream', 'x-oss-forbid-overwrite': 'true' },
      });
    }
    if (hop.path === `/api/local-plugin-shares/uploads/${snapshotId}/commit`) {
      return Response.json({
        status: 'ready', snapshotId, expiresAt: new Date(Date.now() + 60_000).toISOString(), snapshot: localShareSnapshot,
      });
    }
    if (hop.path === '/api/shares') {
      const input = hop.body as { kind: string; includeAttribution: boolean };
      return Response.json({
        schemaVersion: 1, kind: input.kind, shareId, includeAttribution: input.includeAttribution,
        url: `${shareRoot}/s/${shareId}`, imageSvg: '<svg />', snapshot: localShareSnapshot,
        plugin: { schemaVersion: 1, pluginId: id, name: manifest.name, description: null, author: null, version, publishedAt: '2026-07-23T00:00:00.000Z' },
        ...(input.includeAttribution ? { attribution: { displayName: 'Dash' } } : {}),
      });
    }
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
  return { runtime, serverApi, sent, hooks: state, localShareTarget };
}

function seed(root: string, label: string) {
  const directory = ownerScopedUserDataPath('plugin-market');
  const local = path.join(root, label);
  const git = { type: 'git' as const, url: 'https://fixture.invalid/repo.git', ref: 'main', sparsePaths: ['plugins'] };
  const slot = path.join(directory, 'sources', marketCloneSlug(label + '-git', git));
  for (const source of [local, path.join(slot, 'versions', 'first')]) {
    const index = path.join(source, '.agents', 'plugins');
    fs.mkdirSync(index, { recursive: true });
    const plugin = path.join(source, 'plugins', 'alpha');
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, 'ghost.json'), JSON.stringify({
      ...manifest, id: 'alpha', name: 'Alpha', icon: 'icon.png',
    }));
    fs.writeFileSync(path.join(plugin, 'icon.png'), Buffer.from('89504e470d0a1a0a121212', 'hex'));
    fs.writeFileSync(path.join(plugin, 'main.js'), 'export {}');
    fs.writeFileSync(path.join(index, 'marketplace.json'), JSON.stringify({
      name: source === local ? label : label + '-git', plugins: [{ name: 'alpha', source: 'plugins/alpha' }],
    }));
  }
  fs.writeFileSync(path.join(slot, 'current'), 'first');
  const sources = [{ name: label, source: { type: 'local', path: local } }, { name: label + '-git', source: git },
    { name: label + '-gone', source: { type: 'local', path: path.join(root, 'gone') } }]
    .map(value => ({ ...value, addedAt: '2026-12-14', lastSyncedAt: null, lastRevision: null }));
  fs.writeFileSync(path.join(directory, 'sources.v1.json.bak'), JSON.stringify({ schemaVersion: 1, sources }));
  const keyDir = path.join(directory, 'source-id', 'v1');
  fs.mkdirSync(keyDir, { recursive: true });
  fs.writeFileSync(path.join(keyDir, 'key'), 'damaged');
  return sources.map((source, i) => ({
    ...source, pluginCount: i === 2 ? 0 : 1, skippedCount: 0, unreadableCount: 0,
    status: i === 2 ? 'error' : 'ok', errorCode: i === 2 ? 'MARKET_SOURCE_INVALID' : null,
  }));
}

function snapshot(root: string) {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file, { bigint: true });
    return [name, stat.ino, stat.mtimeNs, stat.isFile() ? fs.readFileSync(file) : null];
  });
}

async function fixture(context: TestContext, { legacy, install }: { legacy?: boolean; install?: boolean } = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave4-market-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'import');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  const state = { held: false, generation: 0, live: true, device: false, active: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource,
    assertCurrent() { assert.ok(state.live); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  t.after(() => occupancy.release());
  const real = occupancy.admission;
  assert.ok(real);
  const admission = legacy ? { profile, release: real.release, assertCurrent: real.assertCurrent } : real;
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => switchOwner(null));
  switchOwner('owner-a');
  const expected = seed(root, 'first');
  const readSessionOwnerStamp = () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp();
  const sessionControlAdmission = createSessionControlAdmission(admission, readSessionOwnerStamp, onAppSessionInvalidated);
  assert.ok(sessionControlAdmission);
  t.after(() => sessionControlAdmission.dispose());
  const writable = createHostWriteAdmission(() => state.held ? 'Held' : null, isAppSessionBoundaryPending);
  const eventHub = createEventHub();
  let onCheck: (() => void) | undefined;
  const instanceId = randomUUID();
  const original = createHostConfirmations({ current: () => !!readSessionOwnerStamp() });
  t.after(original.close);
  const owners = createWave4RuntimeOwners({
    profileDir: profile, instanceId, admission: () => admission, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, assertWritable: writable.assertWritable,
    heldReason: writable.reason, profileHoldGeneration: () => state.generation, orca: () => null, maker: () => null,
    captureDocument: (request, lease) => confirmations.captureDocument(request, getActiveDataOwnerPushStamp, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  const prepared = install === undefined ? null : await prepareMarket(context, t, root, profile, real, install);
  if (prepared) {
    const vaultDb = new Database(path.join(root, 'vault.db'));
    t.after(() => vaultDb.close());
    vaultDb.exec('CREATE TABLE vault (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const vaultStore = {
      read: (key: string) => (vaultDb.prepare('SELECT value FROM vault WHERE id = ?').pluck().get(key) as string | undefined) ?? null,
      write: (key: string, val: string) => { vaultDb.prepare('INSERT OR REPLACE INTO vault VALUES (?, ?)').run(key, val); },
      remove: (key: string) => { vaultDb.prepare('DELETE FROM vault WHERE id = ?').run(key); },
      decrypt: (val: string) => val,
      revision: () => 'rev-1',
    };
    (await owners.beginStartup())({
      current: () => state.active, im: { official: () => null }, rotate: () => assert.fail(),
      batch: {
        realm: () => 'global',
        account: {
          store: vaultStore, buildRegion: 'global', configDir: root,
          deviceId: () => 'device-fixture', deviceName: () => 'fixture',
          authFetch: () => assert.fail('unexpected auth fetch'),
          withRefreshFlight: (_account, renew) => renew(),
          logWarn: message => assert.fail(message),
          owner() {
            const stamp = getActiveDataOwnerPushStamp();
            return { id: stamp.dataOwnerId, epoch: stamp.ownerGeneration, realm: 'global', passportId: stamp.dataOwnerId && 'passport-' + stamp.dataOwnerId };
          },
          accessToken: () => prepared.hooks.token,
        },
        market: {
          profileDir: profile, admission, sessionControlAdmission, plugins: prepared.runtime,
          serverApi: prepared.serverApi, layout: { version: '1.2.3', configDir: root, packaged: true },
          get currentSessionToken() { return prepared.hooks.token; },
          account: { authenticated: true, realm: 'global' },
          accountUser: { id: 'owner-a', membershipKind: 'personal', orgId: null, orgSlug: null },
          hostWriteRefusal: writable.reason,
          inputQueue: { profileHoldGeneration: () => state.generation, profileHoldReason: writable.reason },
        },
      },
    });
    t.after(owners.retire);
  }
  const market = {
    captureWave4: owners.capture,
    profileDir: profile, admission, sessionControlAdmission, readSessionOwnerStamp,
    taskWriteAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      assertWritable: writable.assertWritable,
      profileHoldGeneration() { onCheck?.(); return state.generation; },
    },
  } satisfies Wave4MarketServices;
  const unused = () => assert.fail('Unexpected non-market service call');
  const services = {
    ...market, eventHub, assertHostIpcWritable: writable.assertWritable, hostWriteRefusal: writable.reason,
    runtime: { state: 'ready', get owner() { return readSessionOwnerStamp()?.dataOwnerId; } },
    inputQueue: { profileHoldGeneration: market.taskWriteAdmission.profileHoldGeneration },
    profileHolds: createProfileHoldNotifier(), hostLog: { warn: unused }, ownerBoundary: { onStop: unused },
    generatedImages: { retry: unused }, interactionBroker: { pending: unused }, hostSessionStop: { ipc: unused },
    hostAuxiliaryModels: { ipc: unused },
  };
  const sources = hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]);
  const assembly = createHostAssemblyContext(sources);
  const manifest = HOST_FAMILY_ASSEMBLY.filter(item => item.family === family);
  assert.equal(manifest.length, 1);
  const bindings = assembleHostFamilies(manifest, assembly)[family];
  assert.equal(entries.length, 15);
  assert.deepEqual(Object.keys(bindings).sort(), entries.map(entry => entry.channel).sort());
  const token = randomUUID();
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event.outcome); },
    entries, bindings, instanceId, assertWritable: writable.assertWritable, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });
  let beforeSend: (() => void | Promise<void>) | undefined;
  let requestSignal: AbortSignal | undefined;
  const server = createHostServer({
    instanceId, token, events: eventHub, readSessionOwnerStamp, isOwnerReady: () => !!readSessionOwnerStamp(),
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => {
        const owner = readSessionOwnerStamp();
        return owner && register(doc, owner, deliver);
      } });
    },
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const handle = () => route.handle(requestSignal
        ? { ...request, signal: AbortSignal.any([request.signal, requestSignal]) } : request);
      const response = await (state.device ? runDeviceLinkInvokeContext({
        controllerDeviceId: 'phone', channel: request.channel,
      }, handle) : handle());
      if (!entries.some(item => item.channel === request.channel) || !response.prepareReply) return response;
      const finalize = await response.prepareReply();
      return { ...response, prepareReply: async () => {
        const perturb = beforeSend;
        beforeSend = undefined;
        await perturb?.();
        return finalize;
      } };
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    confirmations.close();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function openWindow(probeAll = false) {
    const owner = getActiveDataOwnerPushStamp();
    const connection = randomUUID();
    const document = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = async (name: string, body: object, doc = document, extra = {}) => fetch(url + '/api/ipc/' + encodeURIComponent(name), {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc,
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(item => item.channel === name) ?? entry), ...extra }, body: JSON.stringify({ ...body, owner }),
    });
    for (const item of probeAll ? entries : [entry]) {
      assert.equal(item.documentScope, 'connection');
      assert.equal(item.nativeOnly, true);
      assert.equal((await post(item.channel, { args: [] })).status, 403, item.channel);
    }
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {},
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post('internal:document-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    assert.ok(route.authenticatedDocument(connection, document, owner));
    return {
      document, ticket,
      call: (suffix: string, args: unknown[] = [], documentTicket = ticket) =>
        post('plugin-market:' + suffix, { args, documentTicket }),
      list: (doc = document, documentTicket = ticket, extra = {}) => post(channel, { args: [], documentTicket }, doc, extra),
      async retire() {
        assert.equal((await post('internal:document-lifetime', { operation: 'retire', ticket })).status, 200);
      },
    };
  }
  return {
    root, prepared, state, expected, openWindow, release: occupancy.release, switchOwner,
    url, token, instanceId,
    seedSecond: () => seed(root, 'second'), snapshot: () => snapshot(root),
    beforeReply(run: () => void | Promise<void>) { beforeSend = run; },
    abortBeforeReply(onAbort: () => void) {
      const controller = new AbortController();
      requestSignal = controller.signal;
      beforeSend = () => { onAbort(); controller.abort(); };
    },
    changeDuringRead() {
      let count = 0;
      onCheck = () => { if (++count === 3) state.generation++; };
    },
  };
}

async function listed(response: Response, expected: unknown) {
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, result: expected });
}

async function denied(response: Response) {
  assert.ok(response.status >= 400, String(response.status));
  assert.doesNotMatch(await response.text(), /first-git|second-git|fixture.invalid|marketplace.json/);
}

test('the registered native connection reads backup sources without repairing the store and isolates two windows', async t => {
  assert.equal(entry.nativeOnly, true);
  assert.equal(entry.documentScope, 'connection');
  const f = await fixture(t);
  const first = await f.openWindow(true);
  const second = await f.openWindow();
  const before = f.snapshot();
  await listed(await first.list(), f.expected);
  await denied(await second.list(first.document, first.ticket));
  await denied(await second.list(second.document, first.ticket));
  await denied(await first.list(first.document, first.ticket, { cookie: 'browser=1' }));
  await first.retire();
  await denied(await first.list());
  await listed(await second.list(), f.expected);
  assert.deepEqual(f.snapshot(), before);
});

test('a held profile or a changed hold during discovery refuses the read without repairing cold files', async t => {
  const f = await fixture(t);
  const window = await f.openWindow();
  const before = f.snapshot();
  f.state.held = true;
  await denied(await window.list());
  f.state.held = false;
  f.changeDuringRead();
  await denied(await window.list());
  assert.equal(f.state.generation, 1);
  await listed(await window.list(), f.expected);
  assert.deepEqual(f.snapshot(), before);
});

test('a completed listing survives a new active hold, then a new read is refused', async t => {
  const f = await fixture(t);
  const window = await f.openWindow();
  f.beforeReply(() => { f.state.generation++; f.state.held = true; });
  await listed(await window.list(), f.expected);
  assert.equal(f.state.held, true);
  await denied(await window.list());
});

for (const mode of ['release', 'cutover', 'retire', 'abort', 'switch', 'return'] as const) {
  test('withholds the finished listing before HTTP delivery on ' + mode, async t => {
    const f = await fixture(t);
    const window = await f.openWindow();
    let reached = false;
    if (mode === 'abort') f.abortBeforeReply(() => { reached = true; });
    else f.beforeReply(async () => {
      reached = true;
      if (mode === 'release') f.release();
      if (mode === 'cutover') f.state.live = false;
      if (mode === 'retire') await window.retire();
      if (mode === 'switch' || mode === 'return') f.switchOwner('owner-b');
      if (mode === 'return') f.switchOwner('owner-a');
    });
    await denied(await window.list());
    assert.ok(reached);
    if (mode === 'switch') {
      const expected = f.seedSecond();
      const second = await f.openWindow();
      await listed(await second.list(), expected);
      await denied(await window.list());
    }
  });
}

test('legacy admission still requires the original strict lease at delivery', async t => {
  const f = await fixture(t, { legacy: true });
  const window = await f.openWindow();
  await listed(await window.list(), f.expected);
  f.beforeReply(() => { f.state.held = true; });
  await denied(await window.list());
  assert.equal(f.state.held, true);
});

type MarketWindow = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['openWindow']>>;

async function result(window: MarketWindow, name: string, args: unknown[] = []) {
  const response = await window.call(name, args);
  const body = await response.json();
  assert.equal(response.status, 200, name + ' ' + JSON.stringify(body.error));
  assert.equal(body.ok, true);
  return body.result;
}

async function projected(window: MarketWindow) {
  const page = await result(window, 'query', [{ scope: 'custom', counts: false }]);
  const custom = page.items.find((row: { sourceMarketName: string }) => row.sourceMarketName === 'first');
  assert.ok(custom?.customIconKey);
  return { pluginId: custom.pluginId, expectedIconKey: custom.customIconKey };
}

test('the account catalog, installation and reviews round trip across native documents without a second writer', async t => {
  const f = await fixture(t, { install: true });
  const first = await f.openWindow();
  const second = await f.openWindow();
  const { sent } = f.prepared!;
  await listed(await first.list(), f.expected);
  const before = f.snapshot();
  assert.equal(
    entries.filter(item => item.access === 'write').map(item => item.channel).join(),
    'plugin-market:prepare-local-share,plugin-market:prepare-share,plugin-market:put-my-review,plugin-market:release-local-share',
  );
  for (const [name, args] of [['snapshot', []], ['query', [{ counts: false }]], ['lookup', [[ghostId]]]] as const) {
    const page = await result(first, name, [...args]);
    assert.ok(page.items.some((item: { pluginId: string }) => item.pluginId === id), name);
  }
  assert.equal((await result(first, 'recommendations'))[0].pluginId, id);
  assert.equal((await result(second, 'recommendations', [[id]]))[0].pluginId, id);
  const detail = await result(first, 'detail', [id]);
  assert.equal(detail.manifest.id, ghostId);
  assert.equal(detail.readme, null);
  assert.equal(Object.hasOwn(await result(first, 'detail', [id, { includeReadme: false }]), 'readme'), false);
  const target = await result(first, 'review-target', [{ pluginId: id }]);
  assert.equal(target.installedVersion, version);
  assert.deepEqual(await result(second, 'reviews', [target, null]), reviews.page);
  assert.deepEqual(await result(second, 'my-review', [target]), reviews.unrated);
  await denied(await second.call('my-review', [target], first.ticket));
  await denied(await second.call('my-review', [{ ...target, ownerKey: 'other' }]));
  await first.retire();
  await denied(await first.call('put-my-review', [target, draft]));
  await denied(await second.call('put-my-review', [target, { ...draft, stars: 6 }]));
  await denied(await second.call('put-my-review', [{ ...target, serverRoot: 'https://other.invalid' }, draft]));
  assert.equal(sent.filter(hop => hop.method === 'PUT').length, 0);
  f.beforeReply(() => { f.state.generation++; f.state.held = true; });
  assert.deepEqual(await result(second, 'put-my-review', [{ ...target, installedVersion: 'forged' }, draft]), reviews.created);
  assert.ok(f.state.held);
  await denied(await second.call('put-my-review', [target, draft]));
  assert.ok(sent.every(hop => hop.version === '1.2.3'));
  const puts = sent.filter(hop => hop.method === 'PUT');
  assert.equal(puts.length, 1);
  assert.equal(puts[0]!.path, mine);
  assert.ok(puts[0]!.authorization);
  assert.deepEqual(puts[0]!.body, { ...draft, installedVersion: version, installedReleaseId: releaseId });
  assert.deepEqual(f.snapshot(), before);
});

test('a hold during dispatch sends no review and a lost reply does not replay the committed PUT', async t => {
  const f = await fixture(t, { install: true });
  const page = await f.openWindow();
  const { hooks, sent } = f.prepared!;
  const target = await result(page, 'review-target', [{ pluginId: id }]);
  const put = () => page.call('put-my-review', [target, draft]);
  hooks.before = hop => { if (hop.method === 'PUT') f.state.generation++; };
  await denied(await put());
  assert.equal(f.state.generation, 1);
  assert.equal(sent.filter(hop => hop.method === 'PUT').length, 0);
  hooks.before = undefined;
  hooks.after = hop => { if (hop.method === 'PUT') throw new Error('response lost'); };
  await denied(await put());
  assert.equal(sent.filter(hop => hop.method === 'PUT').length, 1);
});

test('two windows share only the current installation projection and two simultaneous local icon batches', async t => {
  const f = await fixture(t, { install: false });
  const first = await f.openWindow();
  const second = await f.openWindow();
  const input = await projected(first);
  const wrong = { ...input, expectedIconKey: input.expectedIconKey.slice(0, -1) + (input.expectedIconKey.endsWith('a') ? 'b' : 'a') };
  const loaded = { ...input, status: 'loaded', dataUrl: 'data:image/png;base64,' + Buffer.from('89504e470d0a1a0a121212', 'hex').toString('base64') };
  const before = f.snapshot();
  const requests = f.prepared!.sent.length;
  await denied(await second.call('local-icons', [[input]], first.ticket));
  await denied(await second.call('local-icons', [Array(9).fill(input)]));
  assert.deepEqual(await result(second, 'local-icons', [[wrong, input]]), [{ ...wrong, status: 'missing' }, loaded]);
  const read = PluginMarketService.prototype.localIcons;
  const opened = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let started = 0;
  t.mock.method(PluginMarketService.prototype, 'localIcons', async function (this: PluginMarketService, icons: Parameters<typeof read>[0]) {
    if (++started === 2) opened.resolve();
    if (started <= 2) await resume.promise;
    return read.call(this, icons);
  });
  const one = first.call('local-icons', [[input]]);
  const two = second.call('local-icons', [[input]]);
  try {
    await Promise.race([opened.promise, one.then(() => assert.fail('first batch refused')),
      two.then(() => assert.fail('second batch refused'))]);
    await denied(await second.call('local-icons', [[input]]));
    assert.equal(started, 2);
    await first.retire();
  } finally { resume.resolve(); }
  await denied(await one);
  await listed(await two, [loaded]);
  f.beforeReply(() => { f.state.held = true; f.state.generation++; });
  await listed(await second.call('local-icons', [[input]]), [loaded]);
  assert.equal(f.state.held, true);
  await denied(await second.call('local-icons', [[input]]));
  assert.equal(f.prepared!.sent.length, requests);
  assert.deepEqual(f.snapshot(), before);
  f.state.held = false;
  f.beforeReply(() => {
    const file = path.join(f.root, 'first', 'plugins', 'alpha', 'icon.png');
    fs.renameSync(file, file + '.old');
    fs.copyFileSync(file + '.old', file);
  });
  await denied(await second.call('local-icons', [[input]]));
});

test('a missing installation cannot be replaced by a window claiming an installed version', async t => {
  const f = await fixture(t, { install: false });
  const page = await f.openWindow();
  const target = await result(page, 'review-target', [{ pluginId: id }]);
  assert.equal(target.installedVersion, null);
  await denied(await page.call('put-my-review', [{ ...target, installedVersion: version }, draft]));
  assert.equal(f.prepared!.sent.filter(hop => hop.method === 'PUT').length, 0);
});

test('the original document must still exist when a committed review reaches the HTTP reply', async t => {
  const f = await fixture(t, { install: true });
  const page = await f.openWindow();
  const target = await result(page, 'review-target', [{ pluginId: id }]);
  f.beforeReply(page.retire);
  await denied(await page.call('put-my-review', [target, draft]));
  assert.equal(f.prepared!.sent.filter(hop => hop.method === 'PUT').length, 1);
  await denied(await page.call('my-review', [target]));
});

test('a Device Link execution cannot borrow a registered native window', async t => {
  const f = await fixture(t, { install: false });
  const page = await f.openWindow();
  const target = await result(page, 'review-target', [{ pluginId: id }]);
  f.state.device = true;
  const prior = f.prepared!.sent.length;
  for (const [suffix, args] of Object.entries({
    'list-sources': [], snapshot: [], query: [{}], lookup: [[ghostId]], recommendations: [], detail: [id],
    'review-target': [{ pluginId: id }], reviews: [target], 'my-review': [target],
    'put-my-review': [target, draft], 'local-icons': [[]], 'local-share-detail': [snapshotId],
    'prepare-share': [id, { includeAttribution: false }],
    'prepare-local-share': [f.prepared!.localShareTarget.instanceId, shareOperationId, { includeAttribution: false }, f.prepared!.localShareTarget.expected, false],
    'release-local-share': [shareOperationId],
  })) await denied(await page.call(suffix, args));
  assert.equal(f.prepared!.sent.length, prior);
});

for (const mode of ['release', 'switch', 'generation', 'navigation', 'abort', 'runtime'] as const) {
  test('rejects the original account catalog at HTTP delivery after ' + mode, async t => {
    const f = await fixture(t, { install: false });
    const page = await f.openWindow();
    let reached = false;
    if (mode === 'abort') f.abortBeforeReply(() => { reached = true; });
    else f.beforeReply(async () => {
      reached = true;
      if (mode === 'release') await f.release();
      if (mode === 'switch' || mode === 'generation') f.switchOwner('owner-b');
      if (mode === 'generation') f.switchOwner('owner-a');
      if (mode === 'navigation') await page.retire();
      if (mode === 'runtime') f.state.active = false;
    });
    await denied(await page.call('detail', [id]));
    assert.equal(reached, true);
    assert.ok(f.prepared!.sent.some(hop => hop.path.endsWith('/' + id)));
  });
}

test('sharing channels round-trip over HTTP with document isolation, hold protection, and cleanup', async t => {
  const f = await fixture(t, { install: false });
  const first = await f.openWindow();
  const second = await f.openWindow();
  const { instanceId, expected } = f.prepared!.localShareTarget;

  const prepared = await result(first, 'prepare-share', [id, { includeAttribution: true }]);
  assert.deepEqual(prepared, {
    title: manifest.name, url: `${shareRoot}/s/${shareId}`, imageSvg: '<svg />', attribution: { displayName: 'Dash' },
  });

  const detail = await result(first, 'local-share-detail', [snapshotId]);
  assert.equal(detail.snapshotId, snapshotId);

  const confirm = await result(first, 'prepare-local-share', [
    instanceId, shareOperationId, { includeAttribution: false }, expected, false,
  ]);
  assert.deepEqual(confirm, { confirmationRequired: true });

  await denied(await second.call('release-local-share', [shareOperationId]));

  const published = await result(first, 'prepare-local-share', [
    instanceId, shareOperationId, { includeAttribution: false }, expected, true,
  ]);
  assert.deepEqual(published, { title: 'Local share tool', url: `${shareRoot}/s/${shareId}`, imageSvg: '<svg />' });

  const released = await first.call('release-local-share', [shareOperationId]);
  assert.equal(released.status, 200);
  assert.deepEqual(await released.json(), { ok: true });
  await denied(await first.call('release-local-share', [shareOperationId]));

  f.state.held = true;
  f.state.generation++;
  const beforeHold = f.prepared!.sent.length;
  await denied(await first.call('prepare-share', [id, { includeAttribution: false }]));
  assert.equal(f.prepared!.sent.length, beforeHold);
  f.state.held = false;

  f.beforeReply(() => { f.state.held = true; f.state.generation++; });
  const afterHold = await result(first, 'prepare-share', [id, { includeAttribution: false }]);
  assert.equal(afterHold.url, `${shareRoot}/s/${shareId}`);
  f.state.held = false;

  f.beforeReply(first.retire);
  await denied(await first.call('prepare-share', [id, { includeAttribution: false }]));
});

test('dual-window Desktop proxy enforces focused original window confirmation before Host local-share upload with hold and release', async t => {
  const f = await fixture(t, { install: false });
  const { instanceId: targetInstance, expected } = f.prepared!.localShareTarget;
  const connection = randomUUID();
  const streamAbort = new AbortController();
  const initialOwner = getActiveDataOwnerPushStamp();
  let modelConnection = {
    id: connection,
    instance: f.instanceId,
    owner: { dataOwnerId: initialOwner.dataOwnerId!, ownerGeneration: initialOwner.ownerGeneration },
    signal: streamAbort.signal,
  };
  const ready = Promise.withResolvers<void>();
  const headers = {
    authorization: 'Bearer ' + f.token,
    'x-cindy-host-instance': f.instanceId,
    'x-cindy-model-connection': connection,
    'x-cindy-host-owner': initialOwner.dataOwnerId!,
    'x-cindy-host-owner-generation': String(initialOwner.ownerGeneration),
  };
  const stream = startHostEventStream({
    confirmations: true,
    open: (query, signal) => fetch(f.url + '/events' + query, { headers, signal }),
    onState(s) { if (s.status === 'connected') ready.resolve(); },
    onError: ready.reject,
    onEvent() {},
  });
  t.after(() => {
    streamAbort.abort();
    stream.stop();
  });
  await ready.promise;

  const makeWindow = (wid: number, frameToken: string) => {
    const frame = { frameToken, parent: null, detached: false, isDestroyed: () => false };
    const sender = Object.assign(new EventEmitter(), { id: wid, mainFrame: frame, isDestroyed: () => false });
    let focused = false;
    const browserWindow = { webContents: sender, isFocused: () => focused, isDestroyed: () => false } as unknown as import('electron').BrowserWindow;
    markAppContentWindow(browserWindow);
    return {
      sender,
      window: browserWindow,
      event: { sender, senderFrame: frame } as unknown as import('electron').IpcMainInvokeEvent,
      setFocused(value: boolean) { focused = value; },
    };
  };
  const winA = makeWindow(91, 'e2e-frame-a');
  const winB = makeWindow(92, 'e2e-frame-b');
  const windows = new Map<unknown, import('electron').BrowserWindow>([[winA.sender, winA.window], [winB.sender, winB.window]]);

  const proxy = createHostIpcProxy({
    baseUrl: f.url,
    token: f.token,
    instanceId: f.instanceId,
    modelConnection: () => modelConnection,
    readOwner: () => {
      const stamp = getActiveDataOwnerPushStamp();
      return { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration, canEnterApp: true };
    },
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    applyAuthState: () => {},
  });
  const handlers = new Map<string, (event: import('electron').IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  registerHostIpcProxies({
    ipcMain: { removeHandler: ch => handlers.delete(ch), handle: (ch, fn) => { handlers.set(ch, fn); } },
    proxy,
    entries,
    admit: {
      'trusted-app-renderer': () => {},
      'trusted-main-shell-renderer': () => {},
      'trusted-main-window-main-frame': () => {},
    },
    isFocusedSender: event => isFocusedAppContentWindow(windows.get(event.sender)),
  });

  const prepareLocal = handlers.get('plugin-market:prepare-local-share')!;
  const releaseLocal = handlers.get('plugin-market:release-local-share')!;
  const uploads = () => f.prepared!.sent.filter(hop => hop.path === '/api/local-plugin-shares/uploads').length;
  const opMain = 'wave4-proxy-op-' + 'a'.repeat(16);

  winA.setFocused(false);
  winB.setFocused(false);
  assert.deepEqual(
    await prepareLocal(winA.event, targetInstance, opMain, { includeAttribution: false }, expected, false),
    { confirmationRequired: true },
  );
  assert.equal(uploads(), 0);

  winA.setFocused(false);
  winB.setFocused(true);
  await assert.rejects(
    () => Promise.resolve(prepareLocal(winA.event, targetInstance, opMain, { includeAttribution: false }, expected, true)),
    /\[PERMISSION_DENIED\]/,
  );
  await assert.rejects(
    () => Promise.resolve(prepareLocal(winB.event, targetInstance, opMain, { includeAttribution: false }, expected, true)),
    /\[PERMISSION_DENIED\]/,
  );
  assert.equal(uploads(), 0);

  winA.setFocused(true);
  winB.setFocused(false);
  f.state.held = true;
  f.state.generation++;
  await assert.rejects(
    () => Promise.resolve(prepareLocal(winA.event, targetInstance, opMain, { includeAttribution: false }, expected, true)),
  );
  assert.equal(uploads(), 0);
  f.state.held = false;

  const published = await prepareLocal(winA.event, targetInstance, opMain, { includeAttribution: false }, expected, true);
  assert.deepEqual(published, { title: 'Local share tool', url: `${shareRoot}/s/${shareId}`, imageSvg: '<svg />' });
  assert.equal(uploads(), 1);

  const attributed = await prepareLocal(winA.event, targetInstance, opMain, { includeAttribution: true }, expected, true);
  assert.deepEqual(attributed, {
    title: 'Local share tool', url: `${shareRoot}/s/${shareId}`, imageSvg: '<svg />', attribution: { displayName: 'Dash' },
  });
  assert.equal(uploads(), 1);

  winA.setFocused(false);
  await releaseLocal(winA.event, opMain);
  winA.setFocused(true);
  await assert.rejects(
    () => Promise.resolve(prepareLocal(winA.event, targetInstance, opMain, { includeAttribution: false }, expected, true)),
    /\[PERMISSION_DENIED\]/,
  );

  const opNav = 'wave4-proxy-nav-' + 'b'.repeat(16);
  assert.deepEqual(
    await prepareLocal(winA.event, targetInstance, opNav, { includeAttribution: false }, expected, false),
    { confirmationRequired: true },
  );
  winA.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  winA.sender.emit('did-navigate');
  await assert.rejects(
    () => Promise.resolve(prepareLocal(winA.event, targetInstance, opNav, { includeAttribution: false }, expected, true)),
    /\[PERMISSION_DENIED\]/,
  );

  const opSwitch = 'wave4-proxy-sw-' + 'c'.repeat(16);
  assert.deepEqual(
    await prepareLocal(winA.event, targetInstance, opSwitch, { includeAttribution: false }, expected, false),
    { confirmationRequired: true },
  );
  f.switchOwner('owner-b');
  modelConnection = {
    ...modelConnection,
    owner: { dataOwnerId: getActiveDataOwnerPushStamp().dataOwnerId!, ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration },
  };
  await assert.rejects(
    () => Promise.resolve(prepareLocal(winA.event, targetInstance, opSwitch, { includeAttribution: false }, expected, true)),
    /\[PERMISSION_DENIED\]/,
  );
  assert.equal(uploads(), 1);
});
