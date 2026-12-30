import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium } from 'playwright-core';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
} from '../../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import {
  PLUGIN_IDLE_UPDATE_AUTONOMOUS_GRACE_MS,
  PLUGIN_IDLE_UPDATE_QUIET_PERIOD_MS,
  PLUGIN_IDLE_UPDATE_RECENT_USE_COOLDOWN_MS,
  PLUGIN_IDLE_UPDATE_RESUME_COOLDOWN_MS,
} from '../../../../desktop/src/main/plugin-market/idleUpgradePolicy.js';
import { pendingUpdateForGhost } from '../../../../desktop/src/main/plugin-market/pendingUpdateCore.js';
import { PluginMarketLedger } from '../../../../desktop/src/main/plugin-market/ledger.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import {
  notifyPluginEngineTurnActivity,
  trackPluginEngineSession,
} from '../../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { ghostInstallApprovalToken } from '../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../desktop/src/shared/pluginIdentity.js';
import { createHostPluginLifecycle } from '../../assembly/plugin-lifecycle-stage5.js';
import { createSessionControlAdmission } from '../../assembly/wiring/services.js';
import { createHostDocumentRegistry, getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { hostOutbound } from '../../outbound.mjs';
import { createHostMarketServiceOwner } from '../../plugins/marketServiceOwner.js';
import { createHostPluginRuntime } from '../../plugins/runtime.js';
import { createHostGhostManager } from '../../plugins-installed.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { createHostServerApi } from '../../server-api.js';
import { createSnapshotProcess } from '../../snapshot-process.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import type { HostMarketIdleUpgradePorts, HostMarketSystemIdleSample } from './marketIdleUpgradeCore.js';

const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };
const serverRoot = 'https://plugins.invalid';
const objectRoot = 'https://objects.invalid';
const pluginId = 'c' + 'a'.repeat(24);
const relV1 = 'c' + '1'.repeat(24);
const relV2 = 'c' + '2'.repeat(24);
const ghostId = 'resident-browser-tool';

