import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { chromium } from 'playwright-core';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { isFocusedAppContentWindow, markAppContentWindow } from '../../../desktop/src/main/windowFocusClassifier.js';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.js';
import type { PluginMarketItem } from '../../../desktop/src/shared/pluginMarket.js';
import { installedGhostStoragePart, pluginInstallStoragePart, pluginNewInstallRelId } from '../../../desktop/src/shared/pluginIdentity.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { createForgeInstallAutoConsentStore } from '../../../desktop/src/main/cindy-brain/ghostInstallAutoConsent.js';
import { trackPluginEngineSession } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { PluginMarketService } from '../../../desktop/src/main/plugin-market/service.js';
import { PluginMarketLedger } from '../../../desktop/src/main/plugin-market/ledger.js';
import { createWave4RuntimeOwners, createWave4WindowRegistrar } from '../agent/wave4/runtimeOwners.js';
import { createHostGhostManager } from '../plugins-installed.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.js';
import type { MarketInstallAccess } from '../plugins/market-install.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { createHostPluginLifecycle } from './plugin-lifecycle-stage5.js';
import { startHostEventStream, type HostMarketInstallProgressFrame } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, HOST_IPC_MANIFEST_PATH, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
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
import { assembleHostFamilies, createHostNativeOwnerEvents, HOST_FAMILY_ASSEMBLY } from './manifest.js';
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
  lease: NonNullable<Wave4MarketServices['admission']>, install: boolean, isProfileHeld: () => boolean = () => false,
  record?: (step: string) => void) {
  const owner = 'owner-a';
  const state = {
    token: 'synthetic',
    before: undefined as Hook | undefined,
    after: undefined as Hook | undefined,
    removals: [] as Array<Record<string, unknown>>,
  };
  t.mock.method(chromium, 'launch', () => {
    assert.fail('unexpected chromium.launch in wave4-market test');
  });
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
  cleanup.after(() => {
    record?.('dispose-manager');
    manager.disposeNotificationIndex();
  });
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: owner, manager, log, isProfileHeld,
    chromium: { available: false, code: 'CHROMIUM_START_FAILED', message: 'Chromium disabled in wave4-market test' },
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write() { assert.fail('credential write'); }, remove() { return assert.fail('credential delete'); } },
    getLoginEmail: () => null, getUser: () => null, getSession: () => undefined,
    invalidateFileConfirmations() {}, requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish() {},
  });
  cleanup.after(async () => {
    record?.('close-runtime');
    await runtime.close();
  });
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
    if (hop.path.endsWith('/reviews')) {
      const written = reviews.page.items.filter((review: { text: string }) => review.text);
      const mode = dest.searchParams.get('textOnly');
      const items = (mode === 'true' ? written : reviews.page.items).map((item: object, index: number) =>
        index ? item : { ...item, isMine: true });
      return Response.json({ ...reviews.page, items, ...(mode === null ? {} : { textCount: written.length }) });
    }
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
    if (['/api/plugins', '/api/plugins/catalog', '/api/plugins/defaults'].includes(hop.path)) {
      return Response.json({ ...page, ...(state.removals.length ? { removals: state.removals } : {}) });
    }
    throw new Error('Unexpected market path');
  });
  return { runtime, manager, ledger, serverApi, sent, hooks: state, localShareTarget };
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

function documentIdV7() {
  const time = Date.now().toString(16).padStart(12, '0');
  return time.slice(0, 8) + '-' + time.slice(8) + '-7' + randomUUID().slice(15);
}

async function fixture(context: TestContext, { legacy, install, org, bindWindow, ownerDb, onCleanupStep }: {
  legacy?: boolean;
  install?: boolean;
  org?: { orgId: string; orgSlug: string };
  bindWindow?: boolean;
  ownerDb?: boolean;
  onCleanupStep?: (step: string) => void;
} = {}) {
  const record = (step: string) => { onCleanupStep?.(step); };
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave4-market-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'import');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    record('rm-root');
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
  t.after(async () => {
    record('release-occupancy');
    await occupancy.release();
  });
  const real = occupancy.admission;
  assert.ok(real);
  const admission = legacy ? { profile, release: real.release, assertCurrent: real.assertCurrent } : real;
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => {
    record('clear-owner');
    switchOwner(null);
  });
  switchOwner('owner-a');
  const expected = seed(root, 'first');
  const readSessionOwnerStamp = () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp();
  const sessionControlAdmission = createSessionControlAdmission(admission, readSessionOwnerStamp, onAppSessionInvalidated);
  assert.ok(sessionControlAdmission);
  t.after(() => {
    record('dispose-session-admission');
    sessionControlAdmission.dispose();
  });
  const writable = createHostWriteAdmission(() => state.held ? 'Held' : null, isAppSessionBoundaryPending);
  const eventHub = createEventHub();
  let onCheck: (() => void) | undefined;
  const instanceId = randomUUID();
  const windowKeys = bindWindow ? generateKeyPairSync('ed25519') : null;
  let owners!: ReturnType<typeof createWave4RuntimeOwners>;
  const original = createHostConfirmations({
    current: () => !!readSessionOwnerStamp(),
    ...(bindWindow ? {
      onRegistered: createWave4WindowRegistrar((reg, binding) => owners.registerSessionWindow(reg, binding)),
    } : {}),
  });
  t.after(() => {
    record('close-original-confirmations');
    original.close();
  });
  let openedDb: Awaited<ReturnType<typeof openOwnerDatabase>> | null = null;
  if (ownerDb) {
    const layout = hostRuntimeLayout();
    const sqliteVecExtPath = process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath;
    configureSqliteVecExtPath(sqliteVecExtPath);
    openedDb = await openOwnerDatabase({
      userDataDir: profile,
      ownerId: 'owner-a',
      isPackaged: false,
      drizzleDir: layout.drizzleDir,
      sqliteVecExtPath,
    });
    const dbClient = createDbClientForHandle({ db: openedDb.db, drizzle: openedDb.drizzle });
    setCurrentDbClient(dbClient, 'owner-a');
    const activeOpenedDb = openedDb;
    t.after(async () => {
      record('clear-current-db');
      clearCurrentDbClient(dbClient);
      record('dispose-db-client');
      try {
        await dbClient.dispose();
      } finally {
        record('close-owner-db');
        activeOpenedDb.db.close();
      }
    });
  }
  let vaultDb: Database.Database | null = null;
  if (install !== undefined) {
    vaultDb = new Database(path.join(root, 'vault.db'));
    const activeVaultDb = vaultDb;
    t.after(() => {
      record('close-vault-db');
      activeVaultDb.close();
    });
    vaultDb.exec('CREATE TABLE vault (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }
  owners = createWave4RuntimeOwners({
    profileDir: profile, instanceId, admission: () => admission, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, assertWritable: writable.assertWritable,
    heldReason: writable.reason, profileHoldGeneration: () => state.generation, orca: () => null, maker: () => null,
    captureDocument: (request, lease) => confirmations.captureDocument(request, getActiveDataOwnerPushStamp, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  const prepared = install === undefined ? null : await prepareMarket(context, t, root, profile, real, install, () => state.held, record);
  if (prepared && vaultDb) {
    const activeVaultDb = vaultDb;
    const vaultStore = {
      read: (key: string) => (activeVaultDb.prepare('SELECT value FROM vault WHERE id = ?').pluck().get(key) as string | undefined) ?? null,
      write: (key: string, val: string) => { activeVaultDb.prepare('INSERT OR REPLACE INTO vault VALUES (?, ?)').run(key, val); },
      remove: (key: string) => { activeVaultDb.prepare('DELETE FROM vault WHERE id = ?').run(key); },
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
          accountUser: org
            ? { id: 'owner-a', membershipKind: 'org' as const, orgId: org.orgId, orgSlug: org.orgSlug }
            : { id: 'owner-a', membershipKind: 'personal' as const, orgId: null, orgSlug: null },
          hostWriteRefusal: writable.reason,
          inputQueue: { profileHoldGeneration: () => state.generation, profileHoldReason: writable.reason },
          publish: (channel, payload) => {
            eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp: getActiveDataOwnerPushStamp() });
          },
          hostLog: log,
          readTargetedConfirmations: () => confirmations,
        },
      },
    });
  }
  t.after(async () => {
    record('retire-owners');
    await owners.retire();
  });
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
  assert.equal(entries.length, 27);
  for (const channel of ['plugin-market:feedback', 'plugin-market:feedback-write', 'plugin-market:reviews:v4']) {
    assert.equal(typeof bindings[channel], 'function');
  }
  assert.equal(entries.find(entry => entry.channel === 'plugin-market:public-previews')?.access, 'read');
  assert.equal(entries.find(entry => entry.channel === 'plugin-market:organization-previews')?.access, 'read');
  assert.equal(entries.find(entry => entry.channel === 'plugin-market:pending-updates')?.access, 'read');
  assert.equal(entries.find(entry => entry.channel === 'plugin-market:public-share-preview')?.access, 'read');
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
    profileHold: writable.reason,
    ...(windowKeys ? { nativeWindowPublicKey: windowKeys.publicKey } : {}),
    requiresNativeOwnerEvent: createHostNativeOwnerEvents(),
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
    record('close-server');
    confirmations.close();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function openWindow(probeAll = false, role: 'main' | 'secondary' = 'main') {
    const owner = getActiveDataOwnerPushStamp();
    const connection = randomUUID();
    const document = bindWindow ? documentIdV7() : randomUUID();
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
    const receivedEvents: Array<Record<string, unknown>> = [];
    const receivedProgress: HostMarketInstallProgressFrame[] = [];
    const eventWaiters = new Set<(event: Record<string, unknown>) => void>();
    const progressWaiters = new Set<(frame: HostMarketInstallProgressFrame) => void>();
    const waiterTimers = new Set<ReturnType<typeof setTimeout>>();
    const ready = Promise.withResolvers<void>();
    let challenge: string | null = null;
    const stream = startHostEventStream({
      confirmations: true,
      open: async (query, signal) => {
        const res = await fetch(url + '/events' + query, { headers, signal });
        challenge = res.headers.get('x-cindy-window-challenge');
        return res;
      },
      onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject,
      onEvent(event) {
        const record = event as Record<string, unknown>;
        receivedEvents.push(record);
        for (const waiter of [...eventWaiters]) waiter(record);
      },
      onMarketInstallProgress(frame) {
        receivedProgress.push(frame);
        for (const waiter of [...progressWaiters]) waiter(frame);
      },
    });
    t.after(() => {
      record('stop-stream');
      for (const timer of waiterTimers) clearTimeout(timer);
      waiterTimers.clear();
      eventWaiters.clear();
      progressWaiters.clear();
      stream.stop();
    });
    await ready.promise;
    const waitForEvent = (predicate: (event: Record<string, unknown>) => boolean, timeoutMs = 15_000) => {
      const existing = receivedEvents.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiterTimers.delete(timer);
          eventWaiters.delete(onRecord);
          reject(new Error('Timed out waiting for event'));
        }, timeoutMs);
        timer.unref?.();
        waiterTimers.add(timer);
        const onRecord = (record: Record<string, unknown>) => {
          if (!predicate(record)) return;
          clearTimeout(timer);
          waiterTimers.delete(timer);
          eventWaiters.delete(onRecord);
          resolve(record);
        };
        eventWaiters.add(onRecord);
      });
    };
    const waitForProgress = (predicate: (frame: HostMarketInstallProgressFrame) => boolean, timeoutMs = 15_000) => {
      const existing = receivedProgress.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<HostMarketInstallProgressFrame>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiterTimers.delete(timer);
          progressWaiters.delete(onFrame);
          reject(new Error('Timed out waiting for progress'));
        }, timeoutMs);
        timer.unref?.();
        waiterTimers.add(timer);
        const onFrame = (frame: HostMarketInstallProgressFrame) => {
          if (!predicate(frame)) return;
          clearTimeout(timer);
          waiterTimers.delete(timer);
          progressWaiters.delete(onFrame);
          resolve(frame);
        };
        progressWaiters.add(onFrame);
      });
    };
    const born = Date.now();
    const openPayload: Record<string, unknown> = { operation: 'open', born };
    if (windowKeys && challenge) {
      const message = ['cindy-window-open', 1, 2, instanceId, connection, challenge, 1, document, born,
        owner.dataOwnerId, owner.ownerGeneration, role];
      openPayload.windowBinding = {
        version: 1,
        streamId: connection,
        connectionGeneration: 1,
        documentId: document,
        ownerStamp: owner,
        windowRole: role,
        proof: sign(null, Buffer.from(JSON.stringify(message)), windowKeys.privateKey).toString('base64url'),
      };
    }
    const opened = await post('internal:document-lifetime', openPayload);
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    assert.ok(route.authenticatedDocument(connection, document, owner));
    return {
      document, connection, ticket, receivedEvents, receivedProgress, waitForEvent, waitForProgress,
      resolveInstallConsent: (body: Record<string, unknown>) => fetch(url + '/api/ghosts/install-consent/resolve', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: document },
        body: JSON.stringify(body),
      }),
      call: (suffix: string, args: unknown[] = [], documentTicket = ticket) =>
        post('plugin-market:' + suffix, { args, documentTicket }),
      list: (doc = document, documentTicket = ticket, extra = {}) => post(channel, { args: [], documentTicket }, doc, extra),
      async retire() {
        assert.equal((await post('internal:document-lifetime', { operation: 'retire', ticket })).status, 200);
      },
    };
  }
  return {
    root, profile, owners, eventHub, prepared, state, expected, openWindow, release: occupancy.release, switchOwner,
    url, token, instanceId, after: t.after, recordCleanup: record, ownerDb: openedDb, vaultDb,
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
    'plugin-market:consume-removal-notice,plugin-market:feedback-write,plugin-market:install,plugin-market:install-local-share,plugin-market:prepare-local-share,plugin-market:prepare-share,plugin-market:put-my-review,plugin-market:release-local-share',
  );
  for (const [name, args] of [['snapshot', []], ['query', [{ counts: false }]], ['lookup', [[ghostId]]]] as const) {
    const page = await result(first, name, [...args]);
    assert.ok(page.items.some((item: { pluginId: string }) => item.pluginId === id), name);
  }
  assert.equal((await result(first, 'recommendations'))[0].pluginId, id);
  assert.deepEqual(await result(first, 'organization-previews', [[id]]), []);
  assert.equal((await result(first, 'public-previews', [[id]]))[0]?.pluginId, id);
  assert.equal((await result(second, 'recommendations', [[id]]))[0].pluginId, id);
  const detail = await result(first, 'detail', [id]);
  assert.equal(detail.manifest.id, ghostId);
  assert.equal(detail.readme, null);
  assert.equal(Object.hasOwn(await result(first, 'detail', [id, { includeReadme: false }]), 'readme'), false);
  const target = await result(first, 'review-target', [{ pluginId: id }]);
  assert.equal(target.installedVersion, version);
  assert.deepEqual(await result(second, 'reviews', [target, null]), reviews.page);
  const written = reviews.page.items.filter((review: { text: string }) => review.text);
  assert.deepEqual(await result(second, 'reviews:v2', [target, null, true]), { ...reviews.page, items: written, textCount: written.length });
  assert.deepEqual(await result(second, 'reviews:v2', [target, null, false]), { ...reviews.page, textCount: written.length });
  const marked = await result(second, 'reviews:v3', [target, null, false]);
  assert.deepEqual(marked.items[0], { ...reviews.page.items[0], isMine: true });
  assert.equal(marked.textCount, written.length);
  assert.deepEqual(await result(second, 'reviews:v3', [target, null, true]), { ...reviews.page, items: [], textCount: 0 });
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