async function buildPkg(
  root: string,
  id: string,
  version: string,
  extra: Record<string, unknown> = {},
) {
  const manifest = {
    schemaVersion: 3 as const,
    minCindyVersion: '0.1.61',
    id,
    name: `Plugin ${id}`,
    kind: 'chip' as const,
    version,
    entry: 'main.js',
    tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }],
    ...extra,
  };
  const pkgPath = await writeTestCindyPackage(
    path.join(root, `${id}-${version}-${randomUUID().slice(0, 8)}.cindy`),
    manifest,
    { 'main.js': `export const version = ${JSON.stringify(version)};` },
  );
  const bytes = await fs.readFile(pkgPath);
  return {
    pkgPath,
    manifest,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

interface FixtureOptions {
  readonly stateful?: boolean;
  readonly idleUpgrade?: HostMarketIdleUpgradePorts;
  readonly omitActivityReaders?: boolean;
  readonly includeDefaultAndRemoval?: boolean;
  readonly onDownloadRequest?: () => Promise<void> | void;
  readonly onBeforeUpdateLocalPackage?: () => Promise<void> | void;
  readonly onBeforeStopInUpdate?: () => void;
  readonly onBeforeCommitInUpdate?: () => void;
  readonly onCleanupStep?: (step: string) => void;
}

async function createIdleFixture(t: TestContext, options: FixtureOptions = {}) {
  const record = (step: string) => { options.onCleanupStep?.(step); };
  t.mock.method(chromium, 'launch', () => {
    assert.fail('unexpected chromium.launch in marketIdleUpgrade test');
  });
  const cleanup = lifoCleanup(t);
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'market-idle-')));
  const oldApp = process.env.CINDY_HOST_APP_DATA_DIR;
  const oldEndpoints = process.env.CINDY_HOST_ENDPOINT_DIR;
  cleanup.after(async () => {
    if (oldApp === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = oldApp;
    if (oldEndpoints === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = oldEndpoints;
    record('rm-base');
    await fs.rm(base, { recursive: true, force: true });
  });
  process.env.CINDY_HOST_APP_DATA_DIR = base;
  process.env.CINDY_HOST_ENDPOINT_DIR = base;
  const profile = path.join(base, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = path.join(base, 'retired');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(source);
  const endpointsJson = JSON.stringify({ authApiBaseUrl: 'https://auth.invalid', pluginApiBaseUrl: serverRoot });
  await fs.writeFile(path.join(base, 'endpoint.global.json'), endpointsJson);
  await fs.writeFile(path.join(base, 'endpoint.json'), endpointsJson);

  const state = {
    active: true,
    held: false,
    generation: 0,
    token: 'synthetic-a',
    nowMs: 1_000_000,
    pluginBusy: false,
    detailFailure: undefined as 'offline' | 'rate' | undefined,
    syncGlobalBusy: false,
    asyncGlobalBusy: false,
    lastInteractiveAt: null as number | null,
    lastAutonomousAt: null as number | null,
    systemIdle: undefined as HostMarketSystemIdleSample | undefined,
    activeTimers: new Map<number, () => void>(),
    nextTimerId: 1,
    downloads: 0,
    defaultDownloads: 0,
    updates: 0,
    removalPushes: 0,
  };

  const occupancy = await admitHostProfile(profile, base, {
    target: profile,
    importSource: source,
    assertCurrent() { if (!state.active) throw new Error('retired'); },
    async verifyRetirement(root) {
      return { profile: root, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  cleanup.after(async () => {
    record('release-occupancy');
    await occupancy.release();
  });
  const lease = occupancy.admission!;
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a' });
  cleanup.after(() => {
    record('clear-owner');
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  configureAppDataDir(path.join(base, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const sessionControl = createSessionControlAdmission(lease, () => getActiveDataOwnerPushStamp(), () => () => {});
  cleanup.after(() => {
    record('dispose-session-control');
    sessionControl?.dispose();
  });

  let openedDb: Awaited<ReturnType<typeof openOwnerDatabase>> | null = null;
  if (options.includeDefaultAndRemoval) {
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
    cleanup.after(async () => {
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

  const manager = createHostGhostManager({ userDataDir: profile, ownerId: 'owner-a', trustedSeedRoots: [] });
  cleanup.after(() => {
    record('dispose-manager');
    manager.disposeNotificationIndex();
  });
  const runtime = await createHostPluginRuntime({
    profileDir: profile,
    ownerId: 'owner-a',
    manager,
    log,
    isProfileHeld: () => state.held,
    chromium: { available: false, code: 'CHROMIUM_START_FAILED', message: 'Chromium disabled in marketIdleUpgrade test' },
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write() { assert.fail('credential write'); }, remove() { return assert.fail('credential delete'); } },
    getLoginEmail: () => null,
    getUser: () => null,
    getSession: () => undefined,
    invalidateFileConfirmations() {},
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish() {},
  });
  cleanup.after(async () => {
    record('close-runtime');
    await runtime.close();
  });

  const statefulExtra = options.stateful === false ? {} : { launch: 'resident' as const };
  const v1 = await buildPkg(base, ghostId, '1.0.0', statefulExtra);
  const v2 = await buildPkg(base, ghostId, '2.0.0', statefulExtra);
  const installedV1 = await manager.install(v1.pkgPath, {
    namespace: null,
    expectedPackageSha256: v1.sha256,
    registrySource: 'market',
    pluginId,
  });
  assert.ok(!('rejection' in installedV1));
  const ledger = new PluginMarketLedger(runtime.root('plugin-market', 'ledger.v1.json'));
  ledger.upsertInstallation({
    pluginId,
    ghostId,
    namespace: null,
    source: 'market',
    serverRoot,
    scope: 'public',
    organizationId: null,
    releaseId: relV1,
    version: '1.0.0',
    sha256: v1.sha256,
    installed: true,
    updatedAt: '2026-12-17T00:00:00.000Z',
  });

  const defaultPluginId = 'c' + 'd'.repeat(24);
  const defaultRelId = 'c' + '3'.repeat(24);
  const defaultGhostId = 'stateless-default-tool';
  const removedPluginId = 'c' + 'e'.repeat(24);
  const removedGhostId = 'org-removed-tool';
  const orgSlug = 'org-alpha';
  const orgId = 'org-1';
  let defaultPkg: Awaited<ReturnType<typeof buildPkg>> | undefined;
  if (options.includeDefaultAndRemoval) {
    defaultPkg = await buildPkg(base, defaultGhostId, '1.0.0');
    const removedPkg = await buildPkg(base, removedGhostId, '1.0.0');
    const installedRemoved = await manager.install(removedPkg.pkgPath, {
      namespace: orgSlug,
      expectedPackageSha256: removedPkg.sha256,
      registrySource: 'market',
      pluginId: removedPluginId,
    });
    assert.ok(!('rejection' in installedRemoved));
    ledger.upsertInstallation({
      pluginId: removedPluginId,
      ghostId: removedGhostId,
      namespace: orgSlug,
      scope: 'organization',
      organizationId: orgId,
      releaseId: 'c' + '0'.repeat(24),
      version: '1.0.0',
      sha256: removedPkg.sha256,
      source: 'market',
      installed: true,
      updatedAt: '2026-12-17T00:00:00.000Z',
    });
  }
  manager.list();
  assert.ok(manager.readUninstallRoster());

  const originalUpdate = runtime.updateLocalPackage;
  const wrappedRuntime = {
    ...runtime,
    isPluginBusy: (id: string) => (id === installedGhostStoragePart(installedV1.ghost) && state.pluginBusy) || runtime.isPluginBusy(id),
    ...(options.omitActivityReaders
      ? { readPluginLastActivityAt: undefined, readPluginLastAutonomousActivityAt: undefined }
      : {}),
    updateLocalPackage: (async (...args: Parameters<typeof originalUpdate>) => {
      state.updates += 1;
      await options.onBeforeUpdateLocalPackage?.();
      const stage5 = args[5];
      if (stage5?.market && (options.onBeforeStopInUpdate || options.onBeforeCommitInUpdate)) {
        const origStop = stage5.market.beforeRuntimeStop;
        const origCommit = stage5.market.beforeCommit;
        args[5] = {
          ...stage5,
          market: {
            ...stage5.market,
            beforeRuntimeStop() {
              options.onBeforeStopInUpdate?.();
              origStop?.();
            },
            beforeCommit() {
              options.onBeforeCommitInUpdate?.();
              origCommit?.();
            },
          },
        };
      }
      return originalUpdate(...args);
    }) as typeof originalUpdate,
  };

  const summaryV2 = {
    id: pluginId,
    ghostId,
    scope: 'public',
    publisherKind: 'official',
    namespace: null,
    organizationId: null,
    defaultInstall: false,
    name: v2.manifest.name,
    description: null,
    author: null,
    currentRelease: {
      id: relV2,
      version: '2.0.0',
      sha256: v2.sha256,
      sizeBytes: v2.bytes.length,
      publishedAt: '2026-12-17T00:01:00.000Z',
    },
  };
  const defaultSummary = defaultPkg && {
    id: defaultPluginId,
    ghostId: defaultGhostId,
    scope: 'public',
    publisherKind: 'official',
    namespace: null,
    organizationId: null,
    defaultInstall: true,
    name: defaultPkg.manifest.name,
    description: null,
    author: null,
    currentRelease: {
      id: defaultRelId,
      version: '1.0.0',
      sha256: defaultPkg.sha256,
      sizeBytes: defaultPkg.bytes.length,
      publishedAt: '2026-12-17T00:01:00.000Z',
    },
  };
  const removalNotice = {
    pluginId: removedPluginId,
    ghostId: removedGhostId,
    namespace: orgSlug,
    scope: 'organization',
    organizationId: orgId,
    action: 'purge',
    removedAt: '2026-12-17T00:02:00.000Z',
  };

  const serverApi = createHostServerApi({
    token: () => state.token,
    locale: () => 'en',
    async refresh() { return false; },
    async invalidate() {},
  });
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, _init: RequestInit, check: () => void) => {
    check();
    const target = new URL(url);
    if (target.origin === serverRoot && ['/api/plugins', '/api/plugins/catalog', '/api/plugins/defaults'].includes(target.pathname)) {
      return Response.json({
        schemaVersion: 2,
        plugins: defaultSummary ? [summaryV2, defaultSummary] : [summaryV2],
        ...(options.includeDefaultAndRemoval ? { removals: [removalNotice] } : {}),
        nextCursor: null,
        counts: null,
      });
    }
    if (target.origin === serverRoot && target.pathname === `/api/plugins/${pluginId}`) {
      if (state.detailFailure === 'offline') throw new Error('offline');
      if (state.detailFailure === 'rate') return Response.json({}, { status: 429, headers: { 'Retry-After': '120' } });
      return Response.json({
        schemaVersion: 2,
        plugin: { ...summaryV2, currentRelease: { ...summaryV2.currentRelease, manifest: { ...v2.manifest, namespace: null } } },
      });
    }
    if (defaultSummary && defaultPkg && target.origin === serverRoot && target.pathname === `/api/plugins/${defaultPluginId}`) {
      return Response.json({
        schemaVersion: 2,
        plugin: { ...defaultSummary, currentRelease: { ...defaultSummary.currentRelease, manifest: { ...defaultPkg.manifest, namespace: null } } },
      });
    }
    if (target.origin === serverRoot && target.pathname === `/api/plugins/${pluginId}/releases/${relV2}/download`) {
      state.downloads += 1;
      await options.onDownloadRequest?.();
      return Response.json({
        url: `${objectRoot}/v2.cindy`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        pluginId,
        ghostId,
        releaseId: relV2,
        namespace: null,
        sizeBytes: v2.bytes.length,
        sha256: v2.sha256,
      });
    }
    if (defaultPkg && target.origin === serverRoot && target.pathname === `/api/plugins/${defaultPluginId}/releases/${defaultRelId}/download`) {
      state.defaultDownloads += 1;
      return Response.json({
        url: `${objectRoot}/default.cindy`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        pluginId: defaultPluginId,
        ghostId: defaultGhostId,
        releaseId: defaultRelId,
        namespace: null,
        sizeBytes: defaultPkg.bytes.length,
        sha256: defaultPkg.sha256,
      });
    }
    return new Response('not found', { status: 404 });
  });

  const idleUpgradePorts: HostMarketIdleUpgradePorts = {
    readSyncGlobalBusy: () => state.syncGlobalBusy,
    readAsyncGlobalBusy: async () => state.asyncGlobalBusy,
    ...(options.omitActivityReaders ? {} : {
      readPluginLastActivityAt: id => state.lastInteractiveAt ?? runtime.readPluginLastActivityAt(id),
      readPluginLastAutonomousActivityAt: id => state.lastAutonomousAt ?? runtime.readPluginLastAutonomousActivityAt(id),
    }),
    now: () => state.nowMs,
    setIntervalFn: cb => {
      const handle = state.nextTimerId++;
      state.activeTimers.set(handle, cb);
      return handle as unknown as ReturnType<typeof setInterval>;
    },
    clearIntervalFn: handle => {
      state.activeTimers.delete(handle as unknown as number);
    },
    ...options.idleUpgrade,
  };

  const documents = createHostDocumentRegistry();
  const openLocalContext = () => {
    const scope = { instance: 'host', document: randomUUID(), owner: getActiveDataOwnerPushStamp() };
    const ticket = documents.control(scope, 'open', Date.now(), undefined, undefined);
    const retire = () => documents.control(scope, 'retire', null, null, null);
    cleanup.after(() => { retire(); });
    const ctx = {
      caller: 'local' as const,
      callerDocument: scope.document,
      nativeHostInstance: 'host',
      owner: scope.owner,
      signal: new AbortController().signal,
      assertCallerAuthorized() { getHostDocumentLifetime(ctx); },
      registerReplyCheck() {},
      onReplyFinished() {},
    };
    documents.bind(ctx, scope, ticket, () => state.active, false, []);
    return { ctx, retire };
  };

  const ownerService = createHostMarketServiceOwner({
    profileDir: profile,
    admission: lease,
    sessionControlAdmission: sessionControl,
    hostWriteRefusal: () => (state.held ? 'Held' : null),
    serverApi,
    account: { authenticated: true, realm: 'global' },
    accountUser: { id: 'owner-a', membershipKind: options.includeDefaultAndRemoval ? 'org' : 'personal',
      orgId: options.includeDefaultAndRemoval ? orgId : null,
      orgSlug: options.includeDefaultAndRemoval ? orgSlug : null },
    layout: { configDir: base, version: '0.1.61', packaged: false },
    currentSessionToken: state.token,
    inputQueue: { profileHoldGeneration: () => state.generation, profileHoldReason: () => (state.held ? 'Held' : null) },
    plugins: wrappedRuntime,
    idleUpgrade: idleUpgradePorts,
    publish(channel) {
      if (channel === 'plugin-market:removal-notice-available') state.removalPushes += 1;
    },
    urlOptions: () => ({ developmentObjectOrigin: objectRoot }),
    downloadFetch: async url => {
      if (String(url) === `${objectRoot}/v2.cindy`) {
        await options.onDownloadRequest?.();
        return new Response(v2.bytes, { headers: { 'content-length': String(v2.bytes.length) } });
      }
      if (defaultPkg && String(url) === `${objectRoot}/default.cindy`) {
        return new Response(defaultPkg.bytes, { headers: { 'content-length': String(defaultPkg.bytes.length) } });
      }
      return new Response('not found', { status: 404 });
    },
  });
  cleanup.after(async () => {
    record('close-owner-service');
    await ownerService.close();
  });

  return {
    base,
    profile,
    lease,
    runtime,
    manager,
    ledger,
    ownerService,
    state,
    installedV1: installedV1.ghost,
    v2,
    defaultGhostId,
    removedGhostId,
    runtimeId: installedGhostStoragePart(installedV1.ghost),
    openLocalContext,
    after: cleanup.after,
    ownerDb: openedDb,
  };
}

test('stages a busy resident plugin even when system idle telemetry is missing without blocking default install or org removal, then recovers exactly once', async t => {
  const cleanupSteps: string[] = [];
  const f = await createIdleFixture(t, {
    includeDefaultAndRemoval: true,
    onCleanupStep: step => cleanupSteps.push(step),
  });
  t.after(() => {
    const idx = (name: string) => {
      const i = cleanupSteps.indexOf(name);
      assert.ok(i >= 0, `missing ${name} in [${cleanupSteps.join(' -> ')}]`);
      return i;
    };
    assert.ok(idx('close-owner-service') < idx('close-runtime'), cleanupSteps.join(' -> '));
    assert.ok(idx('close-runtime') < idx('clear-current-db'), cleanupSteps.join(' -> '));
    assert.ok(idx('clear-current-db') < idx('dispose-db-client'), cleanupSteps.join(' -> '));
    assert.ok(idx('dispose-db-client') < idx('close-owner-db'), cleanupSteps.join(' -> '));
    assert.ok(idx('close-owner-db') < idx('release-occupancy'), cleanupSteps.join(' -> '));
    assert.ok(idx('release-occupancy') < idx('rm-base'), cleanupSteps.join(' -> '));
    assert.equal(idx('rm-base'), cleanupSteps.length - 1, cleanupSteps.join(' -> '));
    assert.equal(getCurrentDbClientSnapshot(), null);
    assert.equal(f.ownerDb?.db.open, false);
    assert.equal(existsSync(f.base), false);
  });
  f.state.pluginBusy = true;
  const first = await f.ownerService.reconcileServerRemovals({ trigger: 'periodic', legacyCatalog: true });
  assert.equal(first.outcome, 'completed');
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.updates, 0);
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 1);
  assert.equal(f.state.activeTimers.size, 1);
  assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === ghostId)?.manifest.version, '1.0.0');

  assert.deepEqual(pendingUpdateForGhost(f.installedV1), { pluginId, releaseId: relV2, version: '2.0.0' });
  assert.equal(f.state.defaultDownloads, 1);
  assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === f.defaultGhostId)?.manifest.version, '1.0.0');
  assert.equal(f.manager.listReadOnly().some(g => g.manifest.id === f.removedGhostId), false);
  assert.equal(f.state.removalPushes, 1);

  const { ctx } = f.openLocalContext();
  const notice = await f.ownerService['plugin-market:consume-removal-notice'](ctx);
  assert.deepEqual(notice, { count: 1, name: `Plugin ${f.removedGhostId}` });
  assert.equal(await f.ownerService['plugin-market:consume-removal-notice'](ctx), null);

  f.ownerService.recordSystemIdleSample({ idleState: 'active', idleTimeSeconds: 0 });
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 1);
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 1);

  f.ownerService.recordSystemIdleSample({ idleState: 'idle', idleTimeSeconds: 180 });
  f.state.nowMs += 20_000;
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 1);
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 1);

  f.ownerService.recordSystemIdleSample({ idleState: 'idle', idleTimeSeconds: 180 });
  f.state.pluginBusy = false;
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.updates, 1);
  assert.equal(pendingUpdateForGhost(f.installedV1), undefined);
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 0);
  assert.equal(f.state.activeTimers.size, 0);
  assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === ghostId)?.manifest.version, '2.0.0');
  assert.equal(f.ledger.installationForPlugin({ ghostId, namespace: null })?.releaseId, relV2);

  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.updates, 1);
});

test('blocks on owner activity but allows recent use, autonomous activity and an active screen after release', async t => {
  const f = await createIdleFixture(t, {
    idleUpgrade: { probeSystemIdleAsync: async () => ({ idleState: 'active', idleTimeSeconds: 0 }) },
  });
  f.state.syncGlobalBusy = true;
  await f.ownerService.reconcileServerRemovals({ trigger: 'periodic', legacyCatalog: true });
  assert.equal(f.state.downloads, 0);
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 1);
  f.state.syncGlobalBusy = false;
  f.ownerService.notifyIdleGlobalBusyActivity();
  f.ownerService.notifyIdleSystemResume();
  f.state.lastInteractiveAt = f.state.nowMs - PLUGIN_IDLE_UPDATE_RECENT_USE_COOLDOWN_MS + 1;
  f.state.lastAutonomousAt = f.state.nowMs - PLUGIN_IDLE_UPDATE_AUTONOMOUS_GRACE_MS + 1;
  f.state.nowMs += PLUGIN_IDLE_UPDATE_RESUME_COOLDOWN_MS - 1;
  f.state.lastAutonomousAt = f.state.nowMs;
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.updates, 1);
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 0);
  assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === ghostId)?.manifest.version, '2.0.0');
});

test('an unrelated turn allows preparation and activation after the target plugin is released', async t => {
  const f = await createIdleFixture(t, {
    idleUpgrade: { readSyncGlobalBusy: activityOnly => !activityOnly },
  });
  f.state.pluginBusy = true;
  await f.ownerService.reconcileServerRemovals({ trigger: 'periodic', legacyCatalog: true });
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.updates, 0);
  f.state.pluginBusy = false;
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.updates, 1);
});