test('a connected author without a local install can read and reply only in the original market account', async t => {
  const f = await fixture(t, { install: false });
  const page = await f.openWindow();
  const { hooks, sent } = f.prepared!;
  const ref = { pluginId: id, id: 'review-1', revision: '46f902da-c5da-484d-ab21-fe56442969a5' };
  const notice = { ...ref, name: ghostId, kind: 'review' };
  const row = { ...notice, updatedAt: '2026-12-24T00:00:00.000Z', stars: 4, version, text: 'How do I select a folder?' };
  const target = await result(page, 'review-target', [{ pluginId: id }]);
  const path = '/api/plugins/' + id + '/reviews/feedback';
  hooks.after = hop => {
    if (hop.path === '/api/plugins/review-feedback') return Response.json([notice]);
    if (hop.path === path) return Response.json(hop.method === 'GET' ? [row] : { applied: true });
  };
  assert.deepEqual(await result(page, 'feedback', [null, []]), [notice]);
  assert.deepEqual(await result(page, 'feedback', [target, [ref.id]]), [row]);
  assert.deepEqual(await result(page, 'feedback', [target, [ref.id], { recent: true }]), [row]);
  const read = { pluginId: ref.pluginId, action: 'read', kind: 'review' };
  const reply = { ...ref, action: 'message', messageId: '11111111-1111-4111-8111-111111111111', expectedHead: ref.revision, text: 'Use the folder picker.' };
  assert.equal(await result(page, 'feedback-write', [null, read]), true);
  assert.equal(await result(page, 'feedback-write', [target, reply]), true);
  await denied(await page.call('feedback-write', [{ ...target, ownerKey: 'other' }, reply]));
  const writes = sent.filter(hop => hop.path === path && hop.method === 'PUT');
  assert.deepEqual(writes.map(hop => hop.body), [read, reply]);
  assert.ok(writes.every(hop => hop.authorization));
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
    'organization-previews': [[id]], 'public-previews': [[id]],
    'review-target': [{ pluginId: id }], reviews: [target], 'reviews:v2': [target, null, true], 'reviews:v3': [target, null, true], 'my-review': [target],
    'put-my-review': [target, draft], 'local-icons': [[]], 'local-share-detail': [snapshotId],
    'public-share-preview': ['https://share.invalid/s/' + 'p'.repeat(32)],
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
  f.after(() => {
    f.recordCleanup('stop-stream');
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

function assertDependencyCleanupOrder(
  steps: readonly string[],
  f: { readonly root: string; readonly ownerDb: { readonly db: { readonly open: boolean } } | null; readonly vaultDb: { readonly open: boolean } | null },
  options: { readonly expectStreams?: number } = {},
) {
  const indexOf = (name: string) => {
    const idx = steps.indexOf(name);
    assert.ok(idx >= 0, `missing cleanup step ${name} in [${steps.join(' -> ')}]`);
    return idx;
  };
  const stopStreams = steps.flatMap((name, idx) => (name === 'stop-stream' ? [idx] : []));
  if (options.expectStreams !== undefined) {
    assert.equal(stopStreams.length, options.expectStreams, steps.join(' -> '));
  }
  const closeServer = indexOf('close-server');
  const retireOwners = indexOf('retire-owners');
  const closeRuntime = indexOf('close-runtime');
  const disposeManager = indexOf('dispose-manager');
  const closeVaultDb = indexOf('close-vault-db');
  const clearCurrentDb = indexOf('clear-current-db');
  const disposeDbClient = indexOf('dispose-db-client');
  const closeOwnerDb = indexOf('close-owner-db');
  const releaseOccupancy = indexOf('release-occupancy');
  const rmRoot = indexOf('rm-root');
  for (const idx of stopStreams) {
    assert.ok(idx < closeServer, steps.join(' -> '));
  }
  assert.ok(closeServer < retireOwners, steps.join(' -> '));
  assert.ok(retireOwners < closeRuntime, steps.join(' -> '));
  assert.ok(closeRuntime < disposeManager, steps.join(' -> '));
  assert.ok(disposeManager < closeVaultDb, steps.join(' -> '));
  assert.ok(closeVaultDb < clearCurrentDb, steps.join(' -> '));
  assert.ok(clearCurrentDb < disposeDbClient, steps.join(' -> '));
  assert.ok(disposeDbClient < closeOwnerDb, steps.join(' -> '));
  assert.ok(closeOwnerDb < releaseOccupancy, steps.join(' -> '));
  assert.ok(releaseOccupancy < rmRoot, steps.join(' -> '));
  assert.equal(rmRoot, steps.length - 1, steps.join(' -> '));
  assert.equal(getCurrentDbClientSnapshot(), null);
  assert.equal(f.ownerDb?.db.open, false);
  assert.equal(f.vaultDb?.open, false);
  assert.equal(fs.existsSync(f.root), false);
}

test('Host sole-writer removal reconciliation purges org plugin, emits native owner push, revokes active Forge auto-consent and consumes once over loopback', async t => {
  const orgId = 'org-wave4-1';
  const orgSlug = 'acme';
  const orgPluginId = 'c' + '8'.repeat(24);
  const orgGhostId = 'org-removed-loopback';
  const cleanupSteps: string[] = [];
  const f = await fixture(t, {
    install: false,
    org: { orgId, orgSlug },
    ownerDb: true,
    onCleanupStep: step => cleanupSteps.push(step),
  });
  t.after(() => assertDependencyCleanupOrder(cleanupSteps, f, { expectStreams: 2 }));
  const prepared = f.prepared!;
  const win = await f.openWindow();

  const webEvents: Array<Record<string, unknown>> = [];
  const webReady = Promise.withResolvers<void>();
  const webStream = startHostEventStream({
    open: (query, signal) => fetch(f.url + '/events' + query, {
      headers: { authorization: 'Bearer ' + f.token },
      signal,
    }),
    onState(s) { if (s.status === 'connected') webReady.resolve(); },
    onError: webReady.reject,
    onEvent(event) { webEvents.push(event as Record<string, unknown>); },
  });
  f.after(() => {
    f.recordCleanup('stop-stream');
    webStream.stop();
  });
  await webReady.promise;

  const orgPkgPath = await writeTestCindyPackage(
    path.join(f.root, 'org-removed.cindy'),
    {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: orgGhostId,
      name: 'Org Removed Loopback',
      kind: 'chip',
      version: '1.0.0',
      entry: 'main.js',
      tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
    },
    { 'main.js': 'export {}' },
  );
  const orgBytes = await fs.promises.readFile(orgPkgPath);
  const orgSha = createHash('sha256').update(orgBytes).digest('hex');
  const installed = await prepared.manager.install(orgPkgPath, {
    namespace: orgSlug,
    expectedPackageSha256: orgSha,
    registrySource: 'market',
    pluginId: orgPluginId,
  });
  assert.ok(!('rejection' in installed));
  prepared.manager.list();
  prepared.ledger.upsertInstallation({
    pluginId: orgPluginId,
    ghostId: orgGhostId,
    namespace: orgSlug,
    scope: 'organization',
    organizationId: orgId,
    releaseId: 'c' + '9'.repeat(24),
    version: '1.0.0',
    sha256: orgSha,
    source: 'market',
    installed: true,
    updatedAt: new Date().toISOString(),
  });
  prepared.hooks.removals = [{
    pluginId: orgPluginId,
    ghostId: orgGhostId,
    namespace: orgSlug,
    scope: 'organization',
    organizationId: orgId,
    action: 'purge',
    removedAt: new Date().toISOString(),
  }];

  const storagePart = installedGhostStoragePart(installed.ghost);
  const sourceDir = path.join(f.root, 'forge-org-src');
  const activeAuto = createForgeInstallAutoConsentStore(() => ownerScopedPath(f.profile, 'owner-a', 'plugin-forge-auto-consent.json'));
  const siblingAuto = createForgeInstallAutoConsentStore(() => ownerScopedPath(f.profile, 'owner-b', 'plugin-forge-auto-consent.json'));
  await activeAuto.grant(storagePart, { ghostId: orgGhostId, namespace: orgSlug, sourceDir });
  await siblingAuto.grant(storagePart, { ghostId: orgGhostId, namespace: orgSlug, sourceDir });

  const reconciled = await f.owners.reconcileMarketRemovals({ legacyCatalog: true, trigger: 'owner-ready' });
  assert.equal(reconciled.outcome, 'completed');
  assert.equal(reconciled.hasPendingRemovalNotice, true);
  assert.equal(prepared.manager.listReadOnly().some(g => g.manifest.id === orgGhostId), false);
  assert.equal(prepared.ledger.installationForPlugin({ ghostId: orgGhostId, namespace: orgSlug })?.installed, false);
  assert.equal(activeAuto.has(storagePart, sourceDir), false);
  assert.equal(siblingAuto.has(storagePart, sourceDir), true);

  const push = await win.waitForEvent(
    e => e.type === 'plugin_push' && e.channel === 'plugin-market:removal-notice-available',
  );
  assert.ok(push, JSON.stringify(win.receivedEvents));
  assert.deepEqual(push.ownerStamp, getActiveDataOwnerPushStamp());
  assert.equal(webEvents.some(e => e.channel === 'plugin-market:removal-notice-available'), false);

  f.state.device = true;
  const deviceDenied = await win.call('consume-removal-notice');
  assert.equal(deviceDenied.status, 403);
  f.state.device = false;

  f.state.held = true;
  f.state.generation += 1;
  const heldConsume = await win.call('consume-removal-notice');
  assert.ok(heldConsume.status >= 400);
  f.state.held = false;

  const consumed = await win.call('consume-removal-notice');
  assert.equal(consumed.status, 200);
  assert.deepEqual(await consumed.json(), { ok: true, result: { count: 1, name: 'Org Removed Loopback' } });

  const again = await win.call('consume-removal-notice');
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { ok: true, result: null });
});

test('Host sole-writer recovers default install, automatic upgrade and org removal after hold/resume without loss or duplicate writes', async t => {
  const orgId = 'org-wave4-sync-1';
  const orgSlug = 'acme';
  const defaultPluginId = 'c' + '4'.repeat(24);
  const defaultReleaseId = 'c' + '5'.repeat(24);
  const defaultGhostId = 'default-sync-tool';
  const upgradePluginId = 'c' + '6'.repeat(24);
  const upgradeV1ReleaseId = 'c' + '7'.repeat(24);
  const upgradeV2ReleaseId = 'c' + '8'.repeat(24);
  const upgradeGhostId = 'auto-upgrade-tool';
  const removedPluginId = 'c' + '9'.repeat(24);
  const removedGhostId = 'org-removed-sync';

  const cleanupSteps: string[] = [];
  const f = await fixture(t, {
    install: false,
    org: { orgId, orgSlug },
    ownerDb: true,
    onCleanupStep: step => cleanupSteps.push(step),
  });
  t.after(() => assertDependencyCleanupOrder(cleanupSteps, f, { expectStreams: 1 }));
  const prepared = f.prepared!;
  const win = await f.openWindow();

  const defaultManifest = {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: defaultGhostId, name: 'Default Sync Tool',
    kind: 'chip', version: '1.0.0', entry: 'main.js',
    tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
  };
  const defaultPkgPath = await writeTestCindyPackage(path.join(f.root, 'default-v1.cindy'), defaultManifest, { 'main.js': 'export const v = 1;' });
  const defaultBytes = await fs.promises.readFile(defaultPkgPath);
  const defaultSha = createHash('sha256').update(defaultBytes).digest('hex');

  const upgradeManifestV1 = {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: upgradeGhostId, name: 'Auto Upgrade Tool',
    kind: 'chip', version: '1.0.0', entry: 'main.js',
    tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
  };
  const upgradeManifestV2 = { ...upgradeManifestV1, version: '2.0.0' };
  const upgradeV1Path = await writeTestCindyPackage(path.join(f.root, 'upgrade-v1.cindy'), upgradeManifestV1, { 'main.js': 'export const v = 1;' });
  const upgradeV1Bytes = await fs.promises.readFile(upgradeV1Path);
  const upgradeV1Sha = createHash('sha256').update(upgradeV1Bytes).digest('hex');
  const upgradeV2Path = await writeTestCindyPackage(path.join(f.root, 'upgrade-v2.cindy'), upgradeManifestV2, { 'main.js': 'export const v = 2;' });
  const upgradeV2Bytes = await fs.promises.readFile(upgradeV2Path);
  const upgradeV2Sha = createHash('sha256').update(upgradeV2Bytes).digest('hex');

  const installedUpgradeV1 = await prepared.manager.install(upgradeV1Path, {
    namespace: null,
    expectedPackageSha256: upgradeV1Sha,
    registrySource: 'market',
    pluginId: upgradePluginId,
  });
  assert.ok(!('rejection' in installedUpgradeV1));
  prepared.ledger.upsertInstallation({
    pluginId: upgradePluginId,
    ghostId: upgradeGhostId,
    namespace: null,
    scope: 'public',
    organizationId: null,
    releaseId: upgradeV1ReleaseId,
    version: '1.0.0',
    sha256: upgradeV1Sha,
    source: 'market',
    installed: true,
    updatedAt: new Date().toISOString(),
  });

  const removedPkgPath = await writeTestCindyPackage(
    path.join(f.root, 'removed-sync.cindy'),
    {
      schemaVersion: 3, minCindyVersion: '0.1.61', id: removedGhostId, name: 'Org Removed Sync',
      kind: 'chip', version: '1.0.0', entry: 'main.js',
      tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
    },
    { 'main.js': 'export {}' },
  );
  const removedBytes = await fs.promises.readFile(removedPkgPath);
  const removedSha = createHash('sha256').update(removedBytes).digest('hex');
  const installedRemoved = await prepared.manager.install(removedPkgPath, {
    namespace: orgSlug,
    expectedPackageSha256: removedSha,
    registrySource: 'market',
    pluginId: removedPluginId,
  });
  assert.ok(!('rejection' in installedRemoved));
  prepared.manager.list();
  prepared.ledger.upsertInstallation({
    pluginId: removedPluginId,
    ghostId: removedGhostId,
    namespace: orgSlug,
    scope: 'organization',
    organizationId: orgId,
    releaseId: 'c' + '0'.repeat(24),
    version: '1.0.0',
    sha256: removedSha,
    source: 'market',
    installed: true,
    updatedAt: new Date().toISOString(),
  });

  const defaultSummary = {
    id: defaultPluginId, ghostId: defaultGhostId, scope: 'public', publisherKind: 'official',
    namespace: null, organizationId: null, defaultInstall: true,
    name: defaultManifest.name, description: null, author: null,
    currentRelease: { id: defaultReleaseId, version: '1.0.0', sha256: defaultSha, sizeBytes: defaultBytes.length, publishedAt: '2026-12-17T00:00:00.000Z' },
  };
  const upgradeSummary = {
    id: upgradePluginId, ghostId: upgradeGhostId, scope: 'public', publisherKind: 'official',
    namespace: null, organizationId: null, defaultInstall: false,
    name: upgradeManifestV2.name, description: null, author: null,
    currentRelease: { id: upgradeV2ReleaseId, version: '2.0.0', sha256: upgradeV2Sha, sizeBytes: upgradeV2Bytes.length, publishedAt: '2026-12-17T00:00:00.000Z' },
  };
  const removalNotice = {
    pluginId: removedPluginId, ghostId: removedGhostId, namespace: orgSlug,
    scope: 'organization', organizationId: orgId, action: 'purge', removedAt: new Date().toISOString(),
  };

  let downloadCalls = 0;
  prepared.hooks.after = hop => {
    if (hop.path === '/api/plugins' || hop.path === '/api/plugins/catalog' || hop.path === '/api/plugins/defaults') {
      return Response.json({
        schemaVersion: 2,
        plugins: [defaultSummary, upgradeSummary],
        removals: [removalNotice],
        nextCursor: null,
        counts: null,
      });
    }
    if (hop.path === `/api/plugins/${defaultPluginId}`) {
      return Response.json({
        schemaVersion: 2,
        plugin: { ...defaultSummary, currentRelease: { ...defaultSummary.currentRelease, manifest: { ...defaultManifest, namespace: null } } },
      });
    }
    if (hop.path === `/api/plugins/${upgradePluginId}`) {
      return Response.json({
        schemaVersion: 2,
        plugin: { ...upgradeSummary, currentRelease: { ...upgradeSummary.currentRelease, manifest: { ...upgradeManifestV2, namespace: null } } },
      });
    }
    if (hop.path === `/api/plugins/${defaultPluginId}/releases/${defaultReleaseId}/download`) {
      downloadCalls += 1;
      return Response.json({
        url: `${objectRoot}/default-v1.cindy`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        pluginId: defaultPluginId,
        ghostId: defaultGhostId,
        releaseId: defaultReleaseId,
        namespace: null,
        sizeBytes: defaultBytes.length,
        sha256: defaultSha,
      });
    }
    if (hop.path === `/api/plugins/${upgradePluginId}/releases/${upgradeV2ReleaseId}/download`) {
      downloadCalls += 1;
      return Response.json({
        url: `${objectRoot}/upgrade-v2.cindy`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        pluginId: upgradePluginId,
        ghostId: upgradeGhostId,
        releaseId: upgradeV2ReleaseId,
        namespace: null,
        sizeBytes: upgradeV2Bytes.length,
        sha256: upgradeV2Sha,
      });
    }
    if (hop.path === '/default-v1.cindy') return new Response(defaultBytes, { headers: { 'content-length': String(defaultBytes.length) } });
    if (hop.path === '/upgrade-v2.cindy') return new Response(upgradeV2Bytes, { headers: { 'content-length': String(upgradeV2Bytes.length) } });
    return undefined;
  };

  const defaultStorage = pluginInstallStoragePart(pluginNewInstallRelId({ namespace: null, ghostId: defaultGhostId }));
  const upgradeStorage = installedGhostStoragePart(installedUpgradeV1.ghost);
  const removedStorage = installedGhostStoragePart(installedRemoved.ghost);
  const sourceDir = path.join(f.root, 'forge-sync-src');
  const activeAuto = createForgeInstallAutoConsentStore(() => ownerScopedPath(f.profile, 'owner-a', 'plugin-forge-auto-consent.json'));
  const siblingAuto = createForgeInstallAutoConsentStore(() => ownerScopedPath(f.profile, 'owner-b', 'plugin-forge-auto-consent.json'));
  for (const [part, gId, ns] of [
    [defaultStorage, defaultGhostId, null],
    [upgradeStorage, upgradeGhostId, null],
    [removedStorage, removedGhostId, orgSlug],
  ] as const) {
    await activeAuto.grant(part, { ghostId: gId, namespace: ns, sourceDir });
    await siblingAuto.grant(part, { ghostId: gId, namespace: ns, sourceDir });
  }

  f.state.held = true;
  f.state.generation += 1;
  prepared.runtime.pauseForDesktop('Held');
  f.owners.startMarketBackgroundSync({ legacyCatalog: true, periodicBaseMs: 3_600_000, periodicJitterMs: 0 });
  await Promise.resolve();
  assert.equal(downloadCalls, 0);
  assert.equal(prepared.manager.listReadOnly().some(g => g.manifest.id === defaultGhostId), false);
  assert.equal(prepared.manager.listReadOnly().find(g => g.manifest.id === upgradeGhostId)?.manifest.version, '1.0.0');
  assert.equal(prepared.manager.listReadOnly().some(g => g.manifest.id === removedGhostId), true);
  assert.equal(activeAuto.has(defaultStorage, sourceDir), true);
  assert.equal(activeAuto.has(upgradeStorage, sourceDir), true);
  assert.equal(activeAuto.has(removedStorage, sourceDir), true);

  f.state.held = false;
  f.state.generation += 1;
  const resumedRuntime = await prepared.runtime.resumeAfterDesktop();
  assert.equal(resumedRuntime, true);
  const resumed = await f.owners.onMarketWriteAuthorityResumed();
  assert.equal(resumed?.outcome, 'completed', JSON.stringify({ snapshot: resumed?.snapshot, sent: prepared.sent, downloadCalls }));

  assert.equal(downloadCalls, 2);
  assert.equal(prepared.manager.listReadOnly().find(g => g.manifest.id === defaultGhostId)?.manifest.version, '1.0.0');
  assert.equal(prepared.ledger.installationForPlugin({ ghostId: defaultGhostId, namespace: null })?.releaseId, defaultReleaseId);
  assert.equal(prepared.manager.listReadOnly().find(g => g.manifest.id === upgradeGhostId)?.manifest.version, '2.0.0');
  assert.equal(prepared.ledger.installationForPlugin({ ghostId: upgradeGhostId, namespace: null })?.releaseId, upgradeV2ReleaseId);
  assert.equal(prepared.manager.listReadOnly().some(g => g.manifest.id === removedGhostId), false);
  assert.equal(prepared.ledger.installationForPlugin({ ghostId: removedGhostId, namespace: orgSlug })?.installed, false);

  assert.equal(activeAuto.has(defaultStorage, sourceDir), false);
  assert.equal(activeAuto.has(upgradeStorage, sourceDir), false);
  assert.equal(activeAuto.has(removedStorage, sourceDir), false);
  assert.equal(siblingAuto.has(defaultStorage, sourceDir), true);
  assert.equal(siblingAuto.has(upgradeStorage, sourceDir), true);
  assert.equal(siblingAuto.has(removedStorage, sourceDir), true);

  const push = await win.waitForEvent(
    e => e.type === 'plugin_push' && e.channel === 'plugin-market:removal-notice-available',
  );
  assert.deepEqual(push.ownerStamp, getActiveDataOwnerPushStamp());
  const consumed = await win.call('consume-removal-notice');
  assert.equal(consumed.status, 200);
  assert.deepEqual(await consumed.json(), { ok: true, result: { count: 1, name: 'Org Removed Sync' } });
  const again = await win.call('consume-removal-notice');
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { ok: true, result: null });

  const idempotent = await f.owners.reconcileMarketRemovals({ legacyCatalog: true, trigger: 'periodic' });
  assert.equal(idempotent.outcome, 'completed');
  assert.equal(downloadCalls, 2);
});

const selfUpdating = { settingsHtml: 'settings.html', githubRelease: 'example/plugin', selfUpdate: true };

function replyAction(tool: string) {
  return {
    ui: { resources: [], tools: { [tool]: { visibility: ['app', 'model'] } } },
    host: { contributions: [{ id: 'notes', title: 'Notes', position: 'message.actions', tool, messageAccess: 'append' }] },
  };
}

test('wave4-market routes plugin-market:install over HTTP/SSE with original-window defer, per-document progress isolation, #21412 boundary, hold zero side effects, and post-reply deferred failure', async t => {
  const cleanupSteps: string[] = [];
  const f = await fixture(t, {
    install: false,
    bindWindow: true,
    ownerDb: true,
    onCleanupStep: step => cleanupSteps.push(step),
  });
  t.after(() => assertDependencyCleanupOrder(cleanupSteps, f, { expectStreams: 2 }));
  const prepared = f.prepared!;

  const winA = await f.openWindow(false, 'main');
  const winB = await f.openWindow(false, 'secondary');

  const pluginId = 'c' + 'd'.repeat(24);
  const marketGhostId = 'loopback-install-tool';
  const relV1 = 'c' + '1'.repeat(24);
  const relV2 = 'c' + '2'.repeat(24);
  const relV3 = 'c' + '3'.repeat(24);
  const makePkg = async (ver: string) => {
    const pkgManifest = {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: marketGhostId,
      name: 'Loopback Install Tool',
      kind: 'chip',
      version: ver,
      entry: 'main.js',
      mcpApps: replyAction('ping'),
      ...selfUpdating,
      tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
    };
    const pkgPath = await writeTestCindyPackage(
      path.join(f.root, `loopback-${ver}.cindy`),
      pkgManifest,
      { 'main.js': `export const version = ${JSON.stringify(ver)};` },
    );
    const bytes = await fs.promises.readFile(pkgPath);
    return { manifest: pkgManifest, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const v1 = await makePkg('1.0.0');
  const v2 = await makePkg('2.0.0');
  const v3 = await makePkg('3.0.0');
  let activeRel = relV1;
  let activePkg = v1;

  const summary = () => ({
    id: pluginId,
    ghostId: marketGhostId,
    scope: 'public',
    publisherKind: 'official',
    namespace: null,
    organizationId: null,
    defaultInstall: false,
    name: activePkg.manifest.name,
    description: null,
    author: null,
    currentRelease: {
      id: activeRel,
      version: activePkg.manifest.version,
      sha256: activePkg.sha256,
      sizeBytes: activePkg.bytes.length,
      publishedAt: '2026-12-17T00:00:00.000Z',
    },
  });

  prepared.hooks.after = hop => {
    if (hop.path === '/api/plugins/resolve') {
      const targets = (hop.body as { targets: Array<{ key: string }> }).targets;
      return Response.json({
        schemaVersion: 2,
        results: targets.map(({ key }) => ({ key, status: 'available', plugin: summary(), matchesQuery: true })),
      });
    }
    if (hop.path === `/api/plugins/${pluginId}`) {
      return Response.json({
        schemaVersion: 2,
        plugin: {
          ...summary(),
          currentRelease: { ...summary().currentRelease, manifest: { ...activePkg.manifest, namespace: null } },
        },
      });
    }
    if (hop.path === `/api/plugins/${pluginId}/releases/${activeRel}/download`) {
      return Response.json({
        url: `${objectRoot}/pkg-${activeRel}.cindy`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        pluginId,
        ghostId: marketGhostId,
        releaseId: activeRel,
        namespace: null,
        sizeBytes: activePkg.bytes.length,
        sha256: activePkg.sha256,
      });
    }
    if (hop.path === `/pkg-${activeRel}.cindy`) {
      return new Response(activePkg.bytes, { headers: { 'content-length': String(activePkg.bytes.length) } });
    }
    return undefined;
  };

  f.state.device = true;
  const dlInstall = await winA.call('install', [pluginId, { expectedReleaseId: relV1, allowSourceReplacement: false }]);
  assert.equal(dlInstall.status, 403);
  f.state.device = false;

  const storagePart = pluginInstallStoragePart(pluginNewInstallRelId({ namespace: null, ghostId: marketGhostId }));
  assert.equal(prepared.manager.plannedForgeInstanceKey(marketGhostId, null), storagePart);
  const sourceDir = path.join(f.root, 'forge-install-src');
  const activeAuto = createForgeInstallAutoConsentStore(() => ownerScopedPath(f.profile, 'owner-a', 'plugin-forge-auto-consent.json'));
  const siblingAuto = createForgeInstallAutoConsentStore(() => ownerScopedPath(f.profile, 'owner-b', 'plugin-forge-auto-consent.json'));
  for (const key of [storagePart, marketGhostId]) {
    await activeAuto.grant(key, { ghostId: marketGhostId, namespace: null, sourceDir });
    await siblingAuto.grant(key, { ghostId: marketGhostId, namespace: null, sourceDir });
  }

  const heldAttempt = winA.call('install', [pluginId, { expectedReleaseId: relV1, allowSourceReplacement: false }]);
  const heldPrompt = await Promise.race([
    winA.waitForEvent(e => e.type === 'plugin_push' && e.channel === 'ghosts:install-consent:request'),
    heldAttempt.then(async r => { throw new Error(`install returned early: ${r.status} ${await r.clone().text()}`); }),
  ]);
  const heldPayload = heldPrompt.payload as { requestId: string; allowAlwaysForForge?: unknown; document?: string };
  assert.equal(heldPayload.allowAlwaysForForge, undefined);
  assert.equal(heldPayload.document, winA.document);
  assert.equal(winB.receivedEvents.some(e => e.channel === 'ghosts:install-consent:request'), false);
  await winA.waitForProgress(frame => frame.documentId === winA.document && frame.progress.pluginId === pluginId);
  assert.equal(winB.receivedProgress.length, 0);
  assert.equal(f.eventHub.getEventsSince(0).some(e => e.type === 'host_market_install_progress'), false);

  for (const badBody of [
    { requestId: heldPayload.requestId, confirmed: true, alwaysAllowForge: true },
    { requestId: heldPayload.requestId, confirmed: true, grantForgeAlwaysAllow: true },
    { requestId: heldPayload.requestId, confirmed: true, permissionUpdates: [] },
  ]) {
    const badRes = await winA.resolveInstallConsent(badBody);
    assert.equal(badRes.status, 400);
  }
  const wrongWinRes = await winB.resolveInstallConsent({ requestId: heldPayload.requestId, confirmed: true });
  assert.equal(wrongWinRes.status, 200);
  assert.deepEqual(await wrongWinRes.json(), { handled: false });

  f.state.held = true;
  f.state.generation += 1;
  const heldApprove = await winA.resolveInstallConsent({ requestId: heldPayload.requestId, confirmed: true });
  assert.equal(heldApprove.status, 409);
  const heldCancel = await winA.resolveInstallConsent({ requestId: heldPayload.requestId, cancel: true });
  assert.equal(heldCancel.status, 200);
  assert.deepEqual(await heldCancel.json(), { handled: true });
  const heldResult = await heldAttempt;
  assert.notEqual(heldResult.status, 200);
  assert.equal(prepared.manager.listReadOnly().some(g => g.manifest.id === marketGhostId), false);
  assert.equal(activeAuto.has(storagePart, sourceDir), true);
  assert.equal(activeAuto.has(marketGhostId, sourceDir), true);
  assert.equal(siblingAuto.has(storagePart, sourceDir), true);
  assert.equal(siblingAuto.has(marketGhostId, sourceDir), true);

  f.state.held = false;
  f.state.generation += 1;
  const seenRequestIds = new Set<string>([heldPayload.requestId]);
  const v1Call = winA.call('install', [pluginId, { expectedReleaseId: relV1, allowSourceReplacement: false }]);
  const v1Prompt = await winA.waitForEvent(
    e => e.type === 'plugin_push'
      && e.channel === 'ghosts:install-consent:request'
      && !seenRequestIds.has((e.payload as { requestId: string }).requestId),
  );
  const v1ReqId = (v1Prompt.payload as { requestId: string }).requestId;
  seenRequestIds.add(v1ReqId);
  const v1Approve = await winA.resolveInstallConsent({ requestId: v1ReqId, confirmed: true });
  assert.equal(v1Approve.status, 200);
  assert.deepEqual(await v1Approve.json(), { handled: true });
  const v1Res = await v1Call;
  assert.equal(v1Res.status, 200);
  const v1Body = await v1Res.json() as { ok: true; result: { ghost: { manifest: { id: string; version: string }; approval: unknown }; deferred?: true } };
  assert.equal(v1Body.result.ghost.manifest.id, marketGhostId);
  assert.equal(v1Body.result.ghost.manifest.version, '1.0.0');
  assert.equal('approvedMessageActions' in v1Body.result.ghost, false);
  assert.equal('approvedSelfUpdate' in v1Body.result.ghost, false);
  assert.ok(prepared.manager.listReadOnly().find(g => g.manifest.id === marketGhostId)?.approvedMessageActions);
  assert.equal(prepared.manager.listReadOnly().find(g => g.manifest.id === marketGhostId)?.approvedSelfUpdate, 'example/plugin');
  assert.equal(v1Body.result.deferred, undefined);
  assert.equal(activeAuto.has(storagePart, sourceDir), false);
  assert.equal(activeAuto.has(marketGhostId, sourceDir), false);
  assert.equal(siblingAuto.has(storagePart, sourceDir), true);
  assert.equal(siblingAuto.has(marketGhostId, sourceDir), true);
  assert.equal(winB.receivedProgress.length, 0);

  await activeAuto.grant(storagePart, { ghostId: marketGhostId, namespace: null, sourceDir });
  activeRel = relV2;
  activePkg = v2;
  let turnRunning = true;
  const releaseTurnV2 = trackPluginEngineSession(storagePart, { isTurnRunning: () => turnRunning });
  try {
    const v1Installed = prepared.manager.listReadOnly().find(g => g.manifest.id === marketGhostId)!;
    const v2Call = winA.call('install', [pluginId, {
      expectedReleaseId: relV2,
      expectedInstalledApproval: ghostInstallApprovalToken(v1Installed.approval),
      allowSourceReplacement: false,
    }]);
    const v2Prompt = await winA.waitForEvent(
      e => e.type === 'plugin_push'
        && e.channel === 'ghosts:install-consent:request'
        && !seenRequestIds.has((e.payload as { requestId: string }).requestId),
    );
    const v2ReqId = (v2Prompt.payload as { requestId: string }).requestId;
    seenRequestIds.add(v2ReqId);
    const deferRes = await winA.resolveInstallConsent({ requestId: v2ReqId, confirmed: true, deferAfterEngineTurns: true });
    assert.equal(deferRes.status, 200);
    assert.deepEqual(await deferRes.json(), { handled: true });
    const v2Res = await v2Call;
    assert.equal(v2Res.status, 200);
    const v2Body = await v2Res.json() as { ok: true; result: { ghost: { manifest: { version: string } }; deferred?: true } };
    assert.equal(v2Body.result.deferred, true);
    assert.equal(v2Body.result.ghost.manifest.version, '1.0.0');
  } finally {
    turnRunning = false;
    releaseTurnV2();
  }
  await prepared.runtime.marketInstalls.drain();
  assert.equal(prepared.manager.listReadOnly().find(g => g.manifest.id === marketGhostId)?.manifest.version, '2.0.0');
  assert.equal(prepared.ledger.installationForPlugin({ ghostId: marketGhostId, namespace: null })?.releaseId, relV2);
  assert.equal(activeAuto.has(storagePart, sourceDir), false);
  assert.equal(siblingAuto.has(storagePart, sourceDir), true);

  activeRel = relV3;
  activePkg = v3;
  let turnRunningV3 = true;
  const releaseTurnV3 = trackPluginEngineSession(storagePart, { isTurnRunning: () => turnRunningV3 });
  try {
    const v2Installed = prepared.manager.listReadOnly().find(g => g.manifest.id === marketGhostId)!;
    const v3Call = winA.call('install', [pluginId, {
      expectedReleaseId: relV3,
      expectedInstalledApproval: ghostInstallApprovalToken(v2Installed.approval),
      allowSourceReplacement: false,
    }]);
    const v3Prompt = await winA.waitForEvent(
      e => e.type === 'plugin_push'
        && e.channel === 'ghosts:install-consent:request'
        && !seenRequestIds.has((e.payload as { requestId: string }).requestId),
    );
    const v3ReqId = (v3Prompt.payload as { requestId: string }).requestId;
    seenRequestIds.add(v3ReqId);
    const deferV3 = await winA.resolveInstallConsent({ requestId: v3ReqId, confirmed: true, deferAfterEngineTurns: true });
    assert.equal(deferV3.status, 200);
    assert.deepEqual(await deferV3.json(), { handled: true });
    const v3Res = await v3Call;
    assert.equal(v3Res.status, 200);
    const v3Body = await v3Res.json() as { ok: true; result: { deferred?: true } };
    assert.equal(v3Body.result.deferred, true);
    f.state.held = true;
    f.state.generation += 1;
  } finally {
    turnRunningV3 = false;
    releaseTurnV3();
  }
  await prepared.runtime.marketInstalls.drain();
  const deferredFailFrame = await winA.waitForProgress(
    frame => frame.documentId === winA.document && frame.progress.deferredFailurePluginName === 'Loopback Install Tool',
  );
  assert.equal(deferredFailFrame.progress.pluginId, pluginId);
  assert.equal(winB.receivedProgress.length, 0);
  assert.equal(prepared.manager.listReadOnly().find(g => g.manifest.id === marketGhostId)?.manifest.version, '2.0.0');
});

test('wave4-market routes plugin-market:install-local-share over HTTP/SSE rejecting defer/alwaysAllowForge and serializing with sole-writer removal sync', async t => {
  const orgId = 'org-local-share';
  const orgSlug = 'share-org';
  const cleanupSteps: string[] = [];
  const f = await fixture(t, {
    install: false,
    bindWindow: true,
    org: { orgId, orgSlug },
    ownerDb: true,
    onCleanupStep: step => cleanupSteps.push(step),
  });
  t.after(() => assertDependencyCleanupOrder(cleanupSteps, f, { expectStreams: 2 }));
  const prepared = f.prepared!;

  const shareGhostId = 'shared-loopback-tool';
  const shareSnapId = 'L'.repeat(32);
  const shareManifest = {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: shareGhostId,
    name: 'Shared Loopback Tool',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    mcpApps: replyAction('echo'),
    ...selfUpdating,
    tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
  };
  const sharePkgPath = await writeTestCindyPackage(
    path.join(f.root, 'shared-loopback.cindy'),
    shareManifest,
    { 'main.js': 'export const shared = true;' },
  );
  const shareBytes = await fs.promises.readFile(sharePkgPath);
  const shareSha = createHash('sha256').update(shareBytes).digest('hex');
  const expectedSnapshot = {
    schemaVersion: 1,
    snapshotId: shareSnapId,
    ghostId: shareGhostId,
    name: shareManifest.name,
    description: null,
    author: null,
    version: shareManifest.version,
    sha256: shareSha,
    sizeBytes: shareBytes.length,
    createdAt: '2026-12-17T00:00:00.000Z',
    icon: null,
  };

  const removedPluginId = 'c' + 'f'.repeat(24);
  const removedGhostId = 'org-removed-serialized';
  const removedRelId = 'c' + '9'.repeat(24);
  const removedManifest = {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: removedGhostId,
    name: 'Org Removed Serialized',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
  };
  const removedPkgPath = await writeTestCindyPackage(
    path.join(f.root, 'removed-serialized.cindy'),
    removedManifest,
    { 'main.js': 'export {}' },
  );
  const removedBytes = await fs.promises.readFile(removedPkgPath);
  const removedSha = createHash('sha256').update(removedBytes).digest('hex');
  const installedRemoved = await prepared.manager.install(removedPkgPath, {
    namespace: orgSlug,
    expectedPackageSha256: removedSha,
    registrySource: 'market',
    pluginId: removedPluginId,
  });
  assert.ok(!('rejection' in installedRemoved));
  prepared.manager.list();
  prepared.ledger.upsertInstallation({
    pluginId: removedPluginId,
    ghostId: removedGhostId,
    namespace: orgSlug,
    scope: 'organization',
    organizationId: orgId,
    releaseId: removedRelId,
    version: '1.0.0',
    sha256: removedSha,
    source: 'market',
    installed: true,
    updatedAt: new Date().toISOString(),
  });

  let catalogFetchCount = 0;
  prepared.hooks.after = hop => {
    if (hop.path === `/api/local-plugin-shares/${shareSnapId}/download`) {
      return Response.json({
        ...expectedSnapshot,
        url: `${objectRoot}/local-share-${shareSnapId}.cindy`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
    }
    if (hop.path === `/local-share-${shareSnapId}.cindy`) {
      return new Response(shareBytes, { headers: { 'content-length': String(shareBytes.length) } });
    }
    if (hop.path === '/api/plugins' || hop.path === '/api/plugins/catalog' || hop.path === '/api/plugins/defaults') {
      catalogFetchCount += 1;
      return Response.json({
        schemaVersion: 2,
        plugins: [],
        removals: [{
          pluginId: removedPluginId,
          ghostId: removedGhostId,
          namespace: orgSlug,
          scope: 'organization',
          organizationId: orgId,
          action: 'purge',
          removedAt: '2026-12-17T01:00:00.000Z',
        }],
        nextCursor: null,
        counts: null,
      });
    }
    return undefined;
  };

  const winA = await f.openWindow(false, 'main');
  const winB = await f.openWindow(false, 'secondary');

  f.state.device = true;
  const dlShare = await winA.call('install-local-share', [shareSnapId, expectedSnapshot]);
  assert.equal(dlShare.status, 403);
  f.state.device = false;

  const shareStorage = pluginInstallStoragePart(pluginNewInstallRelId({ namespace: 'local', ghostId: shareGhostId }));
  const sourceDir = path.join(f.root, 'forge-share-src');
  const activeAuto = createForgeInstallAutoConsentStore(() => ownerScopedPath(f.profile, 'owner-a', 'plugin-forge-auto-consent.json'));
  const siblingAuto = createForgeInstallAutoConsentStore(() => ownerScopedPath(f.profile, 'owner-b', 'plugin-forge-auto-consent.json'));
  await activeAuto.grant(shareStorage, { ghostId: shareGhostId, namespace: 'local', sourceDir });
  await siblingAuto.grant(shareStorage, { ghostId: shareGhostId, namespace: 'local', sourceDir });

  const shareCall = winA.call('install-local-share', [shareSnapId, expectedSnapshot]);
  const prompt = await Promise.race([
    winA.waitForEvent(e => e.type === 'plugin_push' && e.channel === 'ghosts:install-consent:request'),
    shareCall.then(async r => { throw new Error(`local-share returned early: ${r.status} ${await r.clone().text()}`); }),
  ]);
  const reqPayload = prompt.payload as { requestId: string; allowAlwaysForForge?: unknown };
  assert.equal(reqPayload.allowAlwaysForForge, undefined);
  assert.equal(winB.receivedEvents.some(e => e.channel === 'ghosts:install-consent:request'), false);

  const reconcilePromise = f.owners.reconcileMarketRemovals({ legacyCatalog: true });
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(catalogFetchCount, 0);

  const deferAttempt = await winA.resolveInstallConsent({
    requestId: reqPayload.requestId,
    confirmed: true,
    deferAfterEngineTurns: true,
  });
  assert.equal(deferAttempt.status, 200);
  assert.deepEqual(await deferAttempt.json(), { handled: false });

  const forgeAttempt = await winA.resolveInstallConsent({
    requestId: reqPayload.requestId,
    confirmed: true,
    alwaysAllowForge: true,
  });
  assert.equal(forgeAttempt.status, 400);

  const siblingAttempt = await winB.resolveInstallConsent({ requestId: reqPayload.requestId, confirmed: true });
  assert.equal(siblingAttempt.status, 200);
  assert.deepEqual(await siblingAttempt.json(), { handled: false });

  const approve = await winA.resolveInstallConsent({ requestId: reqPayload.requestId, confirmed: true });
  assert.equal(approve.status, 200);
  assert.deepEqual(await approve.json(), { handled: true });

  const shareRes = await shareCall;
  assert.equal(shareRes.status, 200);
  const shareBody = await shareRes.json() as { ok: true; result: { ghost: { manifest: { id: string; version: string } } } };
  assert.equal(shareBody.result.ghost.manifest.id, shareGhostId);
  assert.equal(shareBody.result.ghost.manifest.version, '1.0.0');
  assert.equal('approvedMessageActions' in shareBody.result.ghost, false);
  assert.equal('approvedSelfUpdate' in shareBody.result.ghost, false);
  assert.ok(prepared.manager.listReadOnly().find(g => g.manifest.id === shareGhostId)?.approvedMessageActions);
  assert.equal(prepared.manager.listReadOnly().find(g => g.manifest.id === shareGhostId)?.approvedSelfUpdate, 'example/plugin');
  assert.equal(activeAuto.has(shareStorage, sourceDir), false);
  assert.equal(siblingAuto.has(shareStorage, sourceDir), true);

  const reconciled = await reconcilePromise;
  assert.equal(reconciled.outcome, 'completed');
  assert.equal(catalogFetchCount, 1);
  assert.equal(prepared.manager.listReadOnly().some(g => g.manifest.id === removedGhostId), false);
  await winA.waitForEvent(e => e.type === 'plugin_push' && e.channel === 'plugin-market:removal-notice-available');
  const consumed = await winA.call('consume-removal-notice');
  assert.equal(consumed.status, 200);
  assert.deepEqual(await consumed.json(), { ok: true, result: { count: 1, name: 'Org Removed Serialized' } });
  const again = await winA.call('consume-removal-notice');
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { ok: true, result: null });
});

test('wave4-market enforces SHA-256 verification, downgrade refusal, mid-consent owner/document/shutdown drain zero side effects, and post-commit hold read-only delivery', async t => {
  const cleanupSteps: string[] = [];
  const f = await fixture(t, {
    install: false,
    bindWindow: true,
    ownerDb: true,
    onCleanupStep: step => cleanupSteps.push(step),
  });
  t.after(() => assertDependencyCleanupOrder(cleanupSteps, f, { expectStreams: 2 }));
  const prepared = f.prepared!;

  const pluginId = 'c' + 'a'.repeat(24);
  const marketGhostId = 'edge-install-tool';
  const relV1 = 'c' + '1'.repeat(24);
  const relV2 = 'c' + '2'.repeat(24);
  const makePkg = async (ver: string) => {
    const pkgManifest = {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: marketGhostId,
      name: 'Edge Install Tool',
      kind: 'chip',
      version: ver,
      entry: 'main.js',
      tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
    };
    const pkgPath = await writeTestCindyPackage(
      path.join(f.root, `edge-${ver}.cindy`),
      pkgManifest,
      { 'main.js': `export const version = ${JSON.stringify(ver)};` },
    );
    const bytes = await fs.promises.readFile(pkgPath);
    return { manifest: pkgManifest, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const v1 = await makePkg('1.0.0');
  const v2 = await makePkg('2.0.0');

  const shareGhostId = 'edge-share-tool';
  const shareSnapId = 'S'.repeat(32);
  const shareManifest = {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: shareGhostId,
    name: 'Edge Share Tool',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
  };
  const sharePkgPath = await writeTestCindyPackage(
    path.join(f.root, 'edge-share.cindy'),
    shareManifest,
    { 'main.js': 'export const shared = true;' },
  );
  const shareBytes = await fs.promises.readFile(sharePkgPath);
  const shareSha = createHash('sha256').update(shareBytes).digest('hex');
  const shareSnapshot = {
    schemaVersion: 1,
    snapshotId: shareSnapId,
    ghostId: shareGhostId,
    name: shareManifest.name,
    description: null,
    author: null,
    version: shareManifest.version,
    sha256: shareSha,
    sizeBytes: shareBytes.length,
    createdAt: '2026-12-17T00:00:00.000Z',
    icon: null,
  };

  let activeRel = relV1;
  let activePkg = v1;
  let corruptDownload = false;
  let marketDownloadCount = 0;
  let shareDownloadCount = 0;
  let catalogCount = 0;
  const summary = () => ({
    id: pluginId,
    ghostId: marketGhostId,
    scope: 'public',
    publisherKind: 'official',
    namespace: null,
    organizationId: null,
    defaultInstall: false,
    name: activePkg.manifest.name,
    description: null,
    author: null,
    currentRelease: {
      id: activeRel,
      version: activePkg.manifest.version,
      sha256: activePkg.sha256,
      sizeBytes: activePkg.bytes.length,
      publishedAt: '2026-12-17T00:00:00.000Z',
    },
  });

  prepared.hooks.after = hop => {
    if (hop.path === '/api/plugins/resolve') {
      const targets = (hop.body as { targets: Array<{ key: string }> }).targets;
      return Response.json({
        schemaVersion: 2,
        results: targets.map(({ key }) => ({ key, status: 'available', plugin: summary(), matchesQuery: true })),
      });
    }
    if (hop.path === `/api/plugins/${pluginId}`) {
      return Response.json({
        schemaVersion: 2,
        plugin: {
          ...summary(),
          currentRelease: { ...summary().currentRelease, manifest: { ...activePkg.manifest, namespace: null } },
        },
      });
    }
    if (hop.path === `/api/plugins/${pluginId}/releases/${activeRel}/download`) {
      marketDownloadCount += 1;
      return Response.json({
        url: `${objectRoot}/edge-${activeRel}.cindy`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        pluginId,
        ghostId: marketGhostId,
        releaseId: activeRel,
        namespace: null,
        sizeBytes: activePkg.bytes.length,
        sha256: activePkg.sha256,
      });
    }
    if (hop.path === `/edge-${activeRel}.cindy`) {
      const payload = corruptDownload ? Buffer.concat([activePkg.bytes.subarray(0, activePkg.bytes.length - 1), Buffer.from([activePkg.bytes[activePkg.bytes.length - 1]! ^ 0xff])]) : activePkg.bytes;
      return new Response(payload, { headers: { 'content-length': String(payload.length) } });
    }
    if (hop.path === `/api/local-plugin-shares/${shareSnapId}/download`) {
      shareDownloadCount += 1;
      return Response.json({
        ...shareSnapshot,
        url: `${objectRoot}/edge-share-${shareSnapId}.cindy`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
    }
    if (hop.path === `/edge-share-${shareSnapId}.cindy`) {
      return new Response(shareBytes, { headers: { 'content-length': String(shareBytes.length) } });
    }
    if (hop.path === '/api/plugins' || hop.path === '/api/plugins/catalog' || hop.path === '/api/plugins/defaults') {
      catalogCount += 1;
      return Response.json({ schemaVersion: 2, plugins: [], removals: [], nextCursor: null, counts: null });
    }
    return undefined;
  };

  const storagePart = pluginInstallStoragePart(pluginNewInstallRelId({ namespace: null, ghostId: marketGhostId }));
  const sourceDir = path.join(f.root, 'edge-forge-src');
  const activeAuto = createForgeInstallAutoConsentStore(() => ownerScopedPath(f.profile, 'owner-a', 'plugin-forge-auto-consent.json'));
  const siblingAuto = createForgeInstallAutoConsentStore(() => ownerScopedPath(f.profile, 'owner-b', 'plugin-forge-auto-consent.json'));
  await activeAuto.grant(storagePart, { ghostId: marketGhostId, namespace: null, sourceDir });
  await siblingAuto.grant(storagePart, { ghostId: marketGhostId, namespace: null, sourceDir });

  const win1 = await f.openWindow(false, 'main');
  const seenReqIds = new Set<string>();
  const nextPrompt = (win: Awaited<ReturnType<typeof f.openWindow>>) => win.waitForEvent(
    e => e.type === 'plugin_push'
      && e.channel === 'ghosts:install-consent:request'
      && !seenReqIds.has((e.payload as { requestId: string }).requestId),
  ).then(e => {
    const reqId = (e.payload as { requestId: string }).requestId;
    seenReqIds.add(reqId);
    return reqId;
  });

  corruptDownload = true;
  const corruptRes = await win1.call('install', [pluginId, { expectedReleaseId: relV1, allowSourceReplacement: false }]);
  assert.ok(corruptRes.status >= 400);
  assert.equal(prepared.manager.listReadOnly().some(g => g.manifest.id === marketGhostId), false);
  assert.equal(prepared.ledger.installationForPlugin({ ghostId: marketGhostId, namespace: null }), null);
  assert.equal(activeAuto.has(storagePart, sourceDir), true);
  corruptDownload = false;

  const retireCall = win1.call('install', [pluginId, { expectedReleaseId: relV1, allowSourceReplacement: false }]);
  const retireReq = await nextPrompt(win1);
  await win1.retire();
  const retireResolve = await win1.resolveInstallConsent({ requestId: retireReq, confirmed: true });
  assert.ok(retireResolve.status >= 400 || ((await retireResolve.clone().json()) as { handled?: boolean }).handled === false);
  const retireRes = await retireCall;
  assert.ok(retireRes.status >= 400);
  assert.equal(prepared.manager.listReadOnly().some(g => g.manifest.id === marketGhostId), false);
  assert.equal(activeAuto.has(storagePart, sourceDir), true);

  const win2 = await f.openWindow(false, 'main');
  const downloadsBeforeV2 = marketDownloadCount;
  activeRel = relV2;
  activePkg = v2;
  f.beforeReply(() => {
    f.state.held = true;
    f.state.generation += 1;
  });
  const committedCall = win2.call('install', [pluginId, { expectedReleaseId: relV2, allowSourceReplacement: false }]);
  const committedReq = await nextPrompt(win2);
  const committedApprove = await win2.resolveInstallConsent({ requestId: committedReq, confirmed: true });
  assert.equal(committedApprove.status, 200);
  assert.deepEqual(await committedApprove.json(), { handled: true });
  const committedRes = await committedCall;
  assert.equal(committedRes.status, 200);
  const committedBody = await committedRes.json() as { ok: true; result: { ghost: { manifest: { id: string; version: string } } } };
  assert.equal(committedBody.result.ghost.manifest.id, marketGhostId);
  assert.equal(committedBody.result.ghost.manifest.version, '2.0.0');
  assert.equal(marketDownloadCount, downloadsBeforeV2 + 1);
  assert.equal(prepared.manager.listReadOnly().find(g => g.manifest.id === marketGhostId)?.manifest.version, '2.0.0');
  assert.equal(activeAuto.has(storagePart, sourceDir), false);
  assert.equal(siblingAuto.has(storagePart, sourceDir), true);

  f.state.held = false;
  f.state.generation += 1;

  activeRel = relV1;
  activePkg = v1;
  const staleRes = await win2.call('install', [pluginId, {
    expectedReleaseId: relV1,
    expectedInstalledApproval: 'stale-approval-token',
    allowSourceReplacement: false,
  }]);
  assert.ok(staleRes.status >= 400);
  assert.equal(prepared.manager.listReadOnly().find(g => g.manifest.id === marketGhostId)?.manifest.version, '2.0.0');

  f.beforeReply(() => {
    f.state.held = true;
    f.state.generation += 1;
  });
  const shareCall = win2.call('install-local-share', [shareSnapId, shareSnapshot]);
  const shareReq = await nextPrompt(win2);
  const shareApprove = await win2.resolveInstallConsent({ requestId: shareReq, confirmed: true });
  assert.equal(shareApprove.status, 200);
  assert.deepEqual(await shareApprove.json(), { handled: true });
  const shareRes = await shareCall;
  assert.equal(shareRes.status, 200);
  const shareBody = await shareRes.json() as { ok: true; result: { ghost: { manifest: { id: string; version: string } } } };
  assert.equal(shareBody.result.ghost.manifest.id, shareGhostId);
  assert.equal(shareDownloadCount, 1);

  f.state.held = false;
  f.state.generation += 1;
  const drainCall = win2.call('install-local-share', [shareSnapId, shareSnapshot]);
  await nextPrompt(win2);
  const queuedSync = f.owners.reconcileMarketRemovals({ legacyCatalog: true }).then(
    result => ({ ok: true as const, result }),
    error => ({ ok: false as const, error }),
  );
  const catalogBeforeRetire = catalogCount;
  await f.owners.retire();
  const [drainRes, syncRes] = await Promise.all([drainCall, queuedSync]);
  assert.ok(drainRes.status >= 400);
  assert.equal(syncRes.ok, false);
  assert.equal(catalogCount, catalogBeforeRetire);
  const afterRetire = await win2.call('install', [pluginId, { expectedReleaseId: relV2, allowSourceReplacement: false }]);
  assert.ok(afterRetire.status >= 400);
});

test('wave4-market aborts in-flight market install with zero side effects on account switch mid-consent', async t => {
  const cleanupSteps: string[] = [];
  const f = await fixture(t, {
    install: false,
    bindWindow: true,
    ownerDb: true,
    onCleanupStep: step => cleanupSteps.push(step),
  });
  t.after(() => assertDependencyCleanupOrder(cleanupSteps, f, { expectStreams: 1 }));
  const prepared = f.prepared!;

  const pluginId = 'c' + 'b'.repeat(24);
  const marketGhostId = 'switch-install-tool';
  const relV1 = 'c' + '7'.repeat(24);
  const pkgManifest = {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: marketGhostId,
    name: 'Switch Install Tool',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
  };
  const pkgPath = await writeTestCindyPackage(
    path.join(f.root, 'switch-1.0.0.cindy'),
    pkgManifest,
    { 'main.js': 'export const version = "1.0.0";' },
  );
  const bytes = await fs.promises.readFile(pkgPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const summary = {
    id: pluginId,
    ghostId: marketGhostId,
    scope: 'public',
    publisherKind: 'official',
    namespace: null,
    organizationId: null,
    defaultInstall: false,
    name: pkgManifest.name,
    description: null,
    author: null,
    currentRelease: {
      id: relV1,
      version: '1.0.0',
      sha256,
      sizeBytes: bytes.length,
      publishedAt: '2026-12-17T00:00:00.000Z',
    },
  };
  prepared.hooks.after = hop => {
    if (hop.path === '/api/plugins/resolve') {
      const targets = (hop.body as { targets: Array<{ key: string }> }).targets;
      return Response.json({
        schemaVersion: 2,
        results: targets.map(({ key }) => ({ key, status: 'available', plugin: summary, matchesQuery: true })),
      });
    }
    if (hop.path === `/api/plugins/${pluginId}`) {
      return Response.json({
        schemaVersion: 2,
        plugin: { ...summary, currentRelease: { ...summary.currentRelease, manifest: { ...pkgManifest, namespace: null } } },
      });
    }
    if (hop.path === `/api/plugins/${pluginId}/releases/${relV1}/download`) {
      return Response.json({
        url: `${objectRoot}/switch-${relV1}.cindy`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        pluginId,
        ghostId: marketGhostId,
        releaseId: relV1,
        namespace: null,
        sizeBytes: bytes.length,
        sha256,
      });
    }
    if (hop.path === `/switch-${relV1}.cindy`) {
      return new Response(bytes, { headers: { 'content-length': String(bytes.length) } });
    }
    return undefined;
  };

  const storagePart = pluginInstallStoragePart(pluginNewInstallRelId({ namespace: null, ghostId: marketGhostId }));
  const sourceDir = path.join(f.root, 'switch-forge-src');
  const activeAuto = createForgeInstallAutoConsentStore(() => ownerScopedPath(f.profile, 'owner-a', 'plugin-forge-auto-consent.json'));
  const siblingAuto = createForgeInstallAutoConsentStore(() => ownerScopedPath(f.profile, 'owner-b', 'plugin-forge-auto-consent.json'));
  await activeAuto.grant(storagePart, { ghostId: marketGhostId, namespace: null, sourceDir });
  await siblingAuto.grant(storagePart, { ghostId: marketGhostId, namespace: null, sourceDir });

  const win = await f.openWindow(false, 'main');
  const call = win.call('install', [pluginId, { expectedReleaseId: relV1, allowSourceReplacement: false }]);
  const prompt = await win.waitForEvent(e => e.type === 'plugin_push' && e.channel === 'ghosts:install-consent:request');
  const reqId = (prompt.payload as { requestId: string }).requestId;
  f.switchOwner('owner-b');
  const resolveRes = await win.resolveInstallConsent({ requestId: reqId, confirmed: true });
  assert.ok(resolveRes.status >= 400 || ((await resolveRes.clone().json()) as { handled?: boolean }).handled === false);
  const res = await call;
  assert.ok(res.status >= 400);
  assert.equal(prepared.manager.listReadOnly().some(g => g.manifest.id === marketGhostId), false);
  assert.equal(prepared.ledger.installationForPlugin({ ghostId: marketGhostId, namespace: null }), null);
  assert.equal(activeAuto.has(storagePart, sourceDir), true);
  assert.equal(siblingAuto.has(storagePart, sourceDir), true);
});

test('wave4-market shares a prepared update with the live window, rejects retired windows and consumes removals', async t => {
  const orgId = 'org-idle-combined';
  const orgSlug = 'org-idle';
  const cleanupSteps: string[] = [];
  const f = await fixture(t, {
    install: false,
    bindWindow: true,
    org: { orgId, orgSlug },
    ownerDb: true,
    onCleanupStep: step => cleanupSteps.push(step),
  });
  t.after(() => assertDependencyCleanupOrder(cleanupSteps, f, { expectStreams: 2 }));
  const prepared = f.prepared!;

  const residentPluginId = 'c' + 'f'.repeat(24);
  const residentGhostId = 'resident-combined-tool';
  const relV1 = 'c' + '1'.repeat(24);
  const relV2 = 'c' + '2'.repeat(24);
  const removedPluginId = 'c' + '8'.repeat(24);
  const removedGhostId = 'removed-combined-tool';
  const residentV1Manifest = {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: residentGhostId, name: 'Resident Combined',
    kind: 'chip', launch: 'resident', version: '1.0.0', entry: 'main.js',
    tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
  };
  const residentV2Manifest = { ...residentV1Manifest, version: '2.0.0' };
  const v1Path = await writeTestCindyPackage(path.join(f.root, 'res-v1.cindy'), residentV1Manifest, { 'main.js': 'export const v = 1;' });
  const v2Path = await writeTestCindyPackage(path.join(f.root, 'res-v2.cindy'), residentV2Manifest, { 'main.js': 'export const v = 2;' });
  const v1Bytes = await fs.promises.readFile(v1Path);
  const v2Bytes = await fs.promises.readFile(v2Path);
  const v1Sha = createHash('sha256').update(v1Bytes).digest('hex');
  const v2Sha = createHash('sha256').update(v2Bytes).digest('hex');
  const installedV1 = await prepared.manager.install(v1Path, {
    namespace: null, expectedPackageSha256: v1Sha, registrySource: 'market', pluginId: residentPluginId,
  });
  assert.ok(!('rejection' in installedV1));
  prepared.ledger.upsertInstallation({
    pluginId: residentPluginId, ghostId: residentGhostId, namespace: null,
    scope: 'public', organizationId: null, releaseId: relV1, version: '1.0.0',
    sha256: v1Sha, source: 'market', installed: true, updatedAt: '2026-12-17T00:00:00.000Z',
  });

  const remManifest = {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: removedGhostId, name: 'Removed Combined',
    kind: 'chip', version: '1.0.0', entry: 'main.js',
    tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
  };
  const remPath = await writeTestCindyPackage(path.join(f.root, 'rem-combined.cindy'), remManifest, { 'main.js': 'export {}' });
  const remBytes = await fs.promises.readFile(remPath);
  const remSha = createHash('sha256').update(remBytes).digest('hex');
  const installedRem = await prepared.manager.install(remPath, {
    namespace: orgSlug, expectedPackageSha256: remSha, registrySource: 'market', pluginId: removedPluginId,
  });
  assert.ok(!('rejection' in installedRem));
  prepared.ledger.upsertInstallation({
    pluginId: removedPluginId, ghostId: removedGhostId, namespace: orgSlug,
    scope: 'organization', organizationId: orgId, releaseId: 'c' + '0'.repeat(24), version: '1.0.0',
    sha256: remSha, source: 'market', installed: true, updatedAt: '2026-12-17T00:00:00.000Z',
  });
  prepared.manager.list();

  const summaryV2 = {
    id: residentPluginId, ghostId: residentGhostId, scope: 'public', publisherKind: 'official',
    namespace: null, organizationId: null, defaultInstall: false, name: residentV2Manifest.name,
    description: null, author: null,
    currentRelease: { id: relV2, version: '2.0.0', sha256: v2Sha, sizeBytes: v2Bytes.length, publishedAt: '2026-12-17T00:01:00.000Z' },
  };
  let v2Downloads = 0;
  prepared.hooks.after = hop => {
    if (hop.path === '/api/plugins' || hop.path === '/api/plugins/catalog' || hop.path === '/api/plugins/defaults') {
      return Response.json({
        schemaVersion: 2,
        plugins: [summaryV2],
        removals: [{
          pluginId: removedPluginId, ghostId: removedGhostId, namespace: orgSlug,
          scope: 'organization', organizationId: orgId, action: 'purge', removedAt: '2026-12-17T00:02:00.000Z',
        }],
        nextCursor: null,
        counts: null,
      });
    }
    if (hop.path === '/api/plugins/resolve') {
      const targets = (hop.body as { targets: Array<{ key: string }> }).targets;
      return Response.json({
        schemaVersion: 2,
        results: targets.map(({ key }) => ({ key, status: 'available', plugin: summaryV2, matchesQuery: true })),
      });
    }
    if (hop.path === `/api/plugins/${residentPluginId}`) {
      return Response.json({
        schemaVersion: 2,
        plugin: { ...summaryV2, currentRelease: { ...summaryV2.currentRelease, manifest: { ...residentV2Manifest, namespace: null } } },
      });
    }
    if (hop.path === `/api/plugins/${residentPluginId}/releases/${relV2}/download`) {
      v2Downloads += 1;
      return Response.json({
        url: `${objectRoot}/res-v2.cindy`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        pluginId: residentPluginId, ghostId: residentGhostId, releaseId: relV2,
        namespace: null, sizeBytes: v2Bytes.length, sha256: v2Sha,
      });
    }
    if (hop.path === '/res-v2.cindy') {
      return new Response(v2Bytes, { headers: { 'content-length': String(v2Bytes.length) } });
    }
    return undefined;
  };

  const retiredWin = await f.openWindow(false, 'secondary');
  const liveWin = await f.openWindow(false, 'main');

  let running = true;
  const untrack = trackPluginEngineSession(installedGhostStoragePart(installedV1.ghost), { isTurnRunning: () => running });
  t.after(untrack);
  const syncRes = await f.owners.reconcileMarketRemovals({ legacyCatalog: true, trigger: 'periodic' });
  assert.equal(syncRes.outcome, 'completed');
  assert.equal(v2Downloads, 1);
  assert.equal('pendingUpdateVersion' in await result(liveWin, 'detail', [residentPluginId]), false);
  running = false;
  assert.equal((await result(liveWin, 'detail', [residentPluginId])).updateScheduled, true);
  assert.deepEqual(await result(liveWin, 'pending-updates'), []);
  running = true;
  assert.deepEqual(await result(liveWin, 'pending-updates'), [
    { pluginId: residentPluginId, releaseId: relV2, version: '2.0.0' },
  ]);
  const owner = getActiveDataOwnerPushStamp();
  const pendingChannel = 'plugin-market:pending-updates';
  const detail = entries.find(item => item.channel === 'plugin-market:detail')!;
  for (const mode of ['legacy', 'current', 'unavailable'] as const) {
    const abort = new AbortController();
    const stream = { id: liveWin.connection, instance: f.instanceId, signal: abort.signal,
      owner: { dataOwnerId: owner.dataOwnerId!, ownerGeneration: owner.ownerGeneration } };
    let reads = 0;
    const proxy = createHostIpcProxy({
      baseUrl: f.url, token: f.token, instanceId: f.instanceId, modelConnection: () => stream,
      readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }), applyAuthState() {},
      async fetch(input, init) {
        const path = new URL(String(input)).pathname;
        if (path === hostIpcPath(pendingChannel)) {
          reads++;
          if (mode === 'unavailable') return Response.json({ error: 'INTERNAL' }, { status: 500 });
        }
        const response = await fetch(input, init);
        if (path !== HOST_IPC_MANIFEST_PATH || mode !== 'legacy') return response;
        const manifest = await response.json();
        return Response.json({ ...manifest, entries: manifest.entries.filter((e: { channel: string }) => e.channel !== pendingChannel) });
      },
    });
    try {
      const item = await proxy.invoke(detail, [residentPluginId], { id: documentIdV7(), signal: abort.signal }) as PluginMarketItem;
      assert.equal(item.pluginId, residentPluginId);
      assert.equal(item.pendingUpdateVersion, mode === 'current' ? '2.0.0' : undefined);
      assert.equal(reads, mode === 'legacy' ? 0 : 1);
    } finally {
      abort.abort();
      proxy.invalidate();
    }
  }
  assert.equal(f.owners.pendingMarketIdleUpgradeCount(), 1);
  assert.equal(prepared.manager.listReadOnly().find(g => g.manifest.id === residentGhostId)?.manifest.version, '1.0.0');
  assert.equal(prepared.manager.listReadOnly().some(g => g.manifest.id === removedGhostId), false);

  await retiredWin.retire();
  const retiredConsume = await retiredWin.call('consume-removal-notice');
  assert.ok(retiredConsume.status >= 400);
  assert.ok((await retiredWin.call('pending-updates')).status >= 400);
  const retiredInstall = await retiredWin.call('install', [residentPluginId, {
    expectedReleaseId: relV2,
    expectedInstalledApproval: ghostInstallApprovalToken(installedV1.ghost.approval),
    allowSourceReplacement: false,
  }]);
  assert.ok(retiredInstall.status >= 400);

  const consumed = await liveWin.call('consume-removal-notice');
  assert.equal(consumed.status, 200);
  assert.deepEqual(await consumed.json(), { ok: true, result: { count: 1, name: 'Removed Combined' } });
  const consumedAgain = await liveWin.call('consume-removal-notice');
  assert.equal(consumedAgain.status, 200);
  assert.deepEqual(await consumedAgain.json(), { ok: true, result: null });

  const installCall = liveWin.call('install', [residentPluginId, {
    expectedReleaseId: relV2,
    expectedInstalledApproval: ghostInstallApprovalToken(installedV1.ghost.approval),
    allowSourceReplacement: false,
  }]);
  const installRes = await installCall;
  assert.equal(installRes.status, 200);
  assert.equal((await installRes.json() as { result: { deferred?: true } }).result.deferred, true);
  assert.equal(v2Downloads, 1);
  assert.equal(f.owners.pendingMarketIdleUpgradeCount(), 1);
  running = false;
  await f.owners.runMarketIdleUpgradeCheck();
  assert.equal((await result(liveWin, 'detail', [residentPluginId])).pendingUpdateVersion, undefined);
  assert.deepEqual(await result(liveWin, 'pending-updates'), []);
  assert.equal(f.owners.pendingMarketIdleUpgradeCount(), 0);
  assert.equal(prepared.manager.listReadOnly().find(g => g.manifest.id === residentGhostId)?.manifest.version, '2.0.0');

  f.owners.recordMarketSystemIdleSample({ idleState: 'idle', idleTimeSeconds: 300 });
  await f.owners.runMarketIdleUpgradeCheck();
  assert.equal(v2Downloads, 1);
});

test('wave4-market teardown still closes streams, in-flight writers, databases, and root in dependency order when cleanup fails', async t => {
  const cleanupSteps: string[] = [];
  const hooks: Array<() => unknown | Promise<unknown>> = [];
  const syntheticContext = {
    after(fn: () => unknown | Promise<unknown>) { hooks.push(fn); },
    mock: t.mock,
  } as unknown as TestContext;
  const f = await fixture(syntheticContext, {
    install: false,
    bindWindow: true,
    ownerDb: true,
    onCleanupStep: step => cleanupSteps.push(step),
  });
  const prepared = f.prepared!;
  const pluginId = 'c' + 'e'.repeat(24);
  const marketGhostId = 'cleanup-failure-tool';
  const relV1 = 'c' + '1'.repeat(24);
  const pkgManifest = {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: marketGhostId,
    name: 'Cleanup Failure Tool',
    kind: 'chip',
    launch: 'resident',
    version: '1.0.0',
    entry: 'main.js',
    tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
  };
  const pkgPath = await writeTestCindyPackage(
    path.join(f.root, 'cleanup-failure.cindy'),
    pkgManifest,
    { 'main.js': 'export const version = "1.0.0";' },
  );
  const bytes = await fs.promises.readFile(pkgPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const summary = {
    id: pluginId,
    ghostId: marketGhostId,
    scope: 'public',
    publisherKind: 'official',
    namespace: null,
    organizationId: null,
    defaultInstall: false,
    name: pkgManifest.name,
    description: null,
    author: null,
    currentRelease: {
      id: relV1,
      version: '1.0.0',
      sha256,
      sizeBytes: bytes.length,
      publishedAt: '2026-12-17T00:00:00.000Z',
    },
  };
  prepared.hooks.after = hop => {
    if (hop.path === '/api/plugins/resolve') {
      const targets = (hop.body as { targets: Array<{ key: string }> }).targets;
      return Response.json({
        schemaVersion: 2,
        results: targets.map(({ key }) => ({ key, status: 'available', plugin: summary, matchesQuery: true })),
      });
    }
    if (hop.path === `/api/plugins/${pluginId}`) {
      return Response.json({
        schemaVersion: 2,
        plugin: { ...summary, currentRelease: { ...summary.currentRelease, manifest: { ...pkgManifest, namespace: null } } },
      });
    }
    if (hop.path === `/api/plugins/${pluginId}/releases/${relV1}/download`) {
      return Response.json({
        url: `${objectRoot}/cleanup-failure.cindy`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        pluginId,
        ghostId: marketGhostId,
        releaseId: relV1,
        namespace: null,
        sizeBytes: bytes.length,
        sha256,
      });
    }
    if (hop.path === '/cleanup-failure.cindy') {
      return new Response(bytes, { headers: { 'content-length': String(bytes.length) } });
    }
    return undefined;
  };
  const win = await f.openWindow(false, 'main');
  const inFlightInstall = win.call('install', [pluginId, { expectedReleaseId: relV1, allowSourceReplacement: false }])
    .then(res => ({ ok: true as const, status: res.status }), error => ({ ok: false as const, error }));
  await win.waitForEvent(e => e.type === 'plugin_push' && e.channel === 'ghosts:install-consent:request');
  f.after(() => {
    cleanupSteps.push('injected-failure');
    throw new Error('synthetic-cleanup-failure');
  });
  assert.equal(hooks.length, 1);
  await assert.rejects(() => Promise.resolve(hooks[0]!()), /synthetic-cleanup-failure/);
  const settledInstall = await inFlightInstall;
  assert.ok(!settledInstall.ok || settledInstall.status >= 400);
  assert.equal(cleanupSteps[0], 'injected-failure');
  assertDependencyCleanupOrder(cleanupSteps, f, { expectStreams: 1 });
});