test('resumes preparation while the plugin is busy once the account boundary clears', async t => {
  const f = await createIdleFixture(t);
  f.state.syncGlobalBusy = true;
  await f.ownerService.reconcileServerRemovals({ trigger: 'periodic', legacyCatalog: true });
  assert.equal(f.state.downloads, 0);
  f.state.syncGlobalBusy = false;
  f.state.pluginBusy = true;
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.updates, 0);
  assert.equal(pendingUpdateForGhost(f.installedV1)?.version, '2.0.0');
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.updates, 0);
  f.state.pluginBusy = false;
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.updates, 1);
});

for (const failure of ['offline', 'rate'] as const) {
  test(`a released plugin stops reporting busy and reuses its download after ${failure}`, async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const f = await createIdleFixture(t, { stateful: false });
    f.state.pluginBusy = true;
    await f.ownerService.reconcileServerRemovals({ trigger: 'periodic', legacyCatalog: true });
    assert.equal(pendingUpdateForGhost(f.installedV1)?.version, '2.0.0');
    f.state.pluginBusy = false;
    f.state.detailFailure = failure;
    await f.ownerService.runIdleUpgradeCheck();
    assert.equal(f.state.updates, 0);
    assert.equal(f.ownerService.pendingIdleUpgradeCount(), 1);
    assert.equal(pendingUpdateForGhost(f.installedV1), undefined);
    const { ctx } = f.openLocalContext();
    assert.deepEqual(await f.ownerService['plugin-market:pending-updates'](ctx), []);
    f.state.detailFailure = undefined;
    await f.ownerService.runIdleUpgradeCheck();
    assert.equal(f.state.updates, 0);
    now += 301_000;
    await f.ownerService.runIdleUpgradeCheck();
    assert.equal(f.state.updates, 1);
    assert.equal(f.state.downloads, 1);
    assert.equal(f.ownerService.pendingIdleUpgradeCount(), 0);
  });
}

test('waits for an open plugin page to close without blocking the download', async t => {
  const f = await createIdleFixture(t, { stateful: false });
  const close = f.runtime.bindPluginPageViews(() => { throw new Error('unexpected page resolution'); },
    id => id === f.runtimeId, () => undefined);
  await f.ownerService.reconcileServerRemovals({ trigger: 'periodic', legacyCatalog: true });
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.updates, 0);
  assert.equal(pendingUpdateForGhost(f.installedV1)?.version, '2.0.0');
  close();
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.updates, 1);
  assert.equal(f.state.downloads, 1);
});

test('uses live busy checks without timestamp readers', async t => {
  const f = await createIdleFixture(t, { stateful: false, omitActivityReaders: true });
  f.state.pluginBusy = true;
  await f.ownerService.reconcileServerRemovals({ trigger: 'periodic', legacyCatalog: true });
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.updates, 0);
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 1);
  assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === ghostId)?.manifest.version, '1.0.0');
});

test('re-checks idle gate after download wait, before runtime stop, and before disk commit when state flips busy mid-flight', async t => {
  for (const stage of ['during-download', 'before-stop', 'before-commit'] as const) {
    await t.test(stage, async st => {
      let tripped = false;
      const f = await createIdleFixture(st, {
        idleUpgrade: {
          readSystemIdle: () => (f.state.systemIdle ?? { idleState: 'idle', idleTimeSeconds: 300 }),
        },
        onDownloadRequest() {
          if (stage === 'during-download' && !tripped) {
            tripped = true;
            f.state.pluginBusy = true;
          }
        },
        onBeforeStopInUpdate() {
          if (stage === 'before-stop' && !tripped) {
            tripped = true;
            f.state.syncGlobalBusy = true;
          }
        },
        onBeforeCommitInUpdate() {
          if (stage === 'before-commit' && !tripped) {
            tripped = true;
            f.state.pluginBusy = true;
          }
        },
      });
      f.state.systemIdle = { idleState: 'idle', idleTimeSeconds: 300 };

      await f.ownerService.reconcileServerRemovals({ trigger: 'periodic', legacyCatalog: true });
      assert.equal(tripped, true, stage);
      assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === ghostId)?.manifest.version, '1.0.0', stage);
      assert.equal(f.ledger.installationForPlugin({ ghostId, namespace: null })?.releaseId, relV1, stage);
      assert.equal(f.ownerService.pendingIdleUpgradeCount(), 1, stage);
      if (stage === 'before-stop') assert.equal(pendingUpdateForGhost(f.installedV1), undefined);
      if (stage === 'during-download') {
        assert.equal(f.state.updates, 0);
      }

      f.state.systemIdle = { idleState: 'idle', idleTimeSeconds: 300 };
      f.state.syncGlobalBusy = false;
      f.state.pluginBusy = false;
      f.state.nowMs += PLUGIN_IDLE_UPDATE_QUIET_PERIOD_MS + 1_000;
      await f.ownerService.runIdleUpgradeCheck();
      assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === ghostId)?.manifest.version, '2.0.0', stage);
      assert.equal(f.ownerService.pendingIdleUpgradeCount(), 0, stage);
    });
  }
});

test('holds automatic idle upgrades with zero side effects, recovers on resume without 5m backoff, and keeps live activity protection on resume', async t => {
  let triggerHoldDuringDownload = true;
  const f = await createIdleFixture(t, {
    idleUpgrade: {
      readSystemIdle: () => (f.state.systemIdle ?? { idleState: 'unknown', idleTimeSeconds: 0 }),
    },
    onDownloadRequest() {
      if (triggerHoldDuringDownload) {
        triggerHoldDuringDownload = false;
        f.state.held = true;
        f.state.generation += 1;
      }
    },
  });
  f.state.systemIdle = { idleState: 'idle', idleTimeSeconds: 300 };
  const first = await f.ownerService.reconcileServerRemovals({ trigger: 'periodic', legacyCatalog: true });
  assert.equal(first.outcome, 'completed');
  assert.equal(f.state.held, true);
  assert.equal(f.state.updates, 0);
  assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === ghostId)?.manifest.version, '1.0.0');
  assert.equal(f.ownerService.hasPendingResumeSync(), true);
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 1);

  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.updates, 0);

  f.state.held = false;
  f.state.generation += 1;
  f.state.systemIdle = { idleState: 'active', idleTimeSeconds: 0 };
  f.state.pluginBusy = true;
  const resumed = await f.ownerService.onWriteAuthorityResumed();
  assert.equal(resumed?.outcome, 'completed');
  assert.equal(f.state.updates, 0);
  assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === ghostId)?.manifest.version, '1.0.0');
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 1);

  f.state.systemIdle = { idleState: 'idle', idleTimeSeconds: 300 };
  f.state.pluginBusy = false;
  f.state.nowMs += PLUGIN_IDLE_UPDATE_QUIET_PERIOD_MS + 1_000;
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.updates, 1);
  assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === ghostId)?.manifest.version, '2.0.0');
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 0);
});

test('clears pending idle timers on close, rejects retired owner generation, and isolates sibling accounts', async t => {
  const f = await createIdleFixture(t);
  f.state.syncGlobalBusy = true;
  await f.ownerService.reconcileServerRemovals({ trigger: 'periodic', legacyCatalog: true });
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 1);
  assert.equal(f.state.activeTimers.size, 1);

  const staleTick = [...f.state.activeTimers.values()][0]!;
  commitVolatileAppSession('cloud', 'owner-b');
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 0);
  assert.equal(f.state.updates, 0);
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 0);
  assert.equal(f.state.activeTimers.size, 0);

  commitVolatileAppSession('cloud', 'owner-a');
  await f.ownerService.close();
  assert.equal(f.state.activeTimers.size, 0);
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 0);
  staleTick();
  f.ownerService.notifyIdleScreenLocked();
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 0);
  assert.equal(f.state.updates, 0);
});

test('foreground explicit install clears pending idle upgrade and prevents duplicate automatic install', async t => {
  const f = await createIdleFixture(t);
  f.state.syncGlobalBusy = true;
  await f.ownerService.reconcileServerRemovals({ trigger: 'periodic', legacyCatalog: true });
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 1);
  assert.equal(f.state.activeTimers.size, 1);

  const lifecycle = createHostPluginLifecycle({
    runtime: f.runtime,
    log,
    seedRoots: () => [],
    provisionIdentity: () => null,
    packaged: false,
    admission: () => f.lease,
  });
  await f.ownerService.withWriteLock(async () => {
    await lifecycle.installMarket(
      pluginId,
      {
        expectedReleaseId: relV2,
        expectedInstalledApproval: ghostInstallApprovalToken(f.installedV1.approval),
        allowSourceReplacement: false,
      },
      async () => true,
      {
        api: {
          resolve: async () => ({
            results: [{
              status: 'available',
              key: 'selected',
              plugin: {
                id: pluginId,
                ghostId,
                scope: 'public',
                publisherKind: 'official',
                namespace: null,
                organizationId: null,
                defaultInstall: false,
                name: f.v2.manifest.name,
                description: null,
                author: null,
                currentRelease: {
                  id: relV2,
                  version: '2.0.0',
                  sha256: f.v2.sha256,
                  sizeBytes: f.v2.bytes.length,
                  publishedAt: '2026-12-17T00:01:00.000Z',
                  manifest: f.v2.manifest,
                },
              },
            }],
          }),
          detail: async () => ({
            id: pluginId,
            ghostId,
            scope: 'public',
            publisherKind: 'official',
            namespace: null,
            organizationId: null,
            defaultInstall: false,
            name: f.v2.manifest.name,
            description: null,
            author: null,
            currentRelease: {
              id: relV2,
              version: '2.0.0',
              sha256: f.v2.sha256,
              sizeBytes: f.v2.bytes.length,
              publishedAt: '2026-12-17T00:01:00.000Z',
              manifest: f.v2.manifest,
            },
          }),
          download: async () => ({
            url: `${objectRoot}/v2.cindy`,
            expiresAt: new Date(Date.now() + 120_000).toISOString(),
            pluginId,
            ghostId,
            releaseId: relV2,
            namespace: null,
            sizeBytes: f.v2.bytes.length,
            sha256: f.v2.sha256,
          }),
        } as unknown as Parameters<typeof lifecycle.installMarket>[3]['api'],
        fetch: async () => new Response(f.v2.bytes, { headers: { 'content-length': String(f.v2.bytes.length) } }),
        endpoint: () => serverRoot,
        urlOptions: { developmentObjectOrigin: objectRoot },
        effects: { assertDocumentCurrent: () => f.lease.assertCurrent(), progress() {}, markInstalled() {} },
      },
    );
    f.ownerService.resolvePendingIdleUpgrade(pluginId);
  });

  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 0);
  assert.equal(f.state.activeTimers.size, 0);
  assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === ghostId)?.manifest.version, '2.0.0');

  f.ownerService.recordSystemIdleSample({ idleState: 'idle', idleTimeSeconds: 300 });
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 0);
  assert.equal(f.state.updates, 0);
});

test('tracks real Host plugin engine turn activity in createHostPluginRuntime and drains without a cooldown', async t => {
  const f = await createIdleFixture(t, { stateful: false });
  let running = true;
  const untrack = trackPluginEngineSession(f.runtimeId, { isTurnRunning: () => running });
  f.after(() => untrack());

  assert.equal(f.runtime.readPluginLastActivityAt(f.runtimeId), null);
  await f.ownerService.reconcileServerRemovals({ trigger: 'periodic', legacyCatalog: true });
  assert.equal(f.state.downloads, 1);
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 1);

  running = false;
  notifyPluginEngineTurnActivity(f.runtimeId, { checkIdle: true });
  untrack();
  const recordedAt = f.runtime.readPluginLastActivityAt(f.runtimeId);
  assert.equal(typeof recordedAt, 'number');
  f.state.nowMs = recordedAt! + PLUGIN_IDLE_UPDATE_RECENT_USE_COOLDOWN_MS - 1_000;
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.updates, 1);

  f.state.nowMs = recordedAt! + PLUGIN_IDLE_UPDATE_RECENT_USE_COOLDOWN_MS + 1_000;
  await f.ownerService.runIdleUpgradeCheck();
  assert.equal(f.state.downloads, 1);
  assert.equal(f.state.updates, 1);
  assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === ghostId)?.manifest.version, '2.0.0');
  assert.equal(f.ownerService.pendingIdleUpgradeCount(), 0);
});
