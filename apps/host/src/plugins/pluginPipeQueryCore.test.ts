import { promiseHooks } from 'node:v8';
import { assertSessionNotRestarting, SessionRestartInProgressError, withSessionRestartLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { updateGhostPrefsForRelocation } from '../../../desktop/src/main/cindy-brain/ghostPreferenceRelocation.js';
import { commitSessionPermissionModeWith, createSetSessionPermissionMode } from '../../../desktop/src/main/maker-ipc/sessionPermissionSettings.js';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { once } from 'node:events';
import { createHostAttachments } from '../attachments.js';
import { hostBlobStore } from '../media-store.js';
import { pluginMessageText } from '../../../desktop/src/shared/pluginMessage.js';
import { DatabaseSync } from 'node:sqlite';
import { admitRetiredPluginWriter } from '../agent/m7/pluginTaskRetirementCore.js';
import { pluginTaskRetirementSql } from '../../../desktop/src/main/maker-ipc/pluginTaskWriterCore.js';
import { transportCloseSql } from '../../../desktop/src/main/sharedTaskRetirementProofCore.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHostWorktreeLifecycle, type HostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { readWorktreesForRead } from '../../../desktop/src/main/worktree/worktreeStore.js';
import { physicalWorktreeKey, worktreeResourceId } from '../../../desktop/src/main/worktree/resourceLock.js';
import type { PrepareHandoffWorktreeResult } from '../../../desktop/src/main/maker-ipc/handoffWorktree.js';
import { createHostPluginTargetWorktrees } from './pluginTargetWorktreeCore.js';
import { type PluginAnswerPorts } from '../agent/wave4/plugin43/answers.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createHostProfile } from '../ipc-bindings/profile.js';
import { hostAssemblySources } from '../assembly/wiring/index.js';
import { signedPluginWindow } from './pluginAnswerWindow.fixture.js';
import { createLiveRuntimePorts, createSessionControlAdmission } from '../assembly/wiring/services.js';
import { createHostAnswerRoute, createHostPluginGateway, guardAnswerDispatcher } from './gateway.js';
import { GhostGrantConfirmBridge } from '../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import { Session } from '../../../../packages/maker-core/src/session.js';
import { acquireHostAdmission, enterLegacyWriter } from '../../../../packages/maker-core/src/handover-gate.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { readPluginTaskConfig, writePluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import type { PluginTaskView } from '../../../desktop/src/shared/pluginTasks.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createInteractionBroker } from '../agent/interactions.mjs';
import { createHostSessionReader } from '../agent/companion-assembly.js';
import { createHostMessageStore } from '../message-store.js';
import {
  getPersistedInputClientIds, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { getActiveCatalog, setActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import type { PluginTaskRun } from '../../../desktop/src/shared/pluginTasks.js';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { buildRegistry, type Catalog, type CatalogModel, type Provider, type ProviderView } from '@cindy/model-providers';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { bindPluginTaskCreation } from '../assembly/plugin-task-creation.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { chromium } from 'playwright-core';

import {
  beginAppSessionBoundary,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  ownerScopedUserDataPath,
  LOCAL_DATA_OWNER_ID,
} from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { setOrgImLaneSource } from '../../../desktop/src/main/cindy-brain/orgImHostRequestCore.js';
import { companionHomes, companionSnapshot } from '../../../desktop/src/main/companion-cloud/homes.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { createPluginTargetStore } from '../../../desktop/src/main/maker-ipc/pluginTargetStore.js';
import type { PluginTargetReceipt } from '../../../desktop/src/main/cindy-brain/pluginTargetSlot.js';
import { SUPPORTED_AUTO_REVIEW_PROJECTION_VERSION } from '../../../desktop/src/main/cindy-brain/pluginTargetReview.js';
import { AUTO_REVIEW_PROJECTION_VERSION } from '../../../desktop/src/main/localDb/autoReviewProjection.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import {
  GHOST_INSTALL_MANIFEST_MAX_BYTES, ghostInstallApprovalToken, type GhostPipeCompanionsChanged, type GhostResourceUsageResult, type InstalledGhost,
} from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { SLOW_FS_MARK } from '../loaders/test-slow-fs.js';
import { createHostGhostManager } from '../plugins-installed.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  createHostPluginPipeQueryCore,
  HOST_PLUGIN_TASK_OPERATIONS,
  type HostPluginPipeQueryContext,
  type HostPluginPipeQueryPorts,
} from './pluginPipeQueryCore.js';
import { createHeadlessPluginSandbox } from './chromium-sandbox.js';
import { createHostPluginRuntime } from './runtime.js';
import { createHostReviewContextResolver, HOST_PLUGIN_DELEGATION_UNAVAILABLE, provideHostPluginTargetReview } from '../agent/review-context.js';
import { createHostPluginTargetDelivery, type HostPluginTargetReview } from './pluginTargetDeliveryCore.js';
import { HOST_PLUGIN_INVOCATION_UNSUPPORTED_MESSAGE } from './pluginInvocationGateCore.js';
import {
  bindPluginInvocations, createHostPluginInvocationAssembly, hostPluginMarketBaseUrl, type HostPluginInvocationServices,
} from '../assembly/plugin-invocations.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostPluginInvocationUsage } from './pluginInvocationUsageCore.js';
import { createHostAnalyticsConsent, createHostPluginUsageReporting } from './pluginUsageReportingCore.js';
import { createAnalyticsPreferenceStore } from '../../../desktop/src/main/analyticsPreferenceStoreCore.js';
import { PluginMarketApi } from '../../../desktop/src/main/plugin-market/api.js';
import type { PluginMarketInstallationRecord } from '../../../desktop/src/main/plugin-market/ledger.js';
import { readInstalledGhostManifestSnapshot } from '../../../desktop/src/main/installedGhostManifest.js';
import type {
  PluginUsageEntryKind, PluginUsageIdentity, PluginUsageOutcome,
} from '../../../desktop/src/shared/pluginUsage.js';
import { PLUGIN_USAGE_BUCKET_MS, type PluginUsageSource } from '@cindy/plugin-protocol';
import type { HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostPluginPipeInteractions } from './pluginPipeQueryAssembly.js';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import { createHostPluginWindowPrompts } from '../agent/wave4/pluginConfirmationsCore.js';
import type { HostPluginCapabilityAnswer } from './pluginCapabilityConsentCore.js';
import type { GhostInstallConsentFacts } from '../../../desktop/src/shared/ghostInstallConsent.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { interactionRef } from '../../../desktop/src/main/maker-ipc/companionLiveLocalCore.js';
import { createHostPluginHostRequests } from './pluginHostRequestCore.js';
import { attachHostPluginSyncLink } from './pluginDeviceSyncAssembly.js';
import { DEVICE_SYNC_KEY_FILE_NAME } from '../../../desktop/src/main/device-sync-keys/keyStoreCore.js';
import { generateDeviceSyncIdentity } from '../../../desktop/src/main/device-sync-keys/crypto.js';

const HOLD_MESSAGE = 'HOST_PROFILE_IN_USE_BY_DESKTOP: query fixture hold';
const silentLog = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
  child() { return silentLog; },
};

interface SubstitutePage {
  isClosed(): boolean;
  url(): string;
  disappear(): void;
  send(kind: 'ping' | 'send', payload?: unknown): Promise<unknown>;
}

function assertSlowFsObserved(t: TestContext): void {
  if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
  const stats = (globalThis as unknown as Record<PropertyKey, { first?: number[] } | undefined>)[SLOW_FS_MARK];
  assert.ok(stats && Array.isArray(stats.first) && stats.first.length > 0, 'slow-fs must intercept real business fs calls');
  const maxDelay = Math.max(...stats.first);
  assert.ok(maxDelay > 0, `expected positive slow-fs delay, observed max=${maxDelay}ms`);
  t.diagnostic(`positive slow-fs delay max=${maxDelay}ms count=${stats.first.length}`);
}

function installSandboxSubstitute(t: TestContext) {
  const received = new Map<string, (call: string) => void>();
  const pages: SubstitutePage[] = [];
  const companionPushes: GhostPipeCompanionsChanged[] = [];
  const waiters: Array<{ count: number; resolve: (page: SubstitutePage) => void }> = [];
  const notifyLoaded = (page: SubstitutePage) => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (pages.length >= waiters[i]!.count) {
        const waiter = waiters.splice(i, 1)[0]!;
        waiter.resolve(page);
      }
    }
  };
  t.mock.method(chromium, 'launch', async () => {
    const browser = {
      once() {},
      isConnected: () => true,
      async close() {},
      async newContext() {
        return {
          once() {}, on() {}, route() {}, routeWebSocket() {},
          browser: () => browser,
          async close() {},
          async newPage() {
            let closed = false;
            let loadUrl = '';
            let binding: ((source: { page: unknown; frame: unknown }, kind: string, payload?: unknown) => Promise<unknown>) | null = null;
            let scriptCalls = 0;
            const frame = { url: () => loadUrl };
            const closeListeners: Array<() => void> = [];
            const page = {
              on(event: string, listener: () => void) { if (event === 'close') closeListeners.push(listener); },
              disappear() {
                closed = true;
                for (const listener of closeListeners) listener();
              },
              isClosed: () => closed,
              url: () => loadUrl,
              mainFrame: () => frame,
              route() {},
              async close() { closed = true; },
              async exposeBinding(_name: string, fn: NonNullable<typeof binding>) { binding = fn; },
              async goto(url: string) { loadUrl = url; },
              async addScriptTag() {
                scriptCalls += 1;
                if (scriptCalls === 2) notifyLoaded(page);
              },
              async evaluateHandle() {
                return { async evaluate(_send: unknown, payload: { type?: string; callId: string; args: { label: string } }) {
                  if (payload?.type === 'tool-call') received.get(payload.args.label)?.(payload.callId);
                  if (payload?.type === 'companions-changed') companionPushes.push(payload as unknown as GhostPipeCompanionsChanged);
                  return true;
                } };
              },
              send(kind: 'ping' | 'send', payload?: unknown) {
                assert.ok(binding, 'binding must be exposed');
                return binding({ page, frame }, kind, payload);
              },
            };
            pages.push(page);
            return page;
          },
        };
      },
    };
    return browser;
  });
  return {
    pages, received, companionPushes,
    waitForPage(count: number): Promise<SubstitutePage> {
      if (pages.length >= count) return Promise.resolve(pages[count - 1]!);
      return new Promise(resolve => { waiters.push({ count, resolve }); });
    },
  };
}

async function createMigratedDb(dbPath: string, onStatement?: (sql: string) => void): Promise<Database.Database> {
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(
    path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`),
  );
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const db = new Database(dbPath, {
    verbose: sql => { if (typeof sql === 'string') onStatement?.(sql); },
  });
  loadSqliteVec(db);
  await runMigrations(db, dbPath);
  return db;
}

async function createQueryRuntimeFixture(
  t: TestContext,
  opts: {
    restart?: { profile: string; prior?: LostGrant };
    maker?: ReturnType<typeof createFakeMaker>;
    modelRouteSources?: Parameters<typeof createHostPluginRuntime>[0]['modelRouteSources'];
    plugins?: Array<{
      id: string;
      manifest: Record<string, unknown>;
      approve?: {
        tasks?: true;
        targets?: true;
        observe?: true;
        companions?: true;
        delegation?: true;
      };
    }>;
    onStatement?: (sql: string) => void;
    runningSessions?: Set<string>;
    credentials?: Parameters<typeof createHostPluginRuntime>[0]['credentials'];
    isProfileHeld?: () => boolean;
    assertWritable?: () => void;
    maintenance?: { closed: boolean; assertAccepting(): void };
    pipeInteractions?: HostPluginPipeInteractions;
    confirmWindow?: boolean;
    createSandbox?: Parameters<typeof createHostPluginRuntime>[0]['createSandbox'];
    delegation?: true | 'unapproved';
    approve?: { tasks?: true; targets?: true; observe?: true; companions?: true; delegation?: true };
    capabilityPrompt?: CapabilityPrompt;
    extraPlugins?: Array<{ id: string; manifest: Record<string, unknown> }>;
  } = {},
) {
  const cleanup = lifoCleanup(t);
  const profile = opts.restart?.profile ?? await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pipe-query-')));
  if (!opts.restart) cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const ownerId = LOCAL_DATA_OWNER_ID;
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);

  const db = await createMigratedDb(path.join(profile, 'cindy-queries.db'), opts.onStatement);
  const dbClient = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(dbClient, ownerId);
  cleanup.after(() => { clearCurrentDbClient(dbClient); db.close(); });

  let active: Awaited<ReturnType<typeof createHostPluginRuntime>> | undefined;
  const manager = createHostGhostManager({
    userDataDir: profile,
    ownerId,
    onUninstallSourceState(part, context) {
      if (!active) throw new Error('Plugin account cleanup is unavailable');
      return active.cleanupUninstalledSource(part, context);
    },
  });
  cleanup.after(() => manager.disposeNotificationIndex());

  const pluginDefs: NonNullable<typeof opts.plugins> = opts.plugins ?? [{
    id: 'query-full',
    manifest: {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'query-full',
      name: 'Query Full Plugin',
      tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object' } }],
      kind: 'chip',
      version: '1.0.0',
      entry: 'main.js',
      launch: 'resident',
      subscribe: { hooks: ['will-start-turn', 'will-start-task'] },
      agent: {
        tasks: true,
        targets: true,
        observe: true,
        companions: true,
        hiddenTasks: true,
        hostTools: ['history'],
        ...(opts.delegation ? { delegation: true } : {}),
      },
    },
    ...(opts.approve ? { approve: opts.approve } : {}),
  }, ...(opts.extraPlugins ?? [])];

  const installed = new Map<string, InstalledGhost>();
  for (const def of pluginDefs) {
    if (opts.restart?.prior) {
      const original = manager.list().find(item => item.manifest.id === def.id);
      assert.ok(original);
      installed.set(def.id, original);
      continue;
    }
    const archive = await writeTestCindyPackage(path.join(profile, `${def.id}.cindy`), def.manifest, {
      'main.js': `globalThis.__pluginId = ${JSON.stringify(def.id)};`,
    });
    const approve = def.approve ?? { tasks: true, targets: true, observe: true, companions: true, ...(opts.delegation === true ? { delegation: true as const } : {}) };
    const installResult = await manager.install(archive, {
      namespace: 'local',
      ...(approve.tasks ? { taskCapabilityApproved: true as const } : {}),
      ...(approve.targets ? { targetCapabilityApproved: true as const } : {}),
      ...(approve.observe ? { observeCapabilityApproved: true as const } : {}),
      ...(approve.companions ? { companionsCapabilityApproved: true as const } : {}),
      ...(approve.delegation ? { delegationCapabilityApproved: true as const } : {}),
    });
    assert.ok('ghost' in installResult && installResult.ghost, JSON.stringify(installResult));
    installed.set(def.id, installResult.ghost);
  }

  const sandbox = installSandboxSubstitute(t);
  const runningSessions = opts.runningSessions ?? new Set<string>();
  const revealed: Array<{ id: string; time: string; status: string }> = [];
  const broker = opts.confirmWindow || opts.capabilityPrompt ? createHostConfirmations({ current: () => true, onRegistered() {} }) : null;
  if (broker) cleanup.after(() => broker.close());
  const lease = { profile, assertCurrent() {} };
  const windowPrompts = broker ? createHostPluginWindowPrompts({
    confirmations: broker, lease: () => lease as never, readOwnerStamp: getActiveDataOwnerPushStamp,
    admission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
      assertWritable() { opts.assertWritable?.(); }, profileHoldGeneration: () => 0,
    },
  }) : undefined;
  const pluginWindowPrompts = windowPrompts && opts.capabilityPrompt
    ? { ...windowPrompts, canRequestTaskCapability: () => true, requestTaskCapability: opts.capabilityPrompt }
    : windowPrompts;
  const runtime = await createHostPluginRuntime({
    profileDir: profile,
    ownerId,
    manager,
    assets: { bridgeSource: '', executablePath: undefined, nodeWorker: '', libraryWorker: '', close: async () => {} },
    credentials: opts.credentials ?? { read: () => null, write() {}, remove: () => true },
    getLoginEmail: () => null,
    modelRouteSources: opts.modelRouteSources ?? (() => ({ localViews: async () => [], localAgents: () => [] })),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    getSession: sessionId => opts.maker ? opts.maker.getSession(sessionId) : runningSessions.has(sessionId) ? ({ isTurnRunning: () => true } as never) : undefined,
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    invalidateFileConfirmations() {},
    publish() {},
    onTaskRevealed(id, time, status) { revealed.push({ id, time, status }); },
    isProfileHeld: opts.isProfileHeld,
    assertWritable: opts.assertWritable,
    maintenance: opts.maintenance,
    ...(opts.createSandbox ? { createSandbox: opts.createSandbox } : {}),
    log: silentLog as never,
    chromiumExecutable: '/fixture/chromium',
    ...(pluginWindowPrompts ? { pluginWindowPrompts } : {}),
    ...(opts.pipeInteractions ? { pipeInteractions: opts.pipeInteractions } : {}),
  });
  active = runtime;
  cleanup.after(() => runtime.close());

  const pagesReady = sandbox.waitForPage(pluginDefs.length);
  await runtime.reconcile();
  await pagesReady;
  const pages = new Map<string, SubstitutePage>();
  for (const page of sandbox.pages) {
    const pong = await page.send('ping') as { ok: boolean; id: string };
    assert.equal(pong.ok, true);
    for (const def of pluginDefs) {
      if (installedGhostStoragePart(installed.get(def.id)!) === pong.id) {
        pages.set(def.id, page);
      }
    }
  }
  assert.equal(pages.size, pluginDefs.length);

  const windowPushes: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  const connection = broker?.connect('local', () => false);
  const openMainWindow = () => {
    assert.ok(connection);
    const owner = getActiveDataOwnerPushStamp();
    const sender = Object.assign((event: { channel: string; payload: Record<string, unknown> }) => {
      windowPushes.push(event);
      return true;
    }, { bindWindow: () => ({ windowRole: 'main', connectionGeneration: 1 }) });
    const registration = connection.registerDocument('doc-main', owner, sender as never);
    assert.ok(registration);
    assert.ok(registration.bindAuthenticatedRequest({
      caller: 'local', callerDocument: 'doc-main', nativeHostInstance: 'instance', owner,
      signal: t.signal, assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {},
    } as never));
    return registration;
  };

  return {
    cleanup, profile, ownerId, db, dbClient, manager, runtime, installed, pages, sandbox, runningSessions, revealed,
    windowPushes, openMainWindow,
  };
}

test('host-request routes control-points, org-im-status and resource-usage and fails closed on unsupported host kinds', async t => {
  const f = await createQueryRuntimeFixture(t);
  t.after(() => setOrgImLaneSource('wecom', null));
  const page = f.pages.get('query-full')!;

  const points = await page.send('send', { type: 'host-request', kind: 'control-points' }) as {
    ok: boolean;
    points: Array<{ id: string; declared: boolean; active: boolean }>;
  };
  assert.equal(points.ok, true);
  const willTurn = points.points.find(p => p.id === 'will-start-turn');
  assert.deepEqual({ declared: willTurn?.declared, active: willTurn?.active }, { declared: true, active: true });
  const willStart = points.points.find(p => p.id === 'will-start-task');
  assert.deepEqual({ declared: willStart?.declared, active: willStart?.active }, { declared: true, active: false });
  const other = points.points.find(p => p.id !== 'will-start-turn' && p.id !== 'will-start-task');
  assert.equal(other?.declared, false);
  assert.equal(other?.active, false);

  assert.deepEqual(
    await page.send('send', { type: 'host-request', kind: 'org-im-status', provider: 'wecom' }),
    { ok: false, errorCode: 'HOST_NOT_READY' },
  );
  setOrgImLaneSource('wecom', () => ({
    url: 'wss://wecom.example/channel/',
    enabled: true,
    binding: { state: 'confirmed', scopeName: '  WeCom\u200e Ops Bot  ' },
  }));
  assert.deepEqual(
    await page.send('send', { type: 'host-request', kind: 'org-im-status', provider: 'wecom' }),
    {
      ok: true,
      provider: 'wecom',
      discoverUrl: 'https://wecom.example/channel/plugin/discover',
      enabled: true,
      linked: true,
      botName: 'WeCom Ops Bot',
    },
  );
  assert.deepEqual(
    await page.send('send', { type: 'host-request', kind: 'org-im-status', provider: 'unknown' }),
    { ok: false, errorCode: 'INVALID_REQUEST' },
  );

  assert.deepEqual(
    await page.send('send', { type: 'host-request', kind: 'open-org-im-settings', provider: 'wecom', intent: 'connect' }),
    { ok: false, errorCode: 'HOST_NOT_READY' },
  );
  assert.deepEqual(
    await page.send('send', { type: 'host-request', kind: 'open-org-im-settings', provider: 'bad' }),
    { ok: false, errorCode: 'INVALID_REQUEST' },
  );

  const mediaDenied = await page.send('send', { type: 'host-request', kind: 'cindy-preference', capability: 'image.generate' }) as {
    ok: boolean;
    errorCode: string;
  };
  assert.equal(mediaDenied.ok, false);
  assert.equal(mediaDenied.errorCode, 'PERMISSION_DENIED');
  const mediaInvalid = await page.send('send', { type: 'host-request', kind: 'cindy-preference', capability: 'audio.nope' }) as {
    ok: boolean;
    errorCode: string;
  };
  assert.equal(mediaInvalid.ok, false);
  assert.equal(mediaInvalid.errorCode, 'INVALID_REQUEST');

  const [usage, sameSample] = await Promise.all([
    page.send('send', { type: 'host-request', kind: 'resource-usage' }),
    page.send('send', { type: 'host-request', kind: 'resource-usage' }),
  ]) as GhostResourceUsageResult[];
  assert.equal(usage!.ok, true);
  assert.ok(usage!.machine.memoryTotalBytes! > 0);
  assert.ok(usage!.machine.cpuLogicalCores! > 0);
  assert.deepEqual({ plugin: usage!.plugin, gpu: usage!.gpu }, { plugin: { memoryBytes: null, cpuPercent: null }, gpu: { memoryBytes: null } });
  assert.equal(sameSample!.capturedAt, usage!.capturedAt);
  await assert.rejects(
    page.send('send', { type: 'host-request', kind: 'unknown-host-kind' }),
    /INVALID_PARAMS/,
  );
  assertSlowFsObserved(t);
});

test('observe-request serves project-tasks and local session-status while enforcing history approval and failing closed on remote devices and opens without a window', async t => {
  const f = await createQueryRuntimeFixture(t, {
    plugins: [
      {
        id: 'observe-full',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'observe-full', name: 'Observe Full',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { observe: true, hostTools: ['history'] },
        },
      },
      {
        id: 'observe-no-history',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'observe-no-history', name: 'Observe Limited',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { observe: true },
        },
      },
    ],
  });

  const projectDir = path.join(f.profile, 'workspace-alpha');
  await fs.mkdir(projectDir, { recursive: true });
  const now = Date.now();
  f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(projectDir, now);
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, working_dir, workspace_kind, source, status, created_at, updated_at, last_activity_at, hidden_at, orca_role)
    VALUES
      ('task-lead', 'cc', 'Lead Task', ?, 'project', 'desktop', 'active', ?, ?, ?, NULL, 'lead'),
      ('task-running', 'cc', 'Running Task', ?, 'project', 'desktop', 'active', ?, ?, ?, NULL, NULL),
      ('task-archived', 'codex', 'Archived Task', ?, 'project', 'desktop', 'archived', ?, ?, ?, NULL, NULL),
      ('task-hidden', 'cc', 'Hidden Task', ?, 'project', 'desktop', 'active', ?, ?, ?, ?, NULL),
      ('task-worker', 'cc', 'Worker Session', ?, 'project', 'desktop', 'active', ?, ?, ?, NULL, 'worker')
  `).run(
    projectDir, now - 5000, now - 2000, now - 2000,
    projectDir, now - 5000, now - 2500, now - 2500,
    projectDir, now - 5000, now - 3000, now - 3000,
    projectDir, now - 5000, now - 1000, now - 1000, now - 1000,
    projectDir, now - 5000, now - 1500, now - 1500,
  );
  f.db.prepare(`
    UPDATE sessions SET active_turn_started_at = ?, last_turn_ended_at = ?
    WHERE id = 'task-worker'
  `).run(now - 1600, now - 1500);
  f.db.prepare(`
    INSERT INTO messages (id, client_id, session_id, role, content, created_at)
    VALUES ('err-worker', 'cid-err-worker', 'task-worker', 'error', ?, ?)
  `).run(JSON.stringify({ message: 'worker failed', occurredAtMs: now - 1000 }), now - 1000);
  f.db.prepare("INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES ('team-1', 'task-lead', 'active', ?, ?)").run(now - 5000, now - 1000);
  f.db.prepare("INSERT INTO orca_workers (id, team_id, session_id, role, status, created_at, updated_at) VALUES ('worker-1', 'team-1', 'task-worker', 'worker', 'running', ?, ?)").run(now - 5000, now - 1000);

  const fullPage = f.pages.get('observe-full')!;
  const limitedPage = f.pages.get('observe-no-history')!;

  const projectRes = await fullPage.send('send', {
    type: 'observe-request',
    kind: 'project-tasks',
    project: projectDir,
  }) as { ok: boolean; data: { tasks: Array<{ id: string; status: string; archived: boolean }> } };
  assert.equal(projectRes.ok, true);
  assert.deepEqual(projectRes.data.tasks.map(item => item.id), ['task-lead', 'task-running', 'task-archived']);
  assert.equal(projectRes.data.tasks[0]!.status, 'error');
  assert.equal(projectRes.data.tasks[2]!.archived, true);

  const missingProject = await fullPage.send('send', {
    type: 'observe-request',
    kind: 'project-tasks',
    project: path.join(f.profile, 'unregistered'),
  }) as { ok: boolean; error: { code: string } };
  assert.equal(missingProject.ok, false);
  assert.equal(missingProject.error.code, 'TARGET_UNAVAILABLE');

  f.runningSessions.add('task-running');
  const statusRes = await fullPage.send('send', {
    type: 'observe-request',
    kind: 'session-status',
    sessionIds: ['task-lead', 'task-running', 'task-archived', 'task-hidden'],
  }) as { ok: boolean; data: { sessions: Array<{ id: string; status: string }> } };
  assert.equal(statusRes.ok, true);
  assert.deepEqual(statusRes.data.sessions, [
    { id: 'task-lead', status: 'error' },
    { id: 'task-running', status: 'running' },
    { id: 'task-archived', status: 'idle' },
  ]);

  const noHistoryRes = await limitedPage.send('send', {
    type: 'observe-request',
    kind: 'session-status',
    sessionIds: ['task-lead'],
  }) as { ok: boolean; error: { code: string } };
  assert.equal(noHistoryRes.ok, false);
  assert.equal(noHistoryRes.error.code, 'PERMISSION_DENIED');

  const remoteStatusRes = await fullPage.send('send', {
    type: 'observe-request',
    kind: 'session-status',
    sessionIds: ['task-lead'],
    deviceId: 'remote-dev-1',
  }) as { ok: boolean; error: { code: string } };
  assert.equal(remoteStatusRes.ok, false);
  assert.equal(remoteStatusRes.error.code, 'UNSUPPORTED_CAPABILITY');

  const openTaskRes = await fullPage.send('send', {
    type: 'observe-request',
    kind: 'open-task',
    taskId: 'task-lead',
  }) as { ok: boolean; error: { code: string } };
  assert.equal(openTaskRes.ok, false);
  assert.equal(openTaskRes.error.code, 'HOST_NOT_READY');

  const openSessionNoHistory = await limitedPage.send('send', {
    type: 'observe-request',
    kind: 'open-session',
    sessionId: 'task-lead',
  }) as { ok: boolean; error: { code: string } };
  assert.equal(openSessionNoHistory.ok, false);
  assert.equal(openSessionNoHistory.error.code, 'PERMISSION_DENIED');

  const mobileRes = await fullPage.send('send', {
    type: 'observe-request',
    kind: 'project-tasks',
    project: projectDir,
    mobilePageId: '00000000-0000-4000-8000-000000000001',
  }) as { ok: boolean; error: { code: string } };
  assert.equal(mobileRes.ok, false);
  assert.equal(mobileRes.error.code, 'UNSUPPORTED_CAPABILITY');
  assertSlowFsObserved(t);
});

test('companions-request serves local directory plus companions homed elsewhere as offline without a device link, avatar, reply, history, watch/unwatch and fails closed on open without a window and unknown answers', async t => {
  const f = await createQueryRuntimeFixture(t, {
    plugins: [
      {
        id: 'comp-full',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'comp-full', name: 'Comp Full',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { companions: true, tasks: true, targets: true },
        },
      },
      {
        id: 'comp-readonly',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'comp-readonly', name: 'Comp Readonly',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { companions: true },
        },
      },
    ],
  });

  f.db.prepare(`
    INSERT INTO bot_profiles (id, display_name, description, avatar, status, created_at, updated_at)
    VALUES
      ('bot-alpha', 'Alpha Buddy', 'Local helper', '🦊', 'active', 1000, 5000),
      ('bot-beta', 'Beta Helper', 'Initial fallback', '', 'active', 1000, 4000),
      ('bot-shadowed', 'Shadowed Buddy', 'Remote home', '🛰️', 'active', 1000, 6000)
  `).run();
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, source, status, created_at, updated_at, cleared_at)
    VALUES
      ('sess-bot-alpha', 'cc', 'Alpha Chat', 'bot', 'active', 1000, 5000, 1500),
      ('sess-bot-beta', 'cc', 'Beta Chat', 'bot', 'active', 1000, 4000, NULL),
      ('sess-bot-shadow', 'cc', 'Shadow Chat', 'bot', 'active', 1000, 6000, NULL)
  `).run();
  f.db.prepare(`
    INSERT INTO bot_session_links (id, bot_id, session_id, role, archived_at, created_at)
    VALUES
      ('link-a', 'bot-alpha', 'sess-bot-alpha', 'canonical', NULL, 1000),
      ('link-b', 'bot-beta', 'sess-bot-beta', 'canonical', NULL, 1000),
      ('link-s', 'bot-shadowed', 'sess-bot-shadow', 'canonical', NULL, 1000)
  `).run();
  f.db.prepare(`
    INSERT INTO messages (id, client_id, session_id, role, content, created_at, agent_meta)
    VALUES
      ('m-cleared', 'cid-cleared', 'sess-bot-alpha', 'assistant', 'Before clear', 1200, '{"turnCompleted":1}'),
      ('m-user-1', 'cid-user-1', 'sess-bot-alpha', 'user', 'Hello Alpha', 2000, NULL),
      ('m-asst-1', 'cid-asst-1', 'sess-bot-alpha', 'assistant', 'Latest reply from Alpha', 3000, '{"turnCompleted":1}'),
      ('m-beta-1', 'cid-beta-1', 'sess-bot-beta', 'assistant', 'Beta read reply', 2500, '{"turnCompleted":1}')
  `).run();

  const ownerDir = ownerScopedPath(f.profile, f.ownerId);
  await fs.mkdir(ownerDir, { recursive: true });
  await fs.writeFile(
    path.join(ownerDir, 'bot-read-state.json'),
    JSON.stringify({ positions: { 'bot-alpha': 2000, 'bot-beta': 3000 } }),
  );
  companionHomes.update(companionSnapshot({
    enabled: true,
    selfDeviceId: 'local-dev',
    humanActorId: null,
    actors: [
      { id: 'act-a', kind: 'bot', externalId: 'bot-alpha', name: 'Alpha Buddy', homeDeviceId: 'local-dev' },
      { id: 'act-b', kind: 'bot', externalId: 'bot-beta', name: 'Beta Helper', homeDeviceId: 'local-dev' },
      { id: 'act-s', kind: 'bot', externalId: 'bot-shadowed', name: 'Shadowed Buddy', homeDeviceId: 'remote-device-x' },
    ],
    demotedBotIds: ['bot-shadowed'],
  }));
  t.after(() => companionHomes.reset());
  f.runningSessions.add('sess-bot-alpha');

  const fullPage = f.pages.get('comp-full')!;
  const roPage = f.pages.get('comp-readonly')!;

  assert.deepEqual(
    await fullPage.send('send', { type: 'companions-request', kind: 'capabilities' }),
    { ok: true, data: { version: 1 } },
  );

  const listRes = await fullPage.send('send', { type: 'companions-request', kind: 'list' }) as {
    ok: boolean;
    data: { companions: Array<{ id: string; unread?: boolean; status: string; home: { isSelf: boolean; online: boolean } }> };
  };
  assert.equal(listRes.ok, true);
  assert.deepEqual(listRes.data.companions.map(item => item.id), ['bot-alpha', 'bot-beta', 'bot-shadowed']);
  const away = listRes.data.companions.find(item => item.id === 'bot-shadowed')!;
  assert.deepEqual([away.status, away.home.isSelf, away.home.online, 'unread' in away], ['offline', false, false, false]);
  const alpha = listRes.data.companions.find(item => item.id === 'bot-alpha')!;
  const beta = listRes.data.companions.find(item => item.id === 'bot-beta')!;
  assert.equal(alpha.unread, true);
  assert.equal(alpha.status, 'running');
  assert.equal(beta.unread, false);

  assert.deepEqual(
    await fullPage.send('send', { type: 'companions-request', kind: 'avatar', companionId: 'bot-alpha' }),
    { ok: true, data: { src: null, fallback: '🦊' } },
  );
  assert.deepEqual(
    await fullPage.send('send', { type: 'companions-request', kind: 'avatar', companionId: 'bot-beta' }),
    { ok: true, data: { src: null, fallback: 'B' } },
  );

  const replyRes = await fullPage.send('send', { type: 'companions-request', kind: 'reply', companionId: 'bot-alpha' }) as {
    ok: boolean;
    data: { reply: { text: string; createdAt: number } | null };
  };
  assert.equal(replyRes.ok, true);
  assert.equal(replyRes.data.reply?.text, 'Latest reply from Alpha');
  assert.equal(replyRes.data.reply?.createdAt, 3000);

  const historyRes = await fullPage.send('send', {
    type: 'companions-request',
    kind: 'history',
    companionId: 'bot-alpha',
    limit: 1,
  }) as { ok: boolean; data: { history: { messages: Array<{ text: string }>; more: boolean } } };
  assert.equal(historyRes.ok, true);
  assert.equal(historyRes.data.history.more, true);
  assert.deepEqual(historyRes.data.history.messages.map(m => m.text), ['Latest reply from Alpha']);

  const interactionRes = await fullPage.send('send', {
    type: 'companions-request',
    kind: 'interaction',
    companionId: 'bot-alpha',
    interactionRef: 'missing-ref',
  }) as { ok: boolean; error: { code: string } };
  assert.equal(interactionRes.ok, false);
  assert.equal(interactionRes.error.code, 'TARGET_UNAVAILABLE');

  const watchRes = await fullPage.send('send', { type: 'companions-request', kind: 'watch' }) as {
    ok: boolean;
    data: { subscriptionId: string };
  };
  assert.equal(watchRes.ok, true);
  assert.ok(watchRes.data.subscriptionId.length > 0);
  assert.deepEqual(
    await fullPage.send('send', { type: 'companions-request', kind: 'unwatch', subscriptionId: 'wrong-sub' }),
    { ok: true, data: { stopped: false } },
  );
  assert.deepEqual(
    await fullPage.send('send', { type: 'companions-request', kind: 'unwatch', subscriptionId: watchRes.data.subscriptionId }),
    { ok: true, data: { stopped: true } },
  );

  const roAnswer = await roPage.send('send', {
    type: 'companions-request', kind: 'answer', companionId: 'bot-alpha', interactionRef: 'ref-1',
    answer: { kind: 'permission', decision: 'allow' },
  }) as { ok: boolean; error: { code: string } };
  assert.equal(roAnswer.ok, false);
  assert.equal(roAnswer.error.code, 'PERMISSION_DENIED');

  const fullAnswer = await fullPage.send('send', {
    type: 'companions-request', kind: 'answer', companionId: 'bot-alpha', interactionRef: 'ref-1',
    answer: { kind: 'permission', decision: 'allow' },
  }) as { ok: boolean; error: { code: string } };
  assert.equal(fullAnswer.ok, false);
  assert.equal(fullAnswer.error.code, 'TARGET_UNAVAILABLE');

  const openRes = await fullPage.send('send', { type: 'companions-request', kind: 'open', companionId: 'bot-alpha' }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(openRes.ok, false);
  assert.equal(openRes.error.code, 'HOST_NOT_READY');
  assertSlowFsObserved(t);
});

const WORKTREE_RECLAIM_WAIT_MS = 60_000;

async function waitUntil(condition: () => boolean | Promise<boolean>, label: string, limitMs = 8000): Promise<void> {
  const end = Date.now() + limitMs;
  do {
    if (await condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  } while (Date.now() < end);
  assert.fail(label);
}

test('companions-request answers a waiting companion once, and an allow first asks the original main window', async t => {
  const session = 'sess-bot-alpha';
  const pending = new Map<string, Array<{ requestId: string; request: Record<string, unknown> }>>();
  const responses: Array<[string | null, string, Record<string, unknown>]> = [];
  let writable = true;
  const f = await createQueryRuntimeFixture(t, {
    confirmWindow: true,
    assertWritable() { if (!writable) throw new Error('revoked'); },
    pipeInteractions: {
      pending: sessionId => pending.get(sessionId) ?? [],
      respond(sessionId, requestId, decision) {
        const list = pending.get(sessionId ?? '') ?? [];
        const index = list.findIndex(entry => entry.requestId === requestId);
        if (index < 0) return false;
        list.splice(index, 1);
        responses.push([sessionId, requestId, decision as Record<string, unknown>]);
        return true;
      },
    },
    plugins: [{
      id: 'comp-answer',
      manifest: {
        schemaVersion: 3, minCindyVersion: '0.1.61', id: 'comp-answer', name: 'Comp Answer',
        kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
        agent: { companions: true, tasks: true, targets: true },
      },
    }],
  });
  f.db.prepare(`INSERT INTO bot_profiles (id, display_name, description, avatar, status, created_at, updated_at)
    VALUES ('bot-alpha', 'Alpha Buddy', 'Local helper', '', 'active', 1000, 5000)`).run();
  f.db.prepare(`INSERT INTO sessions (id, agent_kind, title, source, status, created_at, updated_at)
    VALUES (?, 'cc', 'Alpha Chat', 'bot', 'active', 1000, 5000)`).run(session);
  f.db.prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role, archived_at, created_at)
    VALUES ('link-a', 'bot-alpha', ?, 'canonical', NULL, 1000)`).run(session);
  companionHomes.update(companionSnapshot({
    enabled: true, selfDeviceId: 'local-dev', humanActorId: null,
    actors: [{ id: 'act-a', kind: 'bot', externalId: 'bot-alpha', name: 'Alpha Buddy', homeDeviceId: 'local-dev' }],
    demotedBotIds: [],
  }));
  t.after(() => companionHomes.reset());
  f.runningSessions.add(session);
  const waiting = [
    { kind: 'permission', requestId: 'perm-ls', toolName: 'Bash', input: { command: 'ls -la' } },
    { kind: 'permission', requestId: 'perm-long', toolName: 'Bash', input: { command: `echo ${'x'.repeat(1300)}` } },
    {
      kind: 'ask_user_question', requestId: 'q-pick',
      questions: [{ question: 'Which one?', header: 'Pick', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false }],
    },
  ];
  pending.set(session, waiting.map(request => ({ requestId: request.requestId, request })));
  const ref = (requestId: string) => interactionRef(session, requestId);
  const page = f.pages.get('comp-answer')!;
  type Reply = { ok: boolean; data?: Record<string, unknown>; error?: { code: string } };
  const call = (body: object) => page.send('send', { type: 'companions-request', ...body }) as Promise<Reply>;
  const answer = (requestId: string, value: object) =>
    call({ kind: 'answer', companionId: 'bot-alpha', interactionRef: ref(requestId), answer: value });
  const allow = { kind: 'permission', decision: 'allow' };

  const listed = await call({ kind: 'list' }) as unknown as {
    data: { companions: Array<{ id: string; interactions: Array<{ ref: string; kind: string }> }> };
  };
  assert.deepEqual(listed.data.companions[0]!.interactions.map(item => [item.ref, item.kind]), [
    [ref('perm-ls'), 'permission'], [ref('perm-long'), 'permission'], [ref('q-pick'), 'question'],
  ]);
  const detail = await call({ kind: 'interaction', companionId: 'bot-alpha', interactionRef: ref('perm-ls') });
  assert.equal(detail.ok, true, JSON.stringify(detail));
  const shown = detail.data!.interaction as Record<string, unknown>;
  assert.deepEqual([shown.kind, shown.action, shown.allowHere], ['permission', 'command', true]);

  assert.equal((await answer('perm-long', allow)).error?.code, 'ALLOW_IN_CINDY');
  assert.equal((await answer('perm-ls', allow)).error?.code, 'HOST_NOT_READY');
  writable = false;
  assert.equal((await answer('q-pick', { kind: 'question', answers: [{ choices: ['Blue'] }] })).error?.code, 'PERMISSION_DENIED');
  writable = true;
  assert.equal(responses.length, 0);

  assert.deepEqual(await answer('q-pick', { kind: 'question', answers: [{ choices: ['Blue'] }] }), { ok: true, data: { answered: true } });
  assert.deepEqual(await answer('perm-long', { kind: 'permission', decision: 'deny' }), { ok: true, data: { answered: true } });
  assert.equal((await answer('perm-long', { kind: 'permission', decision: 'deny' })).error?.code, 'TARGET_UNAVAILABLE');

  const main = f.openMainWindow();
  const confirms = () => f.windowPushes.filter(push => push.channel === 'ghosts:confirm-request');
  const declined = answer('perm-ls', allow);
  await waitUntil(() => confirms().length === 1, 'the allow must ask the original main window');
  assert.equal((await answer('perm-ls', allow)).error?.code, 'TASK_BUSY');
  const [asked] = confirms();
  assert.match(String(asked!.payload.body), /ls -la/);
  assert.match(String(asked!.payload.body), /Comp Answer/);
  assert.ok(main.resolve('confirm', String(asked!.payload.requestId), false));
  assert.deepEqual(await declined, { ok: true, data: { answered: false } });
  assert.equal(responses.length, 2);

  const allowed = answer('perm-ls', allow);
  await waitUntil(() => confirms().length === 2, 'a second allow asks again');
  assert.ok(main.resolve('confirm', String(confirms()[1]!.payload.requestId), true));
  assert.deepEqual(await allowed, { ok: true, data: { answered: true } });
  assert.deepEqual(responses.map(([id, requestId, decision]) => [id, requestId, decision.kind, decision.behavior]), [
    [session, 'q-pick', 'ask_user_question', undefined],
    [session, 'perm-long', 'permission', 'deny'],
    [session, 'perm-ls', 'permission', 'allow'],
  ]);
  assert.deepEqual(Object.values(responses[0]![2].answers as Record<string, string>), ['Blue']);
  assertSlowFsObserved(t);
});

test('a companion question still open after its turn ends stays listed and answerable by its original reference, and the answer reaches the session', async t => {
  const session = 'sess-bot-later';
  let writable = true;
  const broker = createInteractionBroker({ hub: { publish() {} } });
  t.after(() => broker.dispose());
  const f = await createQueryRuntimeFixture(t, {
    assertWritable() { if (!writable) throw new Error('revoked'); },
    pipeInteractions: broker,
    plugins: [{
      id: 'comp-later',
      manifest: {
        schemaVersion: 3, minCindyVersion: '0.1.61', id: 'comp-later', name: 'Comp Later',
        kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
        agent: { companions: true, tasks: true, targets: true },
      },
    }],
  });
  f.db.prepare(`INSERT INTO bot_profiles (id, display_name, description, avatar, status, created_at, updated_at)
    VALUES ('bot-later', 'Later Buddy', 'Local helper', '', 'active', 1000, 5000)`).run();
  f.db.prepare(`INSERT INTO sessions (id, agent_kind, title, source, status, created_at, updated_at)
    VALUES (?, 'cc', 'Later Chat', 'bot', 'active', 1000, 5000)`).run(session);
  f.db.prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role, archived_at, created_at)
    VALUES ('link-later', 'bot-later', ?, 'canonical', NULL, 1000)`).run(session);
  companionHomes.update(companionSnapshot({
    enabled: true, selfDeviceId: 'local-dev', humanActorId: null,
    actors: [{ id: 'act-later', kind: 'bot', externalId: 'bot-later', name: 'Later Buddy', homeDeviceId: 'local-dev' }],
    demotedBotIds: [],
  }));
  t.after(() => companionHomes.reset());
  const agent = { id: session, listener: null as null | ((request: object) => Promise<Record<string, unknown>>),
    setInteractionListener(listener: (request: object) => Promise<Record<string, unknown>>) { agent.listener = listener; } };
  broker.attach(agent, session);
  f.runningSessions.add(session);
  const delivered = agent.listener!({
    kind: 'ask_user_question', requestId: 'q-later', delivery: 'async', isBlocking: false,
    questions: [{ question: 'Which one?', header: 'Pick', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false }],
  });
  const ref = interactionRef(session, 'q-later');
  const page = f.pages.get('comp-later')!;
  type Reply = { ok: boolean; data?: Record<string, unknown>; error?: { code: string } };
  const call = (body: object) => page.send('send', { type: 'companions-request', ...body }) as Promise<Reply>;
  const listed = async () => {
    const reply = await call({ kind: 'list' }) as unknown as {
      data: { companions: Array<{ id: string; status: string; interactions: Array<{ ref: string; kind: string }> }> };
    };
    const companion = reply.data.companions.find(item => item.id === 'bot-later')!;
    return [companion.status, companion.interactions.map(item => [item.ref, item.kind])];
  };
  const answer = (target = ref) => call({
    kind: 'answer', companionId: 'bot-later', interactionRef: target,
    answer: { kind: 'question', answers: [{ choices: ['Blue'] }] },
  });

  assert.deepEqual(await listed(), ['awaiting', [[ref, 'question']]]);
  f.runningSessions.delete(session);
  assert.deepEqual(await listed(), ['awaiting', [[ref, 'question']]],
    'an open question must stay listed after the turn that asked it has ended');

  writable = false;
  assert.equal((await answer()).error?.code, 'PERMISSION_DENIED');
  writable = true;
  assert.equal(broker.pending(session).length, 1);

  assert.deepEqual(await answer(), { ok: true, data: { answered: true } });
  const decision = await delivered;
  assert.equal(decision.kind, 'ask_user_question');
  assert.deepEqual(Object.values(decision.answers as Record<string, string>), ['Blue']);
  assert.deepEqual(await listed(), ['idle', []]);
  assert.equal((await answer()).error?.code, 'TARGET_UNAVAILABLE');

  void agent.listener!({
    kind: 'ask_user_question', requestId: 'q-crossed', delivery: 'async', isBlocking: false,
    questions: [{ question: 'Still there?', header: 'Check', options: [{ label: 'Yes' }, { label: 'No' }], multiSelect: false }],
  });
  const crossedRef = interactionRef(session, 'q-crossed');
  assert.deepEqual(await listed(), ['awaiting', [[crossedRef, 'question']]]);
  setCurrentDbClient(f.dbClient, 'another-account');
  const crossed = await answer(crossedRef);
  setCurrentDbClient(f.dbClient, f.ownerId);
  assert.equal(crossed.ok, false, JSON.stringify(crossed));
  assert.deepEqual(broker.pending(session).map(entry => entry.requestId), ['q-crossed']);
  assertSlowFsObserved(t);
});

function companionWatcherPlugins() {
  return ['watch-first', 'watch-middle', 'watch-last'].map(id => ({
    id,
    manifest: {
      schemaVersion: 3, minCindyVersion: '0.1.61', id, name: id,
      kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
      agent: { companions: true },
    },
    approve: { companions: true as const },
  }));
}

async function watchCompanions(page: SubstitutePage): Promise<string> {
  const result = await page.send('send', { type: 'companions-request', kind: 'watch' }) as {
    ok: boolean; data: { subscriptionId: string };
  };
  assert.equal(result.ok, true);
  return result.data.subscriptionId;
}

function advanceCompanionHeartbeat(t: TestContext): void {
  for (let step = 0; step < 50; step += 1) t.mock.timers.tick(100);
}

test('a vanished plugin page loses only its own companion subscription', async t => {
  const f = await createQueryRuntimeFixture(t, { plugins: companionWatcherPlugins() });
  const [first, middle, last] = ['watch-first', 'watch-middle', 'watch-last'].map(id => f.pages.get(id)!);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  try {
    const firstId = await watchCompanions(first!);
    const middleId = await watchCompanions(middle!);
    const lastId = await watchCompanions(last!);
    const pushes = f.sandbox.companionPushes;
    const sequence = (id: string) => pushes.filter(push => push.subscriptionId === id).map(push => push.seq);
    t.mock.timers.tick(2000);
    advanceCompanionHeartbeat(t);
    assert.deepEqual([firstId, middleId, lastId].map(sequence), [[1], [1], [1]]);

    middle!.disappear();
    assert.equal(f.runtime.runtimeStates().states[installedGhostStoragePart(f.installed.get('watch-middle')!)], 'crashed');
    advanceCompanionHeartbeat(t);
    advanceCompanionHeartbeat(t);
    assert.deepEqual([firstId, middleId, lastId].map(sequence), [[1, 2, 3], [1], [1, 2, 3]]);

    const replaced = f.sandbox.waitForPage(4);
    await f.runtime.reconcile();
    const replacement = await replaced;
    advanceCompanionHeartbeat(t);
    assert.deepEqual([firstId, middleId, lastId].map(sequence), [[1, 2, 3, 4], [1], [1, 2, 3, 4]]);
    const replacementId = await watchCompanions(replacement);
    advanceCompanionHeartbeat(t);
    assert.deepEqual([firstId, middleId, lastId, replacementId].map(sequence), [[1, 2, 3, 4, 5], [1], [1, 2, 3, 4, 5], [1]]);
    for (const [page, subscriptionId] of [[first!, firstId], [last!, lastId], [replacement, replacementId]] as const) {
      assert.deepEqual(
        await page.send('send', { type: 'companions-request', kind: 'unwatch', subscriptionId }),
        { ok: true, data: { stopped: true } },
      );
    }
  } finally {
    t.mock.timers.reset();
  }
});

for (const message of ['fixture delivery failure', 'PLUGIN_PAGE_UNAVAILABLE: fixture detail']) {
  test(`companion delivery still reports other failures and keeps the subscription: ${message}`, async t => {
    let failing = false;
    const f = await createQueryRuntimeFixture(t, {
      plugins: companionWatcherPlugins().slice(0, 1),
      createSandbox(ports) {
        const sandbox = createHeadlessPluginSandbox(ports);
        return {
          ...sandbox,
          acceptGatewayDelivery(id, payload) {
            if (failing) throw new Error(message);
            return sandbox.acceptGatewayDelivery(id, payload);
          },
        };
      },
    });
    const page = f.pages.get('watch-first')!;
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
    try {
      const subscriptionId = await watchCompanions(page);
      failing = true;
      assert.throws(() => { t.mock.timers.tick(2000); advanceCompanionHeartbeat(t); }, { message });
      assert.deepEqual([...f.sandbox.companionPushes], []);
      failing = false;
      advanceCompanionHeartbeat(t);
      assert.ok(f.sandbox.companionPushes.length > 0);
      assert.ok(f.sandbox.companionPushes.every(push => push.subscriptionId === subscriptionId));
      assert.deepEqual(
        await page.send('send', { type: 'companions-request', kind: 'unwatch', subscriptionId }),
        { ok: true, data: { stopped: true } },
      );
    } finally {
      t.mock.timers.reset();
    }
  });
}

test('targets-request serves capabilities, list, resolve, get and enforces permission before send/cancel without a bound queue', async t => {
  const f = await createQueryRuntimeFixture(t, {
    plugins: [
      {
        id: 'target-full',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'target-full', name: 'Target Full',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { tasks: true, targets: true },
        },
      },
      {
        id: 'target-tasks-only',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'target-tasks-only', name: 'Tasks Only',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { tasks: true },
        },
      },
    ],
  });

  const projectDir = path.join(f.profile, 'repo-demo');
  await fs.mkdir(projectDir, { recursive: true });
  f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(projectDir, 8000);
  f.db.prepare('INSERT INTO project_aliases (project_key, alias, updated_at) VALUES (?, ?, 8000)').run(`local:${projectDir}`, 'Demo Alias');
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, working_dir, workspace_kind, source, status, created_at, updated_at)
    VALUES
      ('sess-task-1', 'cc', 'Demo Task', ?, 'project', 'user', 'active', 1000, 7000),
      ('sess-bot-1', 'cc', 'Bot Canonical', NULL, 'project', 'bot', 'active', 1000, 6000)
  `).run(projectDir);
  f.db.prepare("INSERT INTO bot_profiles (id, display_name, description, status, created_at, updated_at) VALUES ('bot-1', 'Bot One', 'Helper', 'active', 1000, 6000)").run();
  f.db.prepare("INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES ('bsl-1', 'bot-1', 'sess-bot-1', 'canonical', 1000)").run();
  const fullStorageId = installedGhostStoragePart(f.installed.get('target-full')!);
  const targetStore = createPluginTargetStore(f.dbClient, () => {});
  await targetStore.reserve({
    id: 'plugin-target:exec-1',
    pluginId: fullStorageId,
    requestKey: 'req-done-1',
    hash: 'v2:abc',
    taskId: 'sess-task-1',
    target: { kind: 'task', id: 'sess-task-1' },
    approvalRevision: 'rev-1',
    status: 'accepted',
    delivery: 'queue',
  });
  await targetStore.settle('plugin-target:exec-1', 'sess-task-1', {
    instanceId: 'inst-1',
    generation: 1,
    outcome: 'completed',
    outputMessageId: 'msg-9',
  });

  const fullPage = f.pages.get('target-full')!;
  const tasksOnlyPage = f.pages.get('target-tasks-only')!;

  const caps = await fullPage.send('send', { type: 'targets-request', kind: 'capabilities' }) as {
    ok: boolean;
    data: { remoteRoutes: boolean; delegation: { execution: boolean; receiptQuery: boolean; settled: boolean } };
  };
  assert.equal(caps.ok, true);
  assert.equal(caps.data.remoteRoutes, false);
  assert.equal(caps.data.delegation.execution, false);
  assert.equal(caps.data.delegation.receiptQuery, true);

  const projects = await fullPage.send('send', { type: 'targets-request', kind: 'list', targetKind: 'project' }) as {
    ok: boolean;
    data: { targets: Array<{ id: string; label: string; alias?: string }> };
  };
  assert.equal(projects.ok, true);
  assert.equal(projects.data.targets.length, 1);
  assert.equal(projects.data.targets[0]!.id, projectDir);
  assert.equal(projects.data.targets[0]!.label, 'Demo Alias');

  const resolvedBot = await fullPage.send('send', { type: 'targets-request', kind: 'resolve', session: 'sess-bot-1' }) as {
    ok: boolean;
    data: { kind: string; id: string; label: string };
  };
  assert.equal(resolvedBot.ok, true);
  assert.deepEqual({ kind: resolvedBot.data.kind, id: resolvedBot.data.id, label: resolvedBot.data.label }, {
    kind: 'bot', id: 'bot-1', label: 'Bot One',
  });

  const resolvedTask = await fullPage.send('send', { type: 'targets-request', kind: 'resolve', target: { kind: 'task', id: 'sess-task-1' } }) as {
    ok: boolean;
    data: { kind: string; id: string };
  };
  assert.equal(resolvedTask.ok, true);
  assert.equal(resolvedTask.data.id, 'sess-task-1');

  const receiptFound = await fullPage.send('send', { type: 'targets-request', kind: 'get', requestKey: 'req-done-1' }) as {
    ok: boolean;
    data: { found: boolean; executionId: string; settled: boolean; result: { outcome: string } };
  };
  assert.equal(receiptFound.ok, true);
  assert.equal(receiptFound.data.found, true);
  assert.equal(receiptFound.data.executionId, 'plugin-target:exec-1');
  assert.equal(receiptFound.data.settled, true);
  assert.equal(receiptFound.data.result.outcome, 'completed');
  assert.equal('worktreeBaseStaleReason' in receiptFound.data, false);

  await targetStore.reserve({
    id: 'plugin-target:worktree', pluginId: fullStorageId, requestKey: 'req-worktree', hash: 'v2:worktree',
    taskId: 'sess-task-1', target: { kind: 'project', id: projectDir }, status: 'pending',
  });
  await targetStore.accept('plugin-target:worktree', 'queue', 'not-on-remote');
  const worktreeReceipt = await fullPage.send('send', { type: 'targets-request', kind: 'get', requestKey: 'req-worktree' });
  assert.deepEqual(worktreeReceipt, {
    ok: true,
    data: {
      found: true, executionId: 'plugin-target:worktree', requestKey: 'req-worktree',
      target: { kind: 'project', id: projectDir }, taskId: 'sess-task-1', status: 'accepted',
      delivery: 'queue', settled: false, worktreeBaseStaleReason: 'not-on-remote',
    },
  });

  assert.deepEqual(
    await fullPage.send('send', { type: 'targets-request', kind: 'get', requestKey: 'req-missing' }),
    { ok: true, data: { found: false } },
  );

  const deniedSend = await tasksOnlyPage.send('send', {
    type: 'targets-request', kind: 'send', requestKey: 'k1',
    target: { kind: 'bot', id: 'bot-1' }, text: 'hi', delegation: { task: 'sub' },
  }) as { ok: boolean; error: { code: string } };
  assert.equal(deniedSend.ok, false);
  assert.equal(deniedSend.error.code, 'PERMISSION_DENIED');

  const unsupportedSend = await fullPage.send('send', {
    type: 'targets-request', kind: 'send', requestKey: 'k1',
    target: { kind: 'task', id: 'sess-task-1' }, text: 'hi',
  }) as { ok: boolean; error: { code: string } };
  assert.equal(unsupportedSend.ok, false);
  assert.equal(unsupportedSend.error.code, 'HOST_NOT_READY');
  const unboundProject = await fullPage.send('send', {
    type: 'targets-request', kind: 'send', requestKey: 'k2', target: { kind: 'project', id: projectDir }, text: 'hi',
    route: { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'medium', fastMode: false },
  }) as { ok: boolean; error: { code: string } };
  assert.equal(unboundProject.error.code, 'HOST_NOT_READY');

  await assert.rejects(
    fullPage.send('send', {
      type: 'targets-request', kind: 'capabilities',
      mobilePageId: '00000000-0000-4000-8000-000000000002',
    }),
    /UNSUPPORTED_CAPABILITY/,
  );
  assertSlowFsObserved(t);
});

type TaskTitle = (sessionId: string, text: string, agentKind: unknown) => void;
type CapabilityPrompt = (id: string, facts: GhostInstallConsentFacts, isCurrent: () => boolean) => Promise<HostPluginCapabilityAnswer>;

async function boundTargetQueue(t: TestContext, extra: {
  taskTitle?: TaskTitle; delegation?: true | 'unapproved'; companions?: string[];
  approve?: { tasks?: true; targets?: true; observe?: true; companions?: true }; capabilityPrompt?: CapabilityPrompt;
  extraPlugins?: Array<{ id: string; manifest: Record<string, unknown> }>;
  worktrees?: (lifecycle: HostWorktreeLifecycle) => HostWorktreeLifecycle;
} = {}) {
  const maker = createFakeMaker();
  const { catalog, views } = localTaskCatalog();
  const previous = getActiveCatalog();
  setActiveCatalog(catalog);
  t.after(() => setActiveCatalog(previous));
  const state = {
    writable: true, generation: 1, onInsert: undefined as (() => void) | undefined, onReceiptRead: undefined as (() => void) | undefined,
  };
  let held: { profileHoldGeneration(): number; isHeldForDesktop(): boolean } | undefined;
  const taskWriteAdmission: HostTaskWriteAdmissionDeps = {
    readOwnerStamp: () => ({ dataOwnerId: LOCAL_DATA_OWNER_ID, ownerGeneration: state.generation }),
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => held?.profileHoldGeneration() ?? 0,
    assertWritable() { if (held?.isHeldForDesktop() || !state.writable) throw new Error('held'); },
  };
  const f = await createQueryRuntimeFixture(t, {
    ...(extra.extraPlugins ? { extraPlugins: extra.extraPlugins } : {}),
    maker,
    onStatement(sql) {
      if (state.onReceiptRead && /^select .+ from "plugin_task_requests" where .+"plugin_task_requests"\."id" = /i.test(sql)) {
        const read = state.onReceiptRead;
        state.onReceiptRead = undefined;
        read();
        return;
      }
      if (!state.onInsert || !/^insert into "plugin_task_requests"/i.test(sql)) return;
      const fire = state.onInsert;
      state.onInsert = undefined;
      fire();
    },
    assertWritable() { if (!state.writable) throw new Error('revoked'); },
    modelRouteSources: () => ({ localAgents: () => ['claude-code'], localViews: async () => views }),
    ...(extra.delegation ? { delegation: extra.delegation } : {}),
    ...(extra.approve ? { approve: extra.approve } : {}),
    ...(extra.capabilityPrompt ? { capabilityPrompt: extra.capabilityPrompt } : {}),
  });
  const getOwner = getCurrentDbClientSnapshot;
  const storage = new OwnerSessionStorage({ db: () => f.dbClient });
  Object.assign(maker, { getSessionMeta: (id: string) => storage.get(id) });
  const hub = { publish() {} };
  const queue = createInputQueue({
    createAttachments: ({ assertCurrent }: { assertCurrent(): void }) => createHostAttachments({ getOwner, assertCurrent }),
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    getPersistedClientIds: getPersistedInputClientIds,
    async admitLocalRoute() {},
    getMaker: () => maker,
    getOwner,
    hub,
    statDirectory: (dir: string) => fs.stat(dir),
    readSession: createHostSessionReader(botId => extra.companions?.includes(botId) === true),
    persistMessage: createHostMessageStore({ getOwner, publish: hub.publish }),
    sent() {},
  });
  held = { profileHoldGeneration: () => queue.profileHoldGeneration(), isHeldForDesktop: () => queue.isHeldForDesktop() };
  setSessionOpeningModelAdmission(async body => body);
  const admission = await exclusiveTaskProfile(f.profile);
  f.cleanup.after(admission.release);
  f.cleanup.after(() => queue.dispose());
  const title = extra.taskTitle;
  const worktrees = extra.worktrees?.(createHostWorktreeLifecycle(f.profile));
  const bind = () => bindPluginTaskCreation({
    profileDir: f.profile, admission, inputQueue: queue,
    ...(worktrees ? { getWorktreeLifecycle: () => worktrees } : {}),
    ...(title ? { agentGraph: { maker } as never, hostAutoTitle: { schedulePluginTaskTitle: title } as never } : {}),
    taskWriteAdmission,
  }, { current: () => true, plugins: () => f.runtime, sessionCreated() {} });
  bind();
  const page = f.pages.get('query-full')!;
  const route = { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'medium', fastMode: false };
  const created = await page.send('send', {
    type: 'tasks-request', kind: 'create', title: 'Target', requestKey: 'target-task', route,
  }) as { ok: boolean; data: { taskId: string } };
  assert.equal(created.ok, true, JSON.stringify(created));
  type Reply = { ok: boolean; data: Record<string, unknown> & { result?: Record<string, unknown> }; error?: { code: string } };
  return {
    ...f, maker, queue, state, route, taskWriteAdmission, bind, worktrees, taskId: created.data.taskId,
    call: (body: object) => page.send('send', { type: 'targets-request', ...body }) as Promise<Reply>,
    receipts: () => f.db.prepare("SELECT count(*) AS n FROM plugin_task_requests WHERE operation = 'target'").get() as { n: number },
  };
}

test('targets-request queues and steers into a local task once, withdraws on cancel and settles each receipt with its turn', async t => {
  const f = await boundTargetQueue(t);
  const target = { kind: 'task', id: f.taskId };
  const send = (requestKey: string, text: string, extra: object = {}) =>
    f.call({ kind: 'send', requestKey, target, text, ...extra });
  const get = async (requestKey: string) => (await f.call({ kind: 'get', requestKey })).data;

  for (const [extra, code] of [
    [{ target: { kind: 'project', id: f.profile } }, 'UNSUPPORTED_CAPABILITY'],
    [{ invocationId: 'invocation-1' }, 'UNSUPPORTED_CAPABILITY'], [{ delegation: { task: 'scope' } }, 'UNSUPPORTED_CAPABILITY'],
    [{ route: f.route }, 'INVALID_PARAMS'], [{ permissionMode: 'ask' }, 'INVALID_PARAMS'], [{ autoTitle: true }, 'INVALID_PARAMS'],
    [{ useWorktree: true }, 'INVALID_PARAMS'], [{ baseRef: 'main' }, 'INVALID_PARAMS'],
  ] as const) {
    const refused = await send('refused', 'Nope', extra);
    assert.equal(refused.error?.code, code, JSON.stringify(extra));
  }
  f.db.prepare(`INSERT INTO sessions (id, agent_kind, title, source, status, created_at, updated_at)
    VALUES ('sess-plugin-page', 'cc', 'Plugin page', 'plugin-page', 'active', 1000, 1000)`).run();
  const page = await f.call({ kind: 'send', requestKey: 'page', target: { kind: 'task', id: 'sess-plugin-page' }, text: 'Nope' });
  assert.equal(page.error?.code, 'UNSUPPORTED_CAPABILITY');
  f.state.writable = false;
  assert.equal((await send('read-only', 'Nope')).error?.code, 'PERMISSION_DENIED');
  f.state.writable = true;
  assert.deepEqual(f.receipts(), { n: 1 });

  for (const [index, cut] of [
    () => { f.state.writable = false; }, () => { f.state.generation++; }, () => { f.queue.holdForDesktop(HOLD_MESSAGE); },
  ].entries()) {
    f.state.onInsert = cut;
    const lost = await send(`lost-${index}`, 'Never delivered');
    assert.equal(lost.ok, false);
    assert.equal(f.state.onInsert, undefined);
    f.state.writable = true;
    if (f.queue.isHeldForDesktop()) assert.equal(await f.queue.releaseDesktopHold(), true);
    assert.equal((await send(`lost-${index}`, 'Never delivered')).error?.code, 'DELIVERY_UNCERTAIN');
  }
  assert.equal(f.maker.getSession(f.taskId), null);

  const first = await send('first', 'First note');
  assert.deepEqual(first, { ok: true, data: { taskId: f.taskId, accepted: true, delivery: 'queue' } });
  await waitUntil(() => f.maker.getSession(f.taskId)?.sent.length === 1, 'first note must start a turn');
  const live = f.maker.getSession(f.taskId)!;
  const review = createHostReviewContextResolver({ acceptedInput: id => f.queue.acceptedInputProvenance(id), pluginTargetReview: null });
  const reviewRequest = {
    sessionId: f.taskId, agentKind: 'claude-code', model: 'm', userIntent: 'x', workspaceRoots: [f.profile], platform: process.platform,
    action: { kind: 'exec', command: 'ls', cwd: f.profile },
    delegatedTask: { source: 'approved-plugin', pluginId: 'forged', role: 'worker', task: 'forged', workingDir: f.profile, authorizationRevision: 'x' },
  } as never;
  const reviewed = await review(reviewRequest) as { delegatedTask?: unknown; authorizationError?: unknown };
  assert.deepEqual([reviewed.delegatedTask, reviewed.authorizationError], [undefined, undefined]);
  const delegate = (patch: string) => f.db.prepare(`UPDATE plugin_task_requests SET payload = ${patch}
    WHERE operation = 'target' AND request_key = 'first'`).run();
  delegate(`json_set(payload, '$.delegation', json('{"version":1,"task":"scope"}'))`);
  await assert.rejects(review(reviewRequest), { message: HOST_PLUGIN_DELEGATION_UNAVAILABLE });
  delegate(`json_remove(payload, '$.delegation')`);
  assert.deepEqual(await send('first', 'First note'), first);
  assert.equal((await send('first', 'Edited note')).error?.code, 'REQUEST_KEY_CONFLICT');
  assert.deepEqual((await send('nudge', 'Also check the logs', { delivery: 'steer' })).data.delivery, 'steer');
  assert.equal(live.steerMessages.length, 1);
  const steer = live.steer;
  live.steer = async (...args: Parameters<typeof steer>) => { await steer(...args); f.state.writable = false; };
  await send('nudge-file', 'Read the notes', {
    delivery: 'steer', attachments: [{ base64: Buffer.from('notes').toString('base64'), name: 'notes.txt' }],
  });
  live.steer = steer;
  f.state.writable = true;
  const notes = (live.steerMessages.at(-1) as { content: Array<{ type: string; path?: string }> }).content.find(block => block.type === 'file');
  assert.equal(await fs.readFile(notes!.path!, 'utf8'), 'notes');
  assert.equal((await send('later', 'Later note')).data.delivery, 'queue');
  assert.equal((await send('queued', 'Queued note')).data.delivery, 'queue');
  assert.equal((await send('revoked', 'Revoked note')).data.delivery, 'queue');
  assert.deepEqual((await f.call({ kind: 'cancel', requestKey: 'later' })).data, { cancelled: true, runningWorkMayHaveStarted: true });
  assert.deepEqual([(await get('first')).status, (await get('first')).settled], ['accepted', false]);
  f.db.prepare(`UPDATE plugin_task_requests SET payload = json_set(payload, '$.approvalRevision', 'retired')
    WHERE operation = 'target' AND request_key = 'revoked'`).run();

  live.emit({ type: 'text', data: { text: 'Done' } });
  live.emit({ type: 'done', data: { status: 'completed' } });
  await waitUntil(async () => (await get('first')).settled === true, 'first turn must settle');
  const settled = await get('first');
  const steered = await get('nudge');
  assert.equal(settled.result?.outcome, 'completed');
  assert.ok(settled.result?.outputMessageId);
  assert.deepEqual(steered.result, settled.result);
  await waitUntil(() => live.sent.length === 4, 'a queued note must start its own turn after the request ended');
  live.emit({ type: 'done', data: { status: 'completed' } });
  await waitUntil(async () => (await get('queued')).settled === true
    && (await f.queue.getProjection(f.taskId)).error === 'Plugin target delivery is no longer authorized',
  'the queued note settles with its own turn and the revoked note stops before the agent');
  assert.notDeepEqual((await get('queued')).result, settled.result);
  assert.equal((await get('revoked')).settled, false);
  assert.deepEqual([(await get('later')).status, (await get('later')).settled], ['cancelled', true]);
  const delivered = JSON.stringify(live.sent);
  assert.ok(['First note', 'Also check the logs', 'Queued note'].every(text => delivered.includes(text)), delivered);
  assert.equal(['Later note', 'Revoked note', 'Never delivered'].some(text => delivered.includes(text)), false);
  assertSlowFsObserved(t);
});

test('targets-request keeps an accepted queued note behind a real profile hold or owner boundary and never delivers it twice after recovery', async t => {
  t.after(() => commitVolatileAppSession('local', null, true));
  for (const mode of ['hold', 'switch', 'stop'] as const) for (const at of ['queued', 'accepting', 'dispatching'] as const) {
    const cut = `${mode}@${at}`;
    const f = await boundTargetQueue(t);
    const target = { kind: 'task', id: f.taskId };
    const send = (requestKey: string, text: string) => f.call({ kind: 'send', requestKey, target, text });
    const outcome = (requestKey: string) => (JSON.parse((f.db.prepare(`SELECT payload FROM plugin_task_requests
      WHERE operation = 'target' AND request_key = ?`).get(requestKey) as { payload: string }).payload) as { terminal?: { outcome: string } })
      .terminal?.outcome;
    let phase = 'before';
    const delivered: Array<{ phase: string; text: string | undefined }> = [];
    f.maker.onSent((id: string) => { delivered.push({ phase, text: f.maker.getSession(id)?.sent.at(-1)?.split('\n\n').at(-1) }); });
    const olds = () => delivered.filter(entry => entry.text === 'Old note').map(entry => entry.phase);
    assert.equal((await send('first', 'First note')).ok, true, cut);
    await waitUntil(() => delivered.length === 1, `${cut}: the first note must start a turn`);
    const live = f.maker.getSession(f.taskId)!;
    assert.equal((await send('old', 'Old note')).data.delivery, 'queue', cut);
    let fired = 0;
    const handover = () => {
      fired++;
      if (mode === 'hold') {
        phase = 'held';
        f.queue.holdForDesktop(HOLD_MESSAGE);
        f.runtime.pauseForDesktop(HOLD_MESSAGE);
        return;
      }
      phase = 'stopping';
      f.queue.beginStop();
      if (mode === 'stop') return;
      phase = 'new-owner';
      commitVolatileAppSession('cloud', 'next-owner');
      f.state.generation++;
    };
    if (at === 'queued') handover();
    if (at === 'accepting') f.state.onReceiptRead = handover;
    if (at === 'dispatching') {
      const dispatch = live.send;
      live.send = (...[text, opts]: Parameters<typeof dispatch>) => dispatch(text, { ...opts as object, onDispatching() {
        handover();
        (opts as { onDispatching?: () => void } | undefined)?.onDispatching?.();
      } });
    }
    live.emit({ type: 'done', data: { status: 'completed' } });
    await waitUntil(() => fired === 1, `${cut}: the handover must land at its cut`);
    if (mode === 'hold') {
      await waitUntil(async () => at === 'dispatching' ? olds().length === 1 : at === 'queued' ? !f.queue.isTurnRunning(f.taskId)
        : (await f.queue.getProjection(f.taskId)).error === 'Plugin target delivery is no longer authorized', `${cut}: the cut must resolve under the hold`);
      const busy = f.maker.getSession(f.taskId);
      if (busy?.running) busy.emit({ type: 'done', data: { status: 'completed' } });
      await waitUntil(() => !f.queue.isTurnRunning(f.taskId), `${cut}: the held task must go idle`);
      assert.equal(await f.queue.releaseDesktopHold(), true, cut);
      assert.equal(await f.runtime.resumeAfterDesktop(), true, cut);
      phase = 'released';
    } else {
      await f.runtime.close();
      await f.queue.dispose();
      if (mode === 'stop') {
        phase = 'new-owner';
        commitVolatileAppSession('cloud', 'next-owner');
        f.state.generation++;
      }
    }
    const restored = (await f.queue.getProjection(f.taskId)).pendingQueue.length;
    assert.ok(restored + olds().length <= 1 && (at !== 'queued' || restored === 1), `${cut}: ${restored} restored after ${olds()}`);
    await f.queue.resume(f.taskId);
    if (mode === 'hold' && at === 'queued') {
      await waitUntil(() => olds().length === 1, `${cut}: the restored note must run after the hold`);
      f.maker.getSession(f.taskId)!.emit({ type: 'done', data: { status: 'completed' } });
      await waitUntil(() => outcome('old') === 'completed', `${cut}: the restored note must settle with its own turn`);
    }
    await waitUntil(async () => (await f.queue.getProjection(f.taskId)).pendingQueue.length === 0, `${cut}: nothing may stay queued`);
    await f.queue.dispose();
    const allowed = mode === 'hold' ? (at === 'dispatching' ? 'held' : 'released') : mode === 'stop' && at !== 'queued' ? 'stopping' : 'never';
    assert.ok(olds().length <= 1 && olds().every(seen => seen === allowed), `${cut}: ${olds()}`);
    if (mode === 'hold' && at !== 'accepting') assert.deepEqual(olds(), [allowed], cut);
    if (mode === 'hold' && at === 'accepting') assert.deepEqual([olds(), outcome('old')], [[], 'failed'], cut);
    assert.deepEqual([fired, delivered[0], f.receipts()], [1, { phase: 'before', text: 'First note' }, { n: 2 }], cut);
  }
  assertSlowFsObserved(t);
});

test('targets-request settles a note cut by a same-owner hold at acceptance as failed after resume and never redelivers it', async t => {
  t.after(() => commitVolatileAppSession('local', null, true));
  for (const owner of ['same', 'next', 'revoked'] as const) {
    const f = await boundTargetQueue(t);
    let page = f.pages.get('query-full')!;
    const target = { kind: 'task', id: f.taskId };
    const call = (body: object) => page.send('send', { type: 'targets-request', ...body }) as Promise<{ ok: boolean; data: any }>;
    const sent: Array<string | undefined> = [];
    f.maker.onSent((id: string) => { sent.push(f.maker.getSession(id)?.sent.at(-1)); });
    const delivered = () => sent.map((text, index) => {
      assert.ok(text, `${owner}: send ${index} must carry text`);
      const note = text.split('\n\n').at(-1);
      assert.ok(note, `${owner}: send ${index} must end with a note`);
      return note;
    });
    const terminal = () => (JSON.parse((f.db.prepare(`SELECT payload FROM plugin_task_requests
      WHERE operation = 'target' AND request_key = 'old'`).get() as { payload: string }).payload) as { terminal?: object }).terminal;
    assert.equal((await call({ kind: 'send', requestKey: 'first', target, text: 'First note' })).ok, true, owner);
    await waitUntil(() => sent.length === 1, `${owner}: the first note must start a turn`);
    const live = f.maker.getSession(f.taskId)!;
    assert.equal((await call({ kind: 'send', requestKey: 'old', target, text: 'Old note' })).data.delivery, 'queue', owner);
    const hold = () => {
      f.queue.holdForDesktop(HOLD_MESSAGE);
      f.runtime.pauseForDesktop(HOLD_MESSAGE);
    };
    f.state.onReceiptRead = owner === 'revoked' ? () => {
      f.db.prepare(`UPDATE plugin_task_requests SET payload = json_set(payload, '$.approvalRevision', 'retired')
        WHERE operation = 'target' AND request_key = 'old'`).run();
    } : hold;
    live.emit({ type: 'done', data: { status: 'completed' } });
    await waitUntil(async () => (await f.queue.getProjection(f.taskId)).error === 'Plugin target delivery is no longer authorized',
      `${owner}: the cut must stop the acceptance`);
    const cut = { instanceId: live.instanceId, generation: live.generation, outcome: 'failed' };
    await waitUntil(() => !f.queue.isTurnRunning(f.taskId), `${owner}: the held task must go idle`);
    assert.equal(terminal(), undefined, owner);
    if (owner === 'revoked') {
      hold();
      assert.equal(await f.queue.releaseDesktopHold(), true, owner);
      assert.equal(await f.runtime.resumeAfterDesktop(), true, owner);
      for (let i = 0; i < 200; i++) await new Promise(resolve => setImmediate(resolve));
      await f.queue.dispose();
      assert.deepEqual([terminal(), delivered()], [undefined, ['First note']], owner);
      continue;
    }
    if (owner === 'next') {
      commitVolatileAppSession('cloud', 'next-owner');
      f.state.generation++;
      await f.queue.releaseDesktopHold().catch(() => false);
      await f.runtime.resumeAfterDesktop().catch(() => false);
      for (let i = 0; i < 200; i++) await new Promise(resolve => setImmediate(resolve));
      await f.runtime.close();
      await f.queue.dispose();
      assert.deepEqual([terminal(), delivered()], [undefined, ['First note']], owner);
      commitVolatileAppSession('local', null, true);
      continue;
    }
    assert.equal(await f.queue.releaseDesktopHold(), true);
    const restarted = f.sandbox.waitForPage(f.sandbox.pages.length + 1);
    assert.equal(await f.runtime.resumeAfterDesktop(), true);
    page = await restarted;
    await waitUntil(() => terminal() !== undefined, 'the resumed owner must settle the cut note');
    assert.deepEqual(terminal(), cut);
    const read = (await call({ kind: 'get', requestKey: 'old' })).data;
    assert.deepEqual([read.status, read.settled, read.result], ['accepted', true, cut]);
    assert.equal((await call({ kind: 'send', requestKey: 'old', target, text: 'Old note' })).data.accepted, true);
    await f.queue.resume(f.taskId);
    assert.deepEqual(delivered(), ['First note']);
    assert.equal((await call({ kind: 'send', requestKey: 'old-again', target, text: 'Old note' })).data.delivery, 'queue');
    await waitUntil(() => sent.length === 2, 'a new request key must deliver the note');
    f.maker.getSession(f.taskId)!.emit({ type: 'done', data: { status: 'completed' } });
    await waitUntil(() => !f.queue.isTurnRunning(f.taskId), 'the new note must finish');
    await f.queue.dispose();
    assert.deepEqual([delivered(), terminal()], [['First note', 'Old note'], cut]);
  }
  assertSlowFsObserved(t);
});

async function heldCutDelivery(t: TestContext) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-held-cut-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  const receipt = (): PluginTargetReceipt => ({
    id: 'plugin-target:cut', pluginId: 'query-full', requestKey: 'old', hash: 'v2:cut', taskId: 'task',
    target: { kind: 'task', id: 'task' }, approvalRevision: 'approved', status: 'accepted', delivery: 'queue',
  });
  const receipts = { old: receipt(), next: receipt() };
  const hooks: { read?: () => void; settle?: () => void } = {};
  const fire = (name: keyof typeof hooks) => {
    const hook = hooks[name];
    hooks[name] = undefined;
    hook?.();
  };
  let owner: keyof typeof receipts = 'old';
  const unused = () => assert.fail('a hold cut must not reach this port');
  const delivery = createHostPluginTargetDelivery({
    store(guard) {
      guard();
      const row = receipts[owner];
      const read = async () => {
        fire('read');
        guard();
        return row;
      };
      return {
        get: read, getById: read, reserve: unused, cancel: unused, accept: unused,
        async settle(id, taskId, terminal) {
          await Promise.resolve();
          fire('settle');
          guard();
          if (row.id === id && row.taskId === taskId) row.terminal ??= terminal;
        },
      };
    },
    approvalRevision: () => 'approved',
    candidates: async () => [{ id: 'task', label: 'Task', detail: '' }],
    session: async () => 'task',
    targetForSession: unused, acceptsInput: unused, pluginName: unused, admit: unused,
    queue: () => null,
  });
  const execution = { instanceId: 'cut-instance', generation: 3 };
  return {
    delivery, receipts, hooks, cut: { ...execution, outcome: 'failed' },
    switchOwner() {
      delivery.reset();
      owner = 'next';
    },
    async accept() {
      await assert.rejects(delivery.accepted('task', { clientId: 'plugin-target:cut' } as never, execution), { code: 'PERMISSION_DENIED' });
    },
    async holdAndResume() {
      delivery.hold();
      delivery.resume();
      await delivery.flush();
    },
    get: () => delivery.handle('query-full', { kind: 'get', requestKey: 'old' }, () => {}, () => true) as Promise<{ settled: boolean; result?: object }>,
  };
}

test('targets-request never carries a hold cut across an owner boundary into the next owner receipt', async t => {
  for (const at of ['acceptance', 'held', 'settling'] as const) await t.test(at, async t => {
    const f = await heldCutDelivery(t);
    f.hooks.read = at === 'acceptance' ? f.switchOwner : f.delivery.hold;
    await f.accept();
    if (at === 'held') f.switchOwner();
    if (at === 'settling') {
      f.hooks.settle = f.switchOwner;
      f.delivery.resume();
      await f.delivery.flush();
    }
    await f.holdAndResume();
    assert.deepEqual([f.receipts.old.terminal, f.receipts.next.terminal, f.hooks.settle], [undefined, undefined, undefined]);
    assert.equal((await f.get()).settled, false);
  });
});

test('targets-request settles a hold cut on the next resume when the first terminal write fails', async t => {
  for (const failure of ['storage', 'new hold'] as const) await t.test(failure, async t => {
    const f = await heldCutDelivery(t);
    f.hooks.read = f.delivery.hold;
    await f.accept();
    let failed = 0;
    f.hooks.settle = () => {
      failed++;
      if (failure === 'new hold') f.delivery.hold();
      else throw Object.assign(new Error('synthetic write failure'), { code: 'SQLITE_BUSY' });
    };
    f.delivery.resume();
    await f.delivery.flush();
    assert.deepEqual([failed, (await f.get()).settled], [1, false]);
    await f.holdAndResume();
    const read = await f.get();
    assert.deepEqual([read.settled, read.result, f.receipts.next.terminal], [true, f.cut, undefined]);
  });
});

test('targets-request records a steered note against the turn it actually joined', async t => {
  const f = await boundTargetQueue(t);
  const target = { kind: 'task', id: f.taskId };
  const send = (requestKey: string, text: string) => f.call({ kind: 'send', requestKey, target, text });
  assert.equal((await send('first', 'First note')).data.delivery, 'queue');
  await waitUntil(() => f.maker.getSession(f.taskId)?.sent.length === 1, 'first note must start a turn');
  const live = f.maker.getSession(f.taskId)!;
  assert.equal((await send('second', 'Second note')).data.delivery, 'queue');
  let validations = 0;
  const joined: unknown[] = [];
  const delivery = await f.queue.pluginTaskQueue().enqueueTarget(f.taskId, 'plugin-target:joined', 'Joined note',
    { pluginId: 'query-full' }, 'steer', async () => {
      if (++validations !== 2) return;
      live.emit({ type: 'done', data: { status: 'completed' } });
      await waitUntil(() => live.sent.length === 2 && live.running, 'the second note must start the next turn');
    }, { files: [], assertPending() {}, onQueueAcceptanceStarted() {}, onSteerAccepted(execution: unknown) { joined.push(execution); } });
  assert.equal(delivery, 'steer');
  assert.deepEqual(joined, [{ instanceId: live.instanceId, generation: live.generation }]);
  assert.equal(live.generation, 2);
  assert.equal(live.steerMessages.length, 1);
  assert.match((live.steerMessages[0] as { content: string }).content, /Joined note$/);
});

test('targets-request settles a steered note whose turn ends before the steer finishes persisting', async t => {
  const f = await boundTargetQueue(t);
  const target = { kind: 'task', id: f.taskId };
  const send = (requestKey: string, text: string, extra: object = {}) =>
    f.call({ kind: 'send', requestKey, target, text, ...extra });
  const terminal = (requestKey: string) => (f.db.prepare(`SELECT json_extract(payload, '$.terminal') AS terminal
    FROM plugin_task_requests WHERE operation = 'target' AND request_key = ?`).get(requestKey) as { terminal: string | null }).terminal;
  assert.equal((await send('first', 'First note')).data.delivery, 'queue');
  await waitUntil(() => f.maker.getSession(f.taskId)?.sent.length === 1, 'first note must start a turn');
  const live = f.maker.getSession(f.taskId)!;
  const steer = live.steer;
  live.steer = async (...args: Parameters<typeof steer>) => {
    await steer(...args);
    live.emit({ type: 'done', data: { status: 'completed' } });
    await waitUntil(() => terminal('first') !== null, 'the turn must settle before the steer returns');
  };
  assert.equal((await send('late', 'Late note', { delivery: 'steer' })).data.delivery, 'steer');
  live.steer = steer;
  assert.equal(live.steerMessages.length, 1);
  await waitUntil(async () => (await f.call({ kind: 'get', requestKey: 'late' })).data.settled === true,
    'the steered note must settle with the turn it joined');
  const late = (await f.call({ kind: 'get', requestKey: 'late' })).data;
  assert.deepEqual(late.result, JSON.parse(terminal('first')!));
  assert.deepEqual(late.result, { instanceId: live.instanceId, generation: 1, outcome: 'completed' });
});

test('targets-request delegates a scoped note to a bot only once Host review is attached and reviews it with that scope', async t => {
  const f = await boundTargetQueue(t, { delegation: true, companions: ['bot-d'] });
  const pluginId = installedGhostStoragePart(f.installed.get('query-full')!);
  const botSession = 'sess-bot-delegate';
  f.db.prepare(`INSERT INTO sessions (id, agent_kind, title, working_dir, workspace_kind, source, status, permission_mode,
    provider_id, model, effort, created_at, updated_at)
    VALUES (?, 'cc', 'Delegate', ?, 'project', 'bot', 'active', 'auto', 'xd', 'claude-sonnet-4-6', 'medium', 1000, 1000)`).run(botSession, f.profile);
  f.db.prepare(`INSERT INTO bot_profiles (id, display_name, description, status, created_at, updated_at)
    VALUES ('bot-d', 'Delegate', 'Helper', 'active', 1000, 1000)`).run();
  f.db.prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at)
    VALUES ('bsl-d', 'bot-d', ?, 'canonical', 1000)`).run(botSession);
  const target = { kind: 'bot', id: 'bot-d' };
  const scope = 'Write the requested report and return its file.';
  const send = (requestKey: string, extra: object = {}) =>
    f.call({ kind: 'send', requestKey, target, text: 'Write the report', delegation: { task: scope }, ...extra });
  const execution = async () => ((await f.call({ kind: 'capabilities' })).data.delegation as { execution: boolean }).execution;

  assert.equal(await execution(), false);
  assert.equal((await send('early')).error?.code, 'UNSUPPORTED_CAPABILITY');
  assert.deepEqual(f.receipts(), { n: 0 });

  const review = createHostReviewContextResolver({ acceptedInput: id => f.queue.acceptedInputProvenance(id) });
  assert.equal(await execution(), true);
  for (const [extra, code] of [
    [{ target: { kind: 'task', id: f.taskId } }, 'INVALID_PARAMS'], [{ delivery: 'steer' }, 'INVALID_PARAMS'],
    [{ delegation: { task: scope, role: 'lead' } }, 'INVALID_PARAMS'], [{ delegation: { task: ' ' } }, 'INVALID_PARAMS'],
    [{ invocationId: 'invocation-1' }, 'UNSUPPORTED_CAPABILITY'],
  ] as const) assert.equal((await send('refused', extra)).error?.code, code, JSON.stringify(extra));
  assert.deepEqual(f.receipts(), { n: 0 });

  writePluginTaskConfig(pluginId, { permissionMode: 'auto' });
  const sent = await send('delegate');
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const executionId = String(sent.data.executionId);
  assert.match(executionId, /^plugin-target:/);
  assert.deepEqual({ ...sent.data, executionId: undefined },
    { taskId: botSession, accepted: true, delivery: 'queue', executionId: undefined, requestKey: 'delegate', target });
  await waitUntil(() => f.maker.getSession(botSession)?.sent.length === 1, 'the delegated note must start the bot turn');
  await f.queue.drainHistory(botSession);
  const row = f.db.prepare('SELECT agent_meta AS meta FROM messages WHERE session_id = ? AND client_id = ?')
    .get(botSession, executionId) as { meta: string };
  const meta = JSON.parse(row.meta);
  assert.deepEqual([meta.autoReviewUserText, meta.sourcePlugin?.pluginId, meta.delivery],
    [{ kind: 'delegated-continuation' }, pluginId, 'turn']);
  assert.deepEqual(await send('delegate'), sent);
  assert.equal((await send('delegate', { text: 'Edited' })).error?.code, 'REQUEST_KEY_CONFLICT');

  const projection = await f.dbClient.tx('authorization.readProjection', { sessionId: botSession, leadId: botSession }) as { sessionIntent: unknown };
  const request = {
    sessionId: botSession, agentKind: 'claude-code', model: 'm', userIntent: projection.sessionIntent,
    workspaceRoots: [f.profile], platform: process.platform, action: { kind: 'exec', command: 'make report', cwd: f.profile },
  } as never;
  assert.equal(SUPPORTED_AUTO_REVIEW_PROJECTION_VERSION, AUTO_REVIEW_PROJECTION_VERSION);
  const reviewed = await review(request) as unknown as {
    authorizationError?: string; delegatedTask?: { authorizationRevision: string } & Record<string, unknown> };
  assert.equal((f.db.prepare('SELECT version FROM auto_review_projections WHERE session_id = ? AND lead_id = ?')
    .get(botSession, botSession) as { version: number }).version, AUTO_REVIEW_PROJECTION_VERSION);
  assert.equal(reviewed.authorizationError, undefined);
  const { authorizationRevision, ...delegatedTask } = reviewed.delegatedTask!;
  assert.deepEqual(delegatedTask, { source: 'approved-plugin', pluginId, role: 'coordinator', task: scope, workingDir: f.profile });
  assert.match(authorizationRevision, /^[0-9a-f]{64}$/);

  await f.runtime.close();
  await assert.rejects(review(request), { message: HOST_PLUGIN_DELEGATION_UNAVAILABLE });
  const later = createHostReviewContextResolver({ acceptedInput: id => f.queue.acceptedInputProvenance(id) });
  await assert.rejects(later(request), { message: HOST_PLUGIN_DELEGATION_UNAVAILABLE });
});

test('targets-request refuses a delegated note from a plugin whose delegation was never approved', async t => {
  const f = await boundTargetQueue(t, { delegation: 'unapproved', companions: ['bot-d'] });
  createHostReviewContextResolver({ acceptedInput: id => f.queue.acceptedInputProvenance(id) });
  const sent = await f.call({ kind: 'send', requestKey: 'unapproved', target: { kind: 'bot', id: 'bot-d' },
    text: 'Write the report', delegation: { task: 'Write the requested report.' } });
  assert.equal(sent.error?.code, 'PERMISSION_DENIED', JSON.stringify(sent));
  assert.deepEqual(f.receipts(), { n: 0 });
});

function capabilityPrompts() {
  const asked: Array<{ key: string; isCurrent(): boolean; answer(value: HostPluginCapabilityAnswer): void }> = [];
  const prompt: CapabilityPrompt = (_id, facts, isCurrent) => new Promise<HostPluginCapabilityAnswer>(answer => {
    asked.push({ key: facts.kind === 'update' ? facts.added.map(item => item.key).join(',') : facts.kind, isCurrent, answer });
  });
  return {
    asked,
    prompt,
    keys: () => asked.map(item => item.key),
    async next(count: number) {
      await waitUntil(() => asked.length >= count, `capability prompt ${count} must open`);
      return asked[count - 1]!;
    },
  };
}

function capabilityApprovals(f: { manager: { list(): InstalledGhost[] } }) {
  const ghost = f.manager.list().find(item => item.manifest.id === 'query-full')!;
  return [ghost.taskCapabilityApproved === true, ghost.targetCapabilityApproved === true, ghost.delegationCapabilityApproved === true];
}

function addDelegateBot(f: { db: Database.Database; profile: string }) {
  const botSession = 'sess-bot-delegate';
  f.db.prepare(`INSERT INTO sessions (id, agent_kind, title, working_dir, workspace_kind, source, status, permission_mode,
    provider_id, model, effort, created_at, updated_at)
    VALUES (?, 'cc', 'Delegate', ?, 'project', 'bot', 'active', 'auto', 'xd', 'claude-sonnet-4-6', 'medium', 1000, 1000)`).run(botSession, f.profile);
  f.db.prepare(`INSERT INTO bot_profiles (id, display_name, description, status, created_at, updated_at)
    VALUES ('bot-d', 'Delegate', 'Helper', 'active', 1000, 1000)`).run();
  f.db.prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at)
    VALUES ('bsl-d', 'bot-d', ?, 'canonical', 1000)`).run(botSession);
  return { botSession, target: { kind: 'bot', id: 'bot-d' } };
}

const DELEGATED_NOTE = { text: 'Write the report', delegation: { task: 'Write the requested report.' } };

test('targets-request asks targets then delegation on the first delegated note, delivers it once and asks nothing after', async t => {
  const prompts = capabilityPrompts();
  const f = await boundTargetQueue(t, {
    delegation: 'unapproved', companions: ['bot-d'], approve: { tasks: true, observe: true, companions: true }, capabilityPrompt: prompts.prompt,
  });
  const { botSession, target } = addDelegateBot(f);
  const send = (requestKey: string) => f.call({ kind: 'send', requestKey, target, ...DELEGATED_NOTE });
  const started = () => f.maker.getSession(botSession)?.sent.length ?? 0;

  assert.equal((await send('unsupported')).error?.code, 'PERMISSION_DENIED');
  assert.deepEqual([prompts.keys(), f.receipts()], [[], { n: 0 }]);
  createHostReviewContextResolver({ acceptedInput: id => f.queue.acceptedInputProvenance(id) });

  const first = send('first');
  const targets = await prompts.next(1);
  assert.equal(targets.key, 'agent:targets');
  targets.answer('granted');
  const delegation = await prompts.next(2);
  assert.equal(delegation.key, 'agent:delegation');
  assert.deepEqual([f.receipts(), started(), capabilityApprovals(f)], [{ n: 0 }, 0, [true, true, false]]);
  delegation.answer('granted');
  const sent = await first;
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.deepEqual([sent.data.taskId, sent.data.accepted, sent.data.delivery, sent.data.requestKey], [botSession, true, 'queue', 'first']);
  assert.deepEqual([f.receipts(), capabilityApprovals(f)], [{ n: 1 }, [true, true, true]]);
  await waitUntil(() => started() === 1, 'the first delegated note must start the bot turn');
  const meta = JSON.parse((f.db.prepare('SELECT agent_meta AS meta FROM messages WHERE session_id = ? AND client_id = ?')
    .get(botSession, String(sent.data.executionId)) as { meta: string }).meta);
  assert.deepEqual(meta.autoReviewUserText, { kind: 'delegated-continuation' });

  const again = await send('second');
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.deepEqual([prompts.asked.length, f.receipts()], [2, { n: 2 }]);
});

test('targets-request delivers nothing and keeps no receipt when a first delegation is withdrawn, loses write access or changes owner on the way', async t => {
  const prompts = capabilityPrompts();
  const f = await boundTargetQueue(t, {
    delegation: 'unapproved', companions: ['bot-d'], approve: { tasks: true, observe: true, companions: true }, capabilityPrompt: prompts.prompt,
  });
  const { botSession, target } = addDelegateBot(f);
  createHostReviewContextResolver({ acceptedInput: id => f.queue.acceptedInputProvenance(id) });
  type Asked = Awaited<ReturnType<typeof prompts.next>>;
  const refused = async (requestKey: string, steps: Array<(asked: Asked) => void>, pageGone?: RegExp) => {
    const sending = f.call({ kind: 'send', requestKey, target, ...DELEGATED_NOTE });
    for (const step of steps) step(await prompts.next(prompts.asked.length + 1));
    if (pageGone) await assert.rejects(sending, pageGone);
    else {
      const result = await sending;
      assert.equal(result.error?.code, 'PERMISSION_DENIED', `${requestKey}: ${JSON.stringify(result)}`);
    }
    assert.deepEqual([f.receipts(), f.maker.getSession(botSession)?.sent.length ?? 0], [{ n: 0 }, 0], requestKey);
  };

  await refused('withdrawn', [asked => asked.answer('withdrawn')]);
  assert.deepEqual([prompts.keys(), capabilityApprovals(f)], [['agent:targets'], [true, false, false]]);

  await refused('write-lost-at-targets', [asked => {
    f.state.writable = false;
    assert.equal(asked.isCurrent(), false);
    asked.answer('granted');
  }]);
  f.state.writable = true;
  assert.deepEqual(capabilityApprovals(f), [true, false, false]);

  await refused('write-lost-at-delegation', [asked => asked.answer('granted'), asked => {
    assert.equal(asked.key, 'agent:delegation');
    f.state.writable = false;
    asked.answer('granted');
  }]);
  f.state.writable = true;
  assert.deepEqual(capabilityApprovals(f), [true, true, false]);

  await refused('owner-switched-at-delegation', [asked => {
    assert.equal(asked.key, 'agent:delegation');
    commitVolatileAppSession('cloud', 'next-owner');
    assert.equal(asked.isCurrent(), false);
    asked.answer('granted');
  }], /PLUGIN_PAGE_UNAVAILABLE/);
  commitVolatileAppSession('local', null, true);
  assert.deepEqual(capabilityApprovals(f), [true, true, false]);
  assert.deepEqual(prompts.keys(), ['agent:targets', 'agent:targets', 'agent:targets', 'agent:delegation', 'agent:delegation']);
});

type InvocationReply = { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } };

const PLUGIN_INVOCATION_IDS: readonly unknown[] = [
  'invocation-1', 'plugin-target:forged', 'call-from-another-plugin', '', 'x'.repeat(200), 42, { id: 'invocation-1' }, null,
];

function pluginInvocationLedger(f: { db: Database.Database }) {
  return f.db.prepare(`SELECT
    (SELECT count(*) FROM plugin_task_requests) AS receipts,
    (SELECT count(*) FROM plugin_usage_events) AS usageEvents,
    (SELECT count(*) FROM plugin_usage_subjects) AS usageSubjects`).get() as { receipts: number; usageEvents: number; usageSubjects: number };
}

test('without the invocation carrier, targets.send and tasks.send refuse every invocationId without a receipt, delivery or usage, and the same requestKey still runs once without it', async t => {
  const f = await boundTargetQueue(t);
  const page = f.pages.get('query-full')!;
  const tasks = (body: object) => page.send('send', { type: 'tasks-request', ...body }) as Promise<InvocationReply>;
  const viewed = await tasks({ kind: 'get', taskId: f.taskId });
  assert.equal(viewed.ok, true, JSON.stringify(viewed));
  const expectedRevision = (viewed.data as { revision: number }).revision;
  const target = { kind: 'task', id: f.taskId };
  const note = (requestKey: string, extra: object = {}) => f.call({ kind: 'send', requestKey, target, text: 'Invoked note', ...extra });
  const run = (requestKey: string, extra: object = {}) =>
    tasks({ kind: 'send', taskId: f.taskId, expectedRevision, requestKey, text: 'Invoked run', ...extra });
  const turns = () => f.maker.getSession(f.taskId)?.sent.length ?? 0;
  const refuseAll = async () => {
    for (const invocationId of PLUGIN_INVOCATION_IDS) {
      const label = JSON.stringify(invocationId);
      const refusedNote = await note('replay', { invocationId });
      assert.deepEqual([refusedNote.ok, refusedNote.error?.code, refusedNote.data], [false, 'UNSUPPORTED_CAPABILITY', undefined], label);
      const delegated = await note('replay', { invocationId, delegation: { task: 'scope' } });
      assert.deepEqual([delegated.ok, delegated.error?.code], [false, 'UNSUPPORTED_CAPABILITY'], label);
      const refusedRun = await run('replay-run', { invocationId });
      const wellFormed = typeof invocationId === 'string' && invocationId.trim() !== '' && invocationId.length <= 128;
      assert.deepEqual([refusedRun.ok, refusedRun.error?.code, refusedRun.error?.message, refusedRun.data], wellFormed
        ? [false, 'UNSUPPORTED_CAPABILITY', HOST_PLUGIN_INVOCATION_UNSUPPORTED_MESSAGE, undefined]
        : [false, 'INVALID_REQUEST', 'Invalid task request', undefined], label);
    }
  };
  const before = pluginInvocationLedger(f);

  await refuseAll();
  assert.deepEqual([pluginInvocationLedger(f), turns()], [before, 0]);

  const first = await note('replay');
  assert.deepEqual(first, { ok: true, data: { taskId: f.taskId, accepted: true, delivery: 'queue' } });
  await waitUntil(() => turns() === 1, 'the plain note must start one turn');
  const firstRun = await run('replay-run');
  assert.equal(firstRun.ok, true, JSON.stringify(firstRun));
  const runId = (firstRun.data as { runId: string }).runId;
  const accepted = pluginInvocationLedger(f);
  assert.deepEqual(accepted, { ...before, receipts: before.receipts + 2 });

  await refuseAll();
  const now = Date.now;
  Date.now = () => now() + 11 * 60_000;
  try {
    assert.equal((await note('replay', { invocationId: 'invocation-1' })).error?.code, 'UNSUPPORTED_CAPABILITY');
    assert.equal((await run('replay-run', { invocationId: 'invocation-1' })).error?.code, 'UNSUPPORTED_CAPABILITY');
  } finally {
    Date.now = now;
  }
  assert.deepEqual(await note('replay'), first);
  const replayed = await run('replay-run');
  assert.equal((replayed.data as { runId: string } | undefined)?.runId, runId, JSON.stringify(replayed));
  assert.deepEqual(pluginInvocationLedger(f), accepted);

  commitVolatileAppSession('cloud', 'next-owner');
  try {
    await assert.rejects(note('other-owner', { invocationId: 'invocation-1' }), /PLUGIN_PAGE_UNAVAILABLE/);
    await assert.rejects(run('other-owner-run', { invocationId: 'invocation-1' }), /PLUGIN_PAGE_UNAVAILABLE/);
  } finally {
    commitVolatileAppSession('local', null, true);
  }
  assert.deepEqual(pluginInvocationLedger(f), accepted);
});

test('without the invocation carrier, an invocationId is refused before any capability prompt, so a delegated note the Host can never run grants no approval', async t => {
  const prompts = capabilityPrompts();
  const f = await boundTargetQueue(t, {
    delegation: 'unapproved', companions: ['bot-d'], approve: { tasks: true, observe: true, companions: true }, capabilityPrompt: prompts.prompt,
  });
  const { botSession, target } = addDelegateBot(f);
  createHostReviewContextResolver({ acceptedInput: id => f.queue.acceptedInputProvenance(id) });
  const delegated = (requestKey: string, extra: object = {}) => f.call({ kind: 'send', requestKey, target, ...DELEGATED_NOTE, ...extra });
  const plain = (requestKey: string, extra: object = {}) =>
    f.call({ kind: 'send', requestKey, target: { kind: 'task', id: f.taskId }, text: 'Plain note', ...extra });
  const before = pluginInvocationLedger(f);

  for (const invocationId of ['invocation-1', 42]) {
    assert.equal((await delegated('delegated', { invocationId })).error?.code, 'PERMISSION_DENIED');
    assert.equal((await plain('plain', { invocationId })).error?.code, 'PERMISSION_DENIED');
  }
  assert.deepEqual([prompts.keys(), capabilityApprovals(f), pluginInvocationLedger(f)], [[], [true, false, false], before]);

  const granted = plain('granted');
  const asked = await prompts.next(1);
  assert.equal(asked.key, 'agent:targets');
  asked.answer('granted');
  assert.equal((await granted).ok, true);
  assert.deepEqual(capabilityApprovals(f), [true, true, false]);

  for (const invocationId of ['invocation-1', 42]) {
    assert.equal((await delegated('delegated', { invocationId })).error?.code, 'UNSUPPORTED_CAPABILITY');
  }
  assert.deepEqual([prompts.keys(), capabilityApprovals(f)], [['agent:targets'], [true, true, false]]);
  assert.deepEqual(pluginInvocationLedger(f), { ...before, receipts: before.receipts + 1 });
  assert.equal(f.maker.getSession(botSession)?.sent.length ?? 0, 0);
});

test('without the invocation carrier, tasks.send and targets.send with an invocationId ask nothing and write nothing for an unapproved plugin or a task it does not own', async t => {
  const prompts = capabilityPrompts();
  const shell = { schemaVersion: 3, minCindyVersion: '0.1.61', kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident' };
  const f = await createQueryRuntimeFixture(t, {
    capabilityPrompt: prompts.prompt,
    plugins: [
      { id: 'invocation-a', manifest: { ...shell, id: 'invocation-a', name: 'Invocation A', agent: { tasks: true, targets: true } } },
      { id: 'invocation-b', manifest: { ...shell, id: 'invocation-b', name: 'Invocation B', agent: { tasks: true, targets: true } }, approve: {} },
    ],
  });
  const pluginA = installedGhostStoragePart(f.installed.get('invocation-a')!);
  const pluginB = installedGhostStoragePart(f.installed.get('invocation-b')!);
  f.db.prepare(`INSERT INTO sessions (id, agent_kind, title, model, effort, fast_mode, permission_mode, plan_mode_enabled, provider_id, source, status, created_at, updated_at)
    VALUES ('ptask-a', 'cc', 'Owned by A', 'claude-sonnet-4-6', '', 0, 'ask', 0, 'anthropic', 'plugin', 'active', 1000, 1000),
      ('ptask-b', 'cc', 'Owned by B', 'claude-sonnet-4-6', '', 0, 'ask', 0, 'anthropic', 'plugin', 'active', 1000, 1000)`).run();
  f.db.prepare(`INSERT INTO plugin_task_requests (id, plugin_id, operation, target_id, request_key, fingerprint, payload, revision, created_at)
    VALUES ('ptask-a', ?, 'create', 'ptask-a', 'rk-a', 'fp-a', '{}', 0, 1000), ('ptask-b', ?, 'create', 'ptask-b', 'rk-b', 'fp-b', '{}', 0, 1000)`)
    .run(pluginA, pluginB);
  const send = (plugin: string, type: 'tasks-request' | 'targets-request', body: object) =>
    f.pages.get(plugin)!.send('send', { type, ...body }) as Promise<InvocationReply>;
  const run = (taskId: string) => ({ kind: 'send', taskId, expectedRevision: 0, requestKey: 'invoked', text: 'Invoked' });
  const note = (taskId: string) => ({ kind: 'send', requestKey: 'invoked', target: { kind: 'task', id: taskId }, text: 'Invoked' });
  const before = pluginInvocationLedger(f);

  for (const invocationId of ['ptask-a', 'invocation-1', 'call-from-invocation-b']) {
    for (const taskId of ['ptask-a', 'ptask-b', 'ptask-missing']) {
      const label = `${invocationId} -> ${taskId}`;
      assert.deepEqual((await send('invocation-a', 'tasks-request', { ...run(taskId), invocationId })).error,
        { code: 'UNSUPPORTED_CAPABILITY', message: HOST_PLUGIN_INVOCATION_UNSUPPORTED_MESSAGE, retryable: false }, label);
      assert.equal((await send('invocation-a', 'targets-request', { ...note(taskId), invocationId })).error?.code, 'UNSUPPORTED_CAPABILITY', label);
      assert.equal((await send('invocation-b', 'tasks-request', { ...run(taskId), invocationId })).error?.code, 'PERMISSION_DENIED', label);
      assert.equal((await send('invocation-b', 'targets-request', { ...note(taskId), invocationId })).error?.code, 'PERMISSION_DENIED', label);
    }
  }
  assert.deepEqual([prompts.keys(), pluginInvocationLedger(f)], [[], before]);

  const unapproved = send('invocation-b', 'tasks-request', run('ptask-b'));
  (await prompts.next(1)).answer('declined');
  assert.equal((await unapproved).error?.code, 'PERMISSION_DENIED');
  assert.deepEqual([prompts.keys().length, pluginInvocationLedger(f)], [1, before]);
});

const INVOCATION_PEER = {
  id: 'invocation-peer',
  manifest: {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'invocation-peer', name: 'Invocation Peer', kind: 'chip', version: '1.0.0',
    entry: 'main.js', launch: 'resident', tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object' } }],
    agent: { tasks: true, targets: true },
  },
};

const SIGNED_OUT = { account: { authenticated: false, realm: 'global' }, accountUser: null, currentSessionToken: null };

async function servePluginEndpoint(f: { profile: string; cleanup: ReturnType<typeof lifoCleanup> }, pluginApiBaseUrl: string) {
  const endpoints = await fs.mkdtemp(path.join(f.profile, 'endpoints-'));
  await fs.writeFile(path.join(endpoints, 'endpoint.global.json'),
    JSON.stringify({ authApiBaseUrl: 'https://auth.invalid', pluginApiBaseUrl }));
  useEnv(f.cleanup, 'CINDY_HOST_ENDPOINT_DIR', endpoints);
}

function useEnv(cleanup: ReturnType<typeof lifoCleanup>, name: string, value: string) {
  const previous = process.env[name];
  process.env[name] = value;
  cleanup.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

async function invocationCarrierQueue(t: TestContext) {
  const clock = { offset: 0 };
  const f = await boundTargetQueue(t, { extraPlugins: [INVOCATION_PEER] });
  const pluginId = installedGhostStoragePart(f.installed.get('query-full')!);
  const peerId = installedGhostStoragePart(f.installed.get('invocation-peer')!);
  let page = f.pages.get('query-full')!;
  const tasks = (body: object) => page.send('send', { type: 'tasks-request', ...body }) as Promise<InvocationReply>;
  const viewed = await tasks({ kind: 'get', taskId: f.taskId });
  assert.equal(viewed.ok, true, JSON.stringify(viewed));
  const expectedRevision = (viewed.data as { revision: number }).revision;
  const usage = () => f.db.prepare('SELECT call_id AS callId, tool_name AS tool, entry_kind AS kind FROM plugin_usage_events ORDER BY call_id')
    .all() as Array<{ callId: string; tool: string; kind: string }>;
  const usedBy = (callId: string) => usage().some(row => row.callId === callId);
  let labels = 0;
  const startTool = async (ghostId: string, from = page) => {
    const label = `invocation-parent-${++labels}`;
    const delivered = Promise.withResolvers<string>();
    f.sandbox.received.set(label, call => delivered.resolve(call));
    const result = f.runtime.dispatcher.callGhostTool({ ghostId, tool: 'echo', args: { label } });
    const callId = await Promise.race([delivered.promise, result.then(value => assert.fail(JSON.stringify(value)))]);
    return { callId, finish: async () => { await from.send('send', { type: 'tool-result', callId, ok: true, result: 'done' }); await result; } };
  };
  const toolCall = async (ghostId: string, from = page) => {
    const call = await startTool(ghostId, from);
    await waitUntil(() => usedBy(call.callId), `tool call ${call.callId} must be accepted and metered`);
    return call;
  };
  const note = (requestKey: string, extra: object = {}) => page.send('send', {
    type: 'targets-request', kind: 'send', requestKey, target: { kind: 'task', id: f.taskId }, text: 'Invoked note', ...extra,
  }) as Promise<InvocationReply>;
  const run = (requestKey: string, extra: object = {}) =>
    tasks({ kind: 'send', taskId: f.taskId, expectedRevision, requestKey, text: 'Invoked run', ...extra });

  const unboundTool = await startTool(pluginId);
  const unbound = {
    context: (await tasks({ kind: 'capabilities' })).data?.invocationContext,
    note: (await note('startup-note', { invocationId: unboundTool.callId })).error?.code,
    run: (await run('startup-run', { invocationId: unboundTool.callId })).error?.code,
  };
  await unboundTool.finish();
  await servePluginEndpoint(f, 'https://plugins.invalid');
  const bind = () => bindPluginInvocations({ taskWriteAdmission: f.taskWriteAdmission, ...SIGNED_OUT },
    { plugins: () => f.runtime, market: null, now: () => Date.now() + clock.offset });
  const invocations = bind();
  assert.ok(invocations);
  const startup = { ...unbound, toolMetered: usedBy(unboundTool.callId), rebound: bind() };
  return {
    ...f, clock, pluginId, peerId, expectedRevision, usage, usedBy, toolCall, invocations, startup, bind,
    unboundToolId: unboundTool.callId,
    page: () => page,
    usePage(next: SubstitutePage) { page = next; },
    note,
    run,
    tasks,
  };
}

async function refusedInvocation(f: Awaited<ReturnType<typeof invocationCarrierQueue>>, invocationId: string, label: string) {
  const before = pluginInvocationLedger(f);
  const note = await f.note(`refused-note-${label}`, { invocationId });
  const run = await f.run(`refused-run-${label}`, { invocationId });
  assert.deepEqual([note.ok, note.error?.code, note.data, run.ok, run.error?.code, run.data],
    [false, 'INVALID_INVOCATION', undefined, false, 'INVALID_INVOCATION', undefined], `${label}: ${JSON.stringify([note, run])}`);
  assert.deepEqual(pluginInvocationLedger(f), before, label);
}

test('the review resolver serves the registered target review only while it stays registered, and an explicit one overrides it', async () => {
  const attached: string[] = [];
  const loaded: string[] = [];
  const reviewOf = (label: string): HostPluginTargetReview => ({
    attach() {
      attached.push(label);
      return async sessionId => { loaded.push(`${label}:${sessionId}`); return null; };
    },
  });
  const request = {
    sessionId: 'task-1', agentKind: 'claude-code', model: 'm', userIntent: 'x', workspaceRoots: [], platform: process.platform,
    action: { kind: 'exec', command: 'ls', cwd: '/' },
  } as never;
  const resolver = (extra: { pluginTargetReview?: HostPluginTargetReview | null } = {}) => createHostReviewContextResolver({
    acceptedInput: () => ({ clientId: 'plugin-target:one' }), targetDelegated: async () => true, ...extra,
  });
  const releaseOld = provideHostPluginTargetReview(reviewOf('old'));
  const releaseNew = provideHostPluginTargetReview(reviewOf('new'));
  const current = resolver();
  const refused = resolver({ pluginTargetReview: null });
  const explicit = resolver({ pluginTargetReview: reviewOf('explicit') });
  releaseOld();
  await current(request);
  await explicit(request);
  await assert.rejects(refused(request), { message: HOST_PLUGIN_DELEGATION_UNAVAILABLE });
  assert.deepEqual([attached, loaded], [['new', 'explicit'], ['new:task-1', 'explicit:task-1']]);
  releaseNew();
  await assert.rejects(current(request), { message: HOST_PLUGIN_DELEGATION_UNAVAILABLE });
  await assert.rejects(resolver()(request), { message: HOST_PLUGIN_DELEGATION_UNAVAILABLE });
  await explicit(request);
  assert.deepEqual([attached, loaded], [['new', 'explicit'], ['new:task-1', 'explicit:task-1', 'explicit:task-1']]);
});

test('the invocation binder takes the plugin service root by the plugin market rule and reads nothing it cannot trust', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-invocation-endpoints-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_ENDPOINT_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = previous;
  });
  process.env.CINDY_HOST_ENDPOINT_DIR = dir;
  assert.equal(hostPluginMarketBaseUrl({ realm: 'cn' }), '');
  await fs.writeFile(path.join(dir, 'endpoint.json'),
    JSON.stringify({ authApiBaseUrl: 'https://auth.cn.invalid', pluginApiBaseUrl: 'https://plugins.cn.invalid/' }));
  await fs.writeFile(path.join(dir, 'endpoint.global.json'),
    JSON.stringify({ authApiBaseUrl: 'https://auth.invalid', pluginApiBaseUrl: 'https://plugins.invalid' }));
  const fallback = resolveHostRegion() === 'cn' ? 'https://plugins.cn.invalid' : 'https://plugins.invalid';
  assert.deepEqual([{ realm: 'cn' }, { realm: 'global' }, { realm: null }, { realm: 'eu' }].map(account => hostPluginMarketBaseUrl(account)),
    ['https://plugins.cn.invalid', 'https://plugins.invalid', fallback, fallback]);
  await fs.writeFile(path.join(dir, 'endpoint.global.json'),
    JSON.stringify({ authApiBaseUrl: 'https://auth.invalid', pluginApiBaseUrl: 'http://plugins.invalid' }));
  assert.equal(hostPluginMarketBaseUrl({ realm: 'global' }), '');
  await fs.writeFile(path.join(dir, 'endpoint.global.json'), '{');
  assert.equal(hostPluginMarketBaseUrl({ realm: 'global' }), '');
  assert.equal(bindPluginInvocations({ taskWriteAdmission: {} as HostTaskWriteAdmissionDeps, ...SIGNED_OUT },
    { plugins: () => null, market: null }), null);
});

test('through the production invocation assembly, tasks.send and targets.send ride one accepted parent call once and meter only unparented sends', async t => {
  const f = await invocationCarrierQueue(t);
  assert.deepEqual(f.startup,
    { context: false, note: 'UNSUPPORTED_CAPABILITY', run: 'UNSUPPORTED_CAPABILITY', toolMetered: false, rebound: null });
  assert.deepEqual(f.usage(), []);
  await refusedInvocation(f, f.unboundToolId, 'before-binding');
  const capabilities = await f.tasks({ kind: 'capabilities' });
  assert.equal(capabilities.data?.invocationContext, true, JSON.stringify(capabilities));
  const parent = await f.toolCall(f.pluginId);
  const before = pluginInvocationLedger(f);

  const notes = await Promise.all([f.note('parented', { invocationId: parent.callId }), f.note('parented', { invocationId: parent.callId })]);
  assert.deepEqual(notes[0], { ok: true, data: { taskId: f.taskId, accepted: true, delivery: 'queue' } });
  assert.deepEqual(notes[1], notes[0]);
  const runs = await Promise.all([f.run('parented-run', { invocationId: parent.callId }), f.run('parented-run', { invocationId: parent.callId })]);
  assert.equal(runs[0].ok, true, JSON.stringify(runs));
  assert.deepEqual(runs[1], runs[0]);
  assert.deepEqual(pluginInvocationLedger(f), { ...before, receipts: before.receipts + 2 });
  assert.deepEqual(await f.note('parented', { invocationId: parent.callId }), notes[0]);
  assert.deepEqual(await f.run('parented-run', { invocationId: parent.callId }), runs[0]);
  assert.equal((await f.note('parented')).error?.code, 'REQUEST_KEY_CONFLICT');
  assert.equal((await f.run('parented-run')).error?.code, 'IDEMPOTENCY_CONFLICT');
  await parent.finish();
  const outcome = () => f.db.prepare('SELECT outcome FROM plugin_usage_events WHERE call_id = ?').pluck().get(parent.callId);
  await waitUntil(() => outcome() === 'succeeded', 'the parent tool call must settle its own usage');
  assert.deepEqual(f.usage(), [{ callId: parent.callId, tool: 'echo', kind: 'tool' }]);
  assert.deepEqual(pluginInvocationLedger(f), { ...before, receipts: before.receipts + 2 });

  const plain = await Promise.all([f.note('plain'), f.note('plain')]);
  assert.equal(plain[0].ok, true, JSON.stringify(plain));
  assert.deepEqual(plain[1], plain[0]);
  const plainRun = await f.run('plain-run');
  assert.equal(plainRun.ok, true, JSON.stringify(plainRun));
  const runId = (plainRun.data as { runId: string }).runId;
  await waitUntil(() => f.usage().length === 3, 'each unparented send must meter one execution');
  const executions = f.usage().filter(row => row.kind === 'execution');
  assert.deepEqual(executions.map(row => row.tool).sort(), ['targets.send', 'tasks.send']);
  assert.ok(executions.some(row => row.callId === runId), JSON.stringify(executions));
  assert.deepEqual(await f.run('plain-run'), plainRun);
  assert.equal(f.usage().length, 3);

  const peer = await f.toolCall(f.peerId, f.pages.get('invocation-peer')!);
  await refusedInvocation(f, 'never-issued', 'unknown');
  await refusedInvocation(f, peer.callId, 'other-plugin');
  await peer.finish();
  await refusedInvocation(f, peer.callId, 'other-plugin-settled');

  const shaped = pluginInvocationLedger(f);
  for (const invocationId of PLUGIN_INVOCATION_IDS) {
    const label = JSON.stringify(invocationId);
    const named = typeof invocationId === 'string' && invocationId.trim() !== '';
    const note = await f.note('shaped', { invocationId });
    const run = await f.run('shaped-run', { invocationId });
    assert.deepEqual([note.ok, run.ok, run.error?.code],
      [false, false, named && invocationId.length <= 128 ? 'INVALID_INVOCATION' : 'INVALID_REQUEST'], label);
    assert.equal(note.error?.code, named ? 'INVALID_INVOCATION' : 'INVALID_PARAMS', `${label}: ${JSON.stringify(note)}`);
  }
  assert.deepEqual(pluginInvocationLedger(f), shaped);

  const ghost = f.installed.get('query-full')!;
  const decoy = {
    current: () => false, getGhost: () => null, isAvailableForSession: () => false, identity: f.runtime.identity, ownerId: f.ownerId,
    profileDir: f.runtime.profileDir,
  };
  let served: typeof decoy | typeof f.runtime = decoy;
  const other = createHostPluginInvocationAssembly({
    plugins: () => served, writeAdmission: f.taskWriteAdmission, pluginBaseUrl: () => 'https://plugins.invalid',
  });
  assert.equal(other.prepareInvocation(f.pluginId, 'decoy-plain'), 'decoy-plain');
  served = f.runtime;
  assert.equal(f.runtime.current(), true);
  assert.ok(f.invocations!.prepareTool(ghost, 'served-tool', 'echo'));
  assert.throws(() => other.prepareTool(ghost, 'decoy-tool', 'echo'), /INVALID_INVOCATION/);
  assert.throws(() => other.prepareInvocation(f.pluginId, 'decoy-run', parent.callId), /INVALID_INVOCATION/);
  await other.close();
  assert.deepEqual(pluginInvocationLedger(f), shaped);

  commitVolatileAppSession('cloud', 'next-owner');
  try {
    await assert.rejects(f.note('other-owner', { invocationId: parent.callId }), /PLUGIN_PAGE_UNAVAILABLE/);
    await assert.rejects(f.run('other-owner-run', { invocationId: parent.callId }), /PLUGIN_PAGE_UNAVAILABLE/);
  } finally {
    commitVolatileAppSession('local', null, true);
  }
  assert.equal(f.runtime.current(), false);
  assert.throws(() => f.invocations!.prepareTool(ghost, 'stale-runtime-tool', 'echo'), /INVALID_INVOCATION/);
  assert.throws(() => f.invocations!.prepareInvocation(f.pluginId, 'stale-runtime-run', parent.callId), /INVALID_INVOCATION/);
  assert.deepEqual(pluginInvocationLedger(f), shaped);
});

test('through the production invocation assembly, parent calls drop on owner change, expiry, write handover, plugin disable, runtime reload and runtime close, keeping no receipt or usage', async t => {
  const f = await invocationCarrierQueue(t);
  const fresh = async (label: string) => {
    const parent = await f.toolCall(f.pluginId);
    const accepted = await f.note(`fresh-${label}`, { invocationId: parent.callId });
    assert.equal(accepted.ok, true, `${label}: ${JSON.stringify(accepted)}`);
    return parent;
  };

  const owned = await fresh('owner');
  f.state.generation++;
  await refusedInvocation(f, owned.callId, 'owner-generation');
  await owned.finish();

  const expiring = await fresh('expiry');
  f.clock.offset += 540_000;
  assert.equal((await f.note('inside-lifetime', { invocationId: expiring.callId })).ok, true);
  f.clock.offset += 61_000;
  await refusedInvocation(f, expiring.callId, 'expired');
  await expiring.finish();

  const handed = await fresh('handover');
  f.state.writable = false;
  const before = pluginInvocationLedger(f);
  const usage = f.usage().length;
  const lost = [await f.note('write-lost', { invocationId: handed.callId }), await f.run('write-lost-run', { invocationId: handed.callId })];
  assert.deepEqual(lost.map(reply => reply.ok), [false, false], JSON.stringify(lost));
  assert.deepEqual([pluginInvocationLedger(f), f.usage().length], [before, usage]);
  f.state.writable = true;
  assert.equal((await f.note('write-back', { invocationId: handed.callId })).ok, true);
  await f.queue.stop(f.taskId, { keepQueue: true, pauseQueue: true });
  await waitUntil(() => f.maker.getSession(f.taskId)?.running !== true, 'the running turn must stop before the hold');
  f.queue.holdForDesktop(HOLD_MESSAGE);
  assert.equal(await f.queue.releaseDesktopHold(), true);
  await refusedInvocation(f, handed.callId, 'hold-generation');
  await handed.finish();

  const outcomeOf = (callId: string) => String(f.db.prepare('SELECT outcome FROM plugin_usage_events WHERE call_id = ?').pluck().get(callId));
  const stopped = await fresh('runtime');
  assert.equal(outcomeOf(handed.callId), 'unknown', 'a settlement after the write handover must not reach the old usage binding');
  const restarted = f.sandbox.waitForPage(f.sandbox.pages.length + 1);
  f.page().disappear();
  assert.deepEqual(await f.runtime.reload(f.pluginId), { state: 'running' });
  f.usePage(await restarted);
  await waitUntil(() => ['failed', 'cancelled'].includes(outcomeOf(stopped.callId)),
    'a call cut by the stop must settle its usage before the ledger is cleared');
  await refusedInvocation(f, stopped.callId, 'runtime-stopped');

  const disabled = await fresh('disable');
  await disabled.finish();
  assert.equal((await f.note('settled-parent', { invocationId: disabled.callId })).ok, true);
  const reenabled = f.sandbox.waitForPage(f.sandbox.pages.length + 1);
  await f.runtime.setEnabled(f.pluginId, false);
  await f.runtime.setEnabled(f.pluginId, true);
  f.usePage(await reenabled);
  await refusedInvocation(f, disabled.callId, 'disabled-and-reenabled');
  const next = await fresh('after-reenable');

  const metered = [f.usage().length, pluginInvocationLedger(f)] as const;
  const closing = f.runtime.close();
  const carrier = f.invocations!;
  assert.throws(() => carrier.prepareInvocation(f.pluginId, 'closing-run', next.callId), /INVALID_INVOCATION/);
  await closing;
  assert.throws(() => carrier.prepareInvocation(f.pluginId, 'closed-run', next.callId), /INVALID_INVOCATION/);
  assert.throws(() => carrier.prepareTool(f.installed.get('query-full')!, 'closed-tool', 'echo'), /INVALID_INVOCATION/);
  assert.equal(carrier.prepareInvocation(f.pluginId, 'closed-plain'), 'closed-plain');
  carrier.acceptInvocation(f.pluginId, 'closed-plain');
  assert.equal(f.bind(), null);
  assert.deepEqual([f.usage().length, pluginInvocationLedger(f)], metered);
});

const USAGE_SERVER = 'https://plugins.test';
const USAGE_GRANTED = { privacyConsentAccepted: true, analyticsEnabled: true };
const USAGE_BUCKET_WINDOW_MS = 11 * 60_000;
type UsageRequest = {
  path: string; method: string; token?: string; aborted?: boolean;
  body?: { format: string; buckets: Array<Record<string, unknown>> };
};
type UsageFetchOptions = {
  method?: string; token?: string; signal?: AbortSignal; beforeHop?(baseUrl: string): void; bodyFactory?(): unknown;
};

function usageIdentity(ghostId: string, organizationId: string | null, serverRoot = USAGE_SERVER): PluginUsageIdentity {
  return {
    ghostId, displayName: ghostId, revision: 'rev-1', sourceKind: 'server', stableKey: `stable-${ghostId}`,
    pluginId: `plugin-${ghostId}`, organizationId, sourceKey: null, serverRoot, verifiedServerRoot: serverRoot,
    reportingScope: organizationId ? 'organization' : 'public', version: '1.0.0', releaseId: `release-${ghostId}`,
  };
}

function usageMarket(root: () => string, hooks: { before?(): unknown; held?(): Promise<void> | undefined } = {}) {
  const requests: UsageRequest[] = [];
  const fetcher = async (apiPath: string, options: UsageFetchOptions) => {
    await hooks.before?.();
    options.beforeHop?.(root());
    const request: UsageRequest = {
      path: apiPath, method: options.method ?? 'GET', token: options.token, body: options.bodyFactory?.() as UsageRequest['body'],
    };
    requests.push(request);
    const held = request.method === 'POST' ? hooks.held?.() : undefined;
    if (held) {
      await new Promise<void>((resolve, reject) => {
        options.signal?.addEventListener('abort', () => { request.aborted = true; reject(options.signal!.reason); }, { once: true });
        void held.then(resolve);
      });
    }
    if (apiPath === '/api/plugins/usage/capabilities') return { schemaVersion: 1, bucketFormat: 'usage-buckets-v2', failedCountSchemaVersion: 1 };
    const buckets = request.body!.buckets;
    return { format: request.body!.format, accepted: buckets.map(({ eventId, count }) => ({ eventId, count })), duplicate: [], rejected: [] };
  };
  return { requests, api: new PluginMarketApi(fetcher as never, () => '1.0.0', root) };
}

async function usageReportingRig(t: TestContext, now: number | null = Date.parse('2026-12-24T00:00:00.000Z')) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-usage-report-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const db = await createMigratedDb(path.join(profile, 'usage.sqlite'));
  cleanup.after(() => db.close());
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  const settingsFile = path.join(profile, 'analytics-settings.json');
  const settings = (value: object | string) => fs.writeFile(settingsFile, typeof value === 'string' ? value : JSON.stringify(value));
  const state = {
    owner: 'owner-a', userId: 'owner-a' as string | null, authenticated: true, realm: 'global' as string | null,
    org: 'org-a' as string | null, token: 'token-a' as string | null, root: `${USAGE_SERVER}/`,
    writable: true, key: 'binding-1', build: true,
  };
  const identities = new Map([
    ['ghost-a', usageIdentity('ghost-a', null)], ['ghost-org', usageIdentity('ghost-org', 'org-a')],
    ['ghost-elsewhere', usageIdentity('ghost-elsewhere', null, 'https://plugins-elsewhere.test')],
  ]);
  let gate: PromiseWithResolvers<void> | null = null;
  let intercept: (() => unknown) | null = null;
  const { api, requests } = usageMarket(() => state.root, { before: () => intercept?.(), held: () => gate?.promise });
  const consent = createHostAnalyticsConsent(profile, () => state.build);
  const sessionListeners = new Set<() => void>();
  const usage = createHostPluginInvocationUsage({
    binding: () => ({ key: state.key, client }),
    writable: () => state.writable,
    identity: ghost => identities.get((ghost as unknown as { id: string }).id) ?? null,
    stillTarget: () => true,
    sessionInvalidated(listener) {
      sessionListeners.add(listener);
      return () => { sessionListeners.delete(listener); };
    },
    deviceName: 'Test',
    warn() {},
    reporting: () => createHostPluginUsageReporting(state.owner, {
      api, serverRoot: () => state.root, consent,
      account: () => ({
        authenticated: state.authenticated, userId: state.userId, realm: state.realm, organizationId: state.org, token: state.token,
      }),
    }),
  });
  cleanup.after(() => usage.close());
  let clock = 1_000;
  t.mock.method(performance, 'now', () => clock);
  t.mock.timers.enable(now === null ? { apis: ['setTimeout'] } : { apis: ['setTimeout', 'Date'], now });
  const settle = async (rounds = 40) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)); };
  let calls = 0;
  const call = async (ghostId = 'ghost-a', kind: 'tool' | 'execution' = 'tool', outcome: PluginUsageOutcome | null = 'succeeded', callId = `usage-call-${++calls}`) => {
    const observer = usage.observe(ghostId, { revision: 'rev-1', ghost: { id: ghostId } as never }, { operation: 'echo', origin: 'user' });
    if (!observer) return null;
    observer.accepted(callId, kind, Date.now());
    await settle();
    if (outcome) {
      observer.settled(callId, outcome);
      await settle();
    }
    return callId;
  };
  const subject = (ghostId: string) => String(db.prepare('SELECT id FROM plugin_usage_subjects WHERE ghost_id = ?').pluck().get(ghostId));
  return {
    state, requests, settingsFile, profile, usage, settle, call, settings,
    recorded: (ghostId: string, kind: PluginUsageEntryKind, source: PluginUsageSource) =>
      usage.reportRecorded(ghostId, identities.get(ghostId)!, subject(ghostId), kind, source),
    posts: () => requests.filter(request => request.method === 'POST'),
    sent: () => requests.filter(request => request.method === 'POST').flatMap(request =>
      request.body!.buckets.map(({ kind, source, count, failedCount }) => ({ path: request.path, kind, source, count, failedCount }))),
    events: () => Number(db.prepare('SELECT COUNT(*) FROM plugin_usage_events').pluck().get()),
    async step(ms: number) {
      clock += ms;
      t.mock.timers.tick(ms);
      await settle(6);
    },
    async advance(ms = USAGE_BUCKET_WINDOW_MS) {
      for (let passed = 0; passed < ms; passed += 1_000) await this.step(1_000);
    },
    hold() { gate = Promise.withResolvers<void>(); },
    release() { const held = gate; gate = null; held?.resolve(); },
    intercept(next: (() => unknown) | null) { intercept = next; },
    sessionBoundary() { for (const listener of [...sessionListeners]) listener(); },
    sessionListeners: () => sessionListeners.size,
  };
}

const byUsageKind = (a: { path: string; kind: unknown }, b: { path: string; kind: unknown }) =>
  `${a.path} ${String(a.kind)}`.localeCompare(`${b.path} ${String(b.kind)}`);

test('usage reporting: without analytics consent Host collects and sends no plugin usage, and unreadable or unpublished consent counts as none', async t => {
  const r = await usageReportingRig(t, null);
  const store = createAnalyticsPreferenceStore(() => r.settingsFile, silentLog as never);
  const everyKind = async () => {
    await r.call('ghost-a', 'tool', 'failed');
    await r.call('ghost-a', 'execution', null);
    r.recorded('ghost-a', 'main-view', 'user');
    r.recorded('ghost-a', 'control-point', 'user');
  };
  await everyKind();
  const refusals: Array<[string, () => Promise<unknown>]> = [
    ['no settings file', () => fs.rm(r.settingsFile, { force: true })],
    ['consent not accepted', () => r.settings({ privacyConsentAccepted: false, analyticsEnabled: true })],
    ['analytics turned off', () => r.settings({ privacyConsentAccepted: true, analyticsEnabled: false })],
    ['truncated file', () => r.settings('{"privacyConsentAccepted":true,"analyticsEnabled":true')],
    ['non-object file', () => r.settings('[true]')],
    ['oversized file', () => r.settings(JSON.stringify(USAGE_GRANTED) + ' '.repeat(70_000))],
    ['symlinked file', async () => {
      const real = path.join(r.profile, 'linked-settings.json');
      await fs.writeFile(real, JSON.stringify(USAGE_GRANTED));
      await fs.rm(r.settingsFile, { force: true });
      await fs.symlink(real, r.settingsFile);
    }],
    ['not a reporting build', async () => {
      await fs.rm(r.settingsFile, { force: true });
      await r.settings(USAGE_GRANTED);
      r.state.build = false;
    }],
  ];
  for (const [label, arrange] of refusals) {
    await arrange();
    await everyKind();
    await r.advance();
    r.state.build = true;
    assert.deepEqual(r.requests, [], label);
  }

  await fs.rm(r.settingsFile, { force: true });
  await r.settings({ privacyConsentAccepted: false, analyticsEnabled: true });
  const pending = (patch: Record<string, boolean>) => {
    const reached = Promise.withResolvers<void>();
    const publish = Promise.withResolvers<void>();
    const committed = store.commitAtomic({ set: patch }, {
      async beforePublish() { reached.resolve(); await publish.promise; },
    });
    return {
      reached: reached.promise,
      async finish() {
        publish.resolve();
        let done = false;
        void committed.finally(() => { done = true; }).catch(() => undefined);
        while (!done) await r.step(40);
        await committed;
      },
    };
  };
  const granting = pending({ privacyConsentAccepted: true });
  await granting.reached;
  await everyKind();
  await granting.finish();
  await r.advance();
  assert.deepEqual(r.requests, [], 'usage taken while a consent grant has not published is never collected, not even once it publishes');

  await everyKind();
  const revoking = pending({ analyticsEnabled: false });
  await revoking.reached;
  await everyKind();
  await revoking.finish();
  await everyKind();
  await r.advance();
  assert.deepEqual(r.requests, [], 'once the revocation publishes, nothing collected before it is sent and nothing after it is collected');

  await fs.rm(r.settingsFile, { force: true });
  await r.settings(USAGE_GRANTED);
  await r.call('ghost-a', 'tool', 'succeeded');
  await r.advance();
  assert.deepEqual(r.sent(), [{ path: '/api/plugins/plugin-ghost-a/usage-buckets', kind: 'tool', source: 'user', count: 1, failedCount: 0 }]);
  assert.equal(r.events(), 2 * (1 + refusals.length + 4) + 1, 'the local usage table still keeps every call, as on desktop');

  const before = r.requests.length;
  r.intercept(() => r.settings({ privacyConsentAccepted: true, analyticsEnabled: false }));
  await r.call('ghost-a', 'tool', 'succeeded');
  await r.advance();
  r.intercept(null);
  await r.settings(USAGE_GRANTED);
  await r.advance();
  assert.equal(r.requests.length, before, 'turning analytics off as a send starts stops that send and drops its buckets');

  const granted = await fs.stat(r.settingsFile);
  await r.call('ghost-a', 'tool', 'succeeded');
  await r.advance(60_000);
  await r.settings({ privacyConsentAccepted: true, analyticsEnabled: false });
  await r.advance(60_000);
  await r.settings(USAGE_GRANTED);
  await fs.utimes(r.settingsFile, granted.atime, new Date(granted.mtimeMs + 120_000));
  await r.advance();
  assert.equal(r.requests.length, before, 'usage from before analytics was turned off is never sent, even when analytics is back on by the time it drains');
});

test('usage reporting: Host sends the desktop bucket fields through one reporter, never a call id, and stops on owner, realm, organization, server or write handover', async t => {
  const r = await usageReportingRig(t);
  await r.settings(USAGE_GRANTED);
  const ids = [await r.call('ghost-a', 'tool', 'failed'), await r.call('ghost-a', 'tool', 'succeeded'), await r.call('ghost-a', 'execution', null)];
  const duplicate = await r.call('ghost-a', 'tool', null, ids[1]!);
  await r.call('ghost-org', 'tool', 'succeeded');
  await r.call('ghost-elsewhere', 'tool', 'succeeded');
  r.recorded('ghost-a', 'main-view', 'user');
  r.recorded('ghost-a', 'control-point', 'user');
  r.recorded('ghost-a', 'panel', 'automatic');
  await r.advance();
  const posts = r.posts();
  assert.deepEqual(posts.map(post => [post.path, post.token]).sort(), [
    ['/api/plugins/plugin-ghost-a/usage-buckets', 'token-a'], ['/api/plugins/plugin-ghost-org/usage-buckets', 'token-a'],
  ]);
  const fields = ['bucketStart', 'count', 'eventId', 'kind', 'releaseId', 'source'];
  for (const post of posts) {
    assert.deepEqual([Object.keys(post.body!).sort(), post.body!.format], [['buckets', 'format'], 'usage-buckets-v2']);
    for (const bucket of post.body!.buckets) {
      assert.deepEqual(Object.keys(bucket).sort(), 'failedCount' in bucket ? [...fields.slice(0, 3), 'failedCount', ...fields.slice(3)] : fields);
      assert.equal(bucket.bucketStart, '2026-12-24T00:00:00.000Z');
    }
  }
  const wire = JSON.stringify(posts.map(post => post.body));
  for (const id of [...ids, duplicate]) assert.equal(wire.includes(id!), false, 'call ids stay in the local table');
  assert.doesNotMatch(wire, /call_?id/i);
  assert.deepEqual(r.sent().sort(byUsageKind), [
    { path: '/api/plugins/plugin-ghost-a/usage-buckets', kind: 'control-point', source: 'user', count: 1, failedCount: undefined },
    { path: '/api/plugins/plugin-ghost-a/usage-buckets', kind: 'execution', source: 'user', count: 1, failedCount: undefined },
    { path: '/api/plugins/plugin-ghost-a/usage-buckets', kind: 'main-view', source: 'user', count: 1, failedCount: undefined },
    { path: '/api/plugins/plugin-ghost-a/usage-buckets', kind: 'panel', source: 'automatic', count: 1, failedCount: undefined },
    { path: '/api/plugins/plugin-ghost-a/usage-buckets', kind: 'tool', source: 'user', count: 2, failedCount: 1 },
    { path: '/api/plugins/plugin-ghost-org/usage-buckets', kind: 'tool', source: 'user', count: 1, failedCount: 0 },
  ]);

  const dropped: Array<[string, () => void, () => void]> = [
    ['owner', () => { r.state.userId = 'owner-b'; }, () => { r.state.userId = 'owner-a'; }],
    ['signed out', () => { r.state.authenticated = false; }, () => { r.state.authenticated = true; }],
    ['realm', () => { r.state.realm = 'cn'; }, () => { r.state.realm = 'global'; }],
    ['server root', () => { r.state.root = 'https://plugins-next.test/'; }, () => { r.state.root = `${USAGE_SERVER}/`; }],
    ['write handover', () => { r.state.writable = false; }, () => { r.state.writable = true; }],
    ['owner generation or hold', () => { r.state.key = `${r.state.key}+`; }, () => {}],
  ];
  for (const [label, change, restore] of dropped) {
    const before = r.posts().length;
    await r.call('ghost-a');
    await r.call('ghost-org');
    change();
    await r.advance();
    restore();
    await r.advance();
    assert.equal(r.posts().length, before, `${label}: buckets collected before the change are dropped, never sent later`);
  }

  const before = r.posts().length;
  await r.call('ghost-a');
  await r.call('ghost-org');
  r.state.org = 'org-b';
  await r.advance();
  assert.deepEqual(r.posts().slice(before).map(post => post.path), ['/api/plugins/plugin-ghost-a/usage-buckets'],
    'an organization bucket never goes out under another organization');
  r.state.org = 'org-a';
  await r.advance();
  assert.deepEqual(r.posts().slice(before).map(post => post.path),
    ['/api/plugins/plugin-ghost-a/usage-buckets', '/api/plugins/plugin-ghost-org/usage-buckets']);

  const cuts: Array<[string, () => void | Promise<void>, boolean]> = [
    ['hold', () => r.usage.invalidateReporting(), true],
    ['write lost without a hold', () => { r.state.writable = false; }, false],
    ['app session boundary', () => r.sessionBoundary(), true],
    ['close', () => r.usage.close(), true],
  ];
  for (const [label, cut, aborts] of cuts) {
    r.state.writable = true;
    const sent = r.posts().length;
    r.hold();
    await r.call('ghost-a');
    await r.advance();
    const inflight = r.posts().at(-1)!;
    assert.equal(r.posts().length, sent + 1, label);
    await cut();
    await r.settle();
    assert.equal(inflight.aborted === true, aborts, `${label}: a hold, a session boundary or close aborts the in-flight request at once`);
    r.release();
    await r.settle();
    r.state.writable = true;
    await r.advance();
    await r.advance();
    assert.equal(r.posts().length, sent + 1, `${label}: the cut buckets are not sent again`);
  }
  assert.equal(await r.call('ghost-a'), null, 'a closed usage core no longer meters');
  assert.equal(r.sessionListeners(), 0, 'a closed usage core stops listening for session boundaries');
});

test('usage reporting: one admission reads the consent file once and carries the identity that read granted', () => {
  const reads: Array<string | null> = [];
  let consent: string | null = 'file-1';
  let authenticated = true;
  const reporting = createHostPluginUsageReporting('owner-a', {
    api: {} as never, serverRoot: () => USAGE_SERVER,
    account: () => ({ authenticated, userId: 'owner-a', realm: 'global', organizationId: null, token: 'token-a' }),
    consent() { reads.push(consent); return consent; },
  });
  const granted = reporting.scope();
  assert.deepEqual([reads, granted?.includes('file-1')], [['file-1'], true]);
  consent = null;
  assert.equal(reporting.scope(), null, 'a refused read never falls back to the identity granted before');
  consent = 'file-2';
  authenticated = false;
  assert.equal(reporting.scope(), null, 'a signed-out account is refused without reading consent');
  authenticated = true;
  const rewritten = reporting.scope();
  assert.deepEqual([reads, rewritten?.includes('file-2'), rewritten === granted], [['file-1', null, 'file-2'], true, false]);
});

test('usage reporting: a consent file rewritten while it is being read counts as no consent', async t => {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-usage-consent-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const file = path.join(profile, 'analytics-settings.json');
  const granted = JSON.stringify(USAGE_GRANTED);
  await fs.writeFile(file, granted);
  const consent = createHostAnalyticsConsent(profile, () => true);
  const first = consent();
  assert.ok(first);
  const parse = JSON.parse;
  let rewrite: (() => void) | null = null;
  t.mock.method(JSON, 'parse', ((text: string, ...rest: []) => {
    const next = text === granted ? rewrite : null;
    if (next) {
      rewrite = null;
      next();
    }
    return parse(text, ...rest);
  }) as typeof JSON.parse);
  const replace = (text: string) => {
    writeFileSync(`${file}.next`, text);
    renameSync(`${file}.next`, file);
  };
  for (const [label, text] of [['revoked', JSON.stringify({ ...USAGE_GRANTED, analyticsEnabled: false })], ['granted again', granted]] as const) {
    replace(granted);
    rewrite = () => replace(text);
    assert.equal(consent(), null, `${label}: the value read belongs to a file that is no longer there`);
    assert.equal(rewrite, null, `${label}: the rewrite must land between the read and the second identity check`);
    const next = consent();
    assert.equal(next !== null, text === granted, label);
    assert.notEqual(next, first, label);
  }
});

function usageBucketClock(t: TestContext) {
  const now = performance.now.bind(performance);
  const arm = globalThis.setTimeout;
  const disarm = globalThis.clearTimeout;
  const armed = new Map<unknown, () => void>();
  let offset = 0;
  t.mock.method(performance, 'now', () => now() + offset);
  t.mock.method(globalThis, 'setTimeout', ((run: () => void, delay?: number, ...args: []) => {
    const timer = arm(run, delay, ...args);
    if (delay !== undefined && delay > PLUGIN_USAGE_BUCKET_MS - 1_000 && delay <= PLUGIN_USAGE_BUCKET_MS + 30_000) armed.set(timer, run);
    return timer;
  }) as typeof setTimeout);
  t.mock.method(globalThis, 'clearTimeout', ((timer: NodeJS.Timeout) => { armed.delete(timer); disarm(timer); }) as typeof clearTimeout);
  return {
    armed: () => armed.size,
    async elapse() {
      offset += USAGE_BUCKET_WINDOW_MS;
      for (const [timer, run] of [...armed]) {
        armed.delete(timer);
        disarm(timer as NodeJS.Timeout);
        run();
      }
      for (let i = 0; i < 200; i++) await new Promise(resolve => setImmediate(resolve));
    },
  };
}

async function reportingTargetQueue(t: TestContext, extra: Parameters<typeof boundTargetQueue>[1] = {}) {
  const f = await boundTargetQueue(t, extra);
  await servePluginEndpoint(f, USAGE_SERVER);
  useEnv(f.cleanup, 'XDT_TAPDB_DEV', '1');
  await fs.writeFile(path.join(f.runtime.profileDir, 'analytics-settings.json'), JSON.stringify(USAGE_GRANTED));
  const manifest = readInstalledGhostManifestSnapshot(f.installed.get('query-full')!.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
  assert.ok(manifest.ok);
  const record: PluginMarketInstallationRecord = {
    pluginId: 'plugin-query-full', ghostId: 'query-full', releaseId: 'release-query-full', version: '1.0.0', sha256: 'fixture',
    scope: 'public', organizationId: null, source: 'market', installed: true, updatedAt: '2026-12-25T00:00:00.000Z',
    serverRoot: USAGE_SERVER, rawManifestSha256: manifest.snapshot.rawManifestSha256,
  };
  const { api, requests } = usageMarket(() => USAGE_SERVER);
  const served = { ...f.runtime, identity: { ...f.runtime.identity, marketInstallation: () => record } };
  const services: HostPluginInvocationServices = { taskWriteAdmission: f.taskWriteAdmission, ...SIGNED_OUT };
  assert.ok(bindPluginInvocations(services, { plugins: () => served, market: api }));
  Object.assign(services, {
    account: { authenticated: true, realm: 'global' }, accountUser: { id: f.ownerId, orgId: null }, currentSessionToken: 'token-a',
  });
  return {
    ...f,
    reported: () => requests.filter(request => request.method === 'POST').map(request => {
      assert.deepEqual([request.path, request.token], ['/api/plugins/plugin-query-full/usage-buckets', 'token-a']);
      return request.body!.buckets.map(({ kind, count }) => [kind, count]);
    }),
    metered: () => Number(f.db.prepare('SELECT count(*) FROM plugin_usage_events').pluck().get()),
  };
}

test('usage reporting: a note cut by a hold at acceptance never reports its failed terminal and never counts twice, and unsent buckets die with the hold, the owner or the write right', async t => {
  t.after(() => commitVolatileAppSession('local', null, true));
  const clock = usageBucketClock(t);
  for (const [bucket, cutBy] of [['unsent', 'hold'], ['sent', 'hold'], ['unsent', 'next owner'],
    ['unsent', 'lost write right'], ['unsent', 'owner generation without a hold'], ['unsent', 'owner session without a hold']] as const) {
    const label = `${bucket} bucket, ${cutBy}`;
    const f = await reportingTargetQueue(t);
    let page = f.pages.get('query-full')!;
    const target = { kind: 'task', id: f.taskId };
    const call = (body: object) => page.send('send', { type: 'targets-request', ...body }) as Promise<{ ok: boolean; data: any }>;
    let turns = 0;
    f.maker.onSent(() => { turns++; });
    const terminal = () => (JSON.parse((f.db.prepare(`SELECT payload FROM plugin_task_requests
      WHERE operation = 'target' AND request_key = 'old'`).get() as { payload: string }).payload) as { terminal?: object }).terminal;
    assert.equal((await call({ kind: 'send', requestKey: 'first', target, text: 'First note' })).ok, true, label);
    await waitUntil(() => turns === 1, `${label}: the first note must start a turn`);
    const live = f.maker.getSession(f.taskId)!;
    assert.equal((await call({ kind: 'send', requestKey: 'old', target, text: 'Old note' })).data.delivery, 'queue', label);
    await waitUntil(() => f.metered() === 2 && clock.armed() === 1, `${label}: both sends must be metered into one waiting bucket`);
    const before = bucket === 'sent' ? [[['execution', 2]]] : [];
    if (bucket === 'sent') {
      await clock.elapse();
      await waitUntil(() => f.reported().length === 1, `${label}: the bucket must go out before the hold`);
    }
    assert.deepEqual(f.reported(), before, label);

    if (cutBy === 'lost write right' || cutBy === 'owner generation without a hold' || cutBy === 'owner session without a hold') {
      const session = cutBy === 'owner session without a hold';
      if (session) commitVolatileAppSession('cloud', 'next-owner');
      else if (cutBy === 'lost write right') f.state.writable = false;
      else f.state.generation++;
      assert.equal(clock.armed(), session ? 0 : 1, `${label}: only a session change drops the waiting bucket before it is due`);
      await clock.elapse();
      assert.deepEqual([f.reported(), clock.armed()], [[], 0], label);
      if (session) commitVolatileAppSession('local', null, true);
      else if (cutBy === 'lost write right') f.state.writable = true;
      else f.state.generation--;
      await clock.elapse();
      assert.deepEqual([f.reported(), clock.armed(), f.metered()], [[], 0, 2], `${label}: the old bucket stays dropped once the first owner is back`);
      await f.queue.dispose();
      await f.runtime.close();
      continue;
    }
    let armedAtHold: number | undefined;
    f.state.onReceiptRead = () => {
      f.queue.holdForDesktop(HOLD_MESSAGE);
      f.runtime.pauseForDesktop(HOLD_MESSAGE);
      armedAtHold = clock.armed();
    };
    live.emit({ type: 'done', data: { status: 'completed' } });
    await waitUntil(async () => (await f.queue.getProjection(f.taskId)).error === 'Plugin target delivery is no longer authorized',
      `${label}: the hold must cut the acceptance`);
    assert.equal(armedAtHold, 0, `${label}: the hold must drop the waiting bucket at once`);
    await waitUntil(() => !f.queue.isTurnRunning(f.taskId), `${label}: the held task must go idle`);
    await clock.elapse();
    assert.deepEqual([f.reported(), terminal()], [before, undefined], label);

    if (cutBy === 'next owner') {
      commitVolatileAppSession('cloud', 'next-owner');
      f.state.generation++;
      await f.queue.releaseDesktopHold().catch(() => false);
      await f.runtime.resumeAfterDesktop().catch(() => false);
      await clock.elapse();
      assert.deepEqual([f.reported(), clock.armed(), f.metered(), terminal()], [[], 0, 2, undefined], label);
      await f.runtime.close();
      await f.queue.dispose();
      commitVolatileAppSession('local', null, true);
      continue;
    }
    assert.equal(await f.queue.releaseDesktopHold(), true, label);
    const restarted = f.sandbox.waitForPage(f.sandbox.pages.length + 1);
    assert.equal(await f.runtime.resumeAfterDesktop(), true, label);
    page = await restarted;
    await waitUntil(() => terminal() !== undefined, `${label}: the resumed owner must settle the cut note`);
    assert.deepEqual(terminal(), { instanceId: live.instanceId, generation: live.generation, outcome: 'failed' }, label);
    assert.equal((await call({ kind: 'get', requestKey: 'old' })).data.settled, true, label);
    assert.equal((await call({ kind: 'send', requestKey: 'old', target, text: 'Old note' })).data.accepted, true, label);
    await clock.elapse();
    assert.deepEqual([f.reported(), clock.armed(), f.metered(), turns], [before, 0, 2, 1],
      `${label}: neither the recovered terminal nor a replay of the same key is usage`);

    await f.queue.resume(f.taskId);
    assert.equal((await call({ kind: 'send', requestKey: 'old-again', target, text: 'Old note' })).ok, true, label);
    await waitUntil(() => turns === 2 && f.metered() === 3 && clock.armed() === 1, `${label}: a new key must deliver and meter once`);
    f.maker.getSession(f.taskId)!.emit({ type: 'done', data: { status: 'completed' } });
    await waitUntil(() => !f.queue.isTurnRunning(f.taskId), `${label}: the new note must finish`);
    await clock.elapse();
    await waitUntil(() => f.reported().length === before.length + 1, `${label}: the new note must be reported`);
    assert.deepEqual([f.reported(), f.metered()], [[...before, [['execution', 1]]], 3], label);
    await f.queue.dispose();
    await f.runtime.close();
  }
  assertSlowFsObserved(t);
});

test('usage reporting: a note opened in its own worktree counts once, one that fails or is cut by a hold or an owner change counts nothing, and after a hold only a worktree whose task was never saved is taken back', async t => {
  t.after(() => commitVolatileAppSession('local', null, true));
  const clock = usageBucketClock(t);
  for (const cutBy of ['hold before the task is saved', 'hold while the task is saved', 'hold at acceptance', 'next owner'] as const) {
    let checkedOut: (() => void) | undefined;
    const f = await reportingTargetQueue(t, {
      worktrees: lifecycle => ({
        ...lifecycle,
        async createWorktree(request, options) {
          const result = await lifecycle.createWorktree(request, options);
          const next = checkedOut;
          checkedOut = undefined;
          next?.();
          return result;
        },
      }),
    });
    const r = targetRepository(f);
    const owned = () => r.entries().map(entry => entry.sessionId).sort();
    const usage = () => [f.metered(), clock.armed(), f.reported()];
    const [first, twin] = await Promise.all([r.send('fresh'), r.send('fresh')]);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.deepEqual(twin, first, cutBy);
    const saved = String(first.data.taskId);
    const finish = async () => {
      f.maker.getSession(saved)!.emit({ type: 'done', data: { status: 'completed' } });
      await waitUntil(() => !f.queue.isTurnRunning(saved), `${cutBy}: the running note must finish`);
    };
    await waitUntil(() => f.maker.getSession(saved)?.sent.length === 1, `${cutBy}: the note must start the worktree task`);
    assert.equal((await r.send('no-base', { baseRef: 'origin/absent' })).error?.code, 'WORKTREE_UNAVAILABLE', cutBy);
    await waitUntil(() => f.metered() === 1 && clock.armed() === 1, `${cutBy}: the opened worktree must be metered once`);
    await clock.elapse();
    await waitUntil(() => f.reported().length === 1, `${cutBy}: the opened worktree must be reported`);
    assert.deepEqual(await r.send('fresh'), first, cutBy);
    await clock.elapse();
    let counted: unknown[] = [1, 0, [[['execution', 1]]]];
    assert.deepEqual([usage(), owned()], [counted, [saved]], `${cutBy}: neither a twin, a replay nor a failed checkout is another use`);

    const hold = () => {
      f.queue.holdForDesktop(HOLD_MESSAGE);
      f.runtime.pauseForDesktop(HOLD_MESSAGE);
    };
    const cut = { target: { kind: 'project', id: r.repo }, useWorktree: true as boolean | undefined };
    if (cutBy === 'hold at acceptance') {
      Object.assign(cut, { target: { kind: 'task', id: saved }, route: undefined, useWorktree: undefined });
      assert.equal((await r.send('cut', cut)).data.delivery, 'queue');
      await waitUntil(() => f.metered() === 2 && clock.armed() === 1, 'the queued note must be metered once');
      await clock.elapse();
      await waitUntil(() => f.reported().length === 2, 'the queued note must be reported before the hold');
      counted = [2, 0, [[['execution', 1]], [['execution', 1]]]];
      f.state.onReceiptRead = hold;
      f.maker.getSession(saved)!.emit({ type: 'done', data: { status: 'completed' } });
      await waitUntil(async () => (await f.queue.getProjection(saved)).error === 'Plugin target delivery is no longer authorized',
        'the hold must cut the acceptance');
      await waitUntil(() => !f.queue.isTurnRunning(saved), 'the held task must go idle');
    } else {
      await finish();
      if (cutBy === 'hold while the task is saved') f.state.onInsert = () => { f.state.onInsert = hold; };
      else checkedOut = cutBy === 'next owner' ? () => { commitVolatileAppSession('cloud', 'next-owner'); f.state.generation++; } : hold;
      assert.equal((await r.send('cut').catch(() => ({ ok: false }))).ok, false, cutBy);
    }
    const cutTask = r.taskOf('cut');
    const present = [...new Set([saved, cutTask])].sort();
    assert.deepEqual([usage(), owned()], [counted, present], cutBy);
    const kept = cutBy === 'hold before the task is saved' ? [saved] : present;

    if (cutBy === 'next owner') {
      assert.throws(f.bind, /PLUGIN_OWNER_CHANGED/);
    } else {
      const lost = randomUUID();
      await createPluginTargetStore(f.dbClient, () => {}).reserve({
        id: 'plugin-target:lost', pluginId: installedGhostStoragePart(f.installed.get('query-full')!), requestKey: 'lost', hash: 'v2:lost',
        taskId: lost, target: { kind: 'project', id: r.repo }, approvalRevision: 'any', status: 'pending',
      });
      const exited = await f.worktrees!.createWorktree({ sessionId: lost, baseRepo: r.repo, name: 'process-exited', sourceBranch: 'main' },
        { awaitFullCheckout: true, assertWriteAllowed() {} });
      assert.equal(exited.ok, true, JSON.stringify(exited));
      assert.equal(r.entries().at(-1)!.sessionId, lost, 'recovery must reach the lost worktree after every other one');
      assert.equal(await f.queue.releaseDesktopHold(), true, cutBy);
      const restarted = f.sandbox.waitForPage(f.sandbox.pages.length + 1);
      assert.equal(await f.runtime.resumeAfterDesktop(), true, cutBy);
      const page = await restarted;
      await waitUntil(() => !owned().includes(lost), `${cutBy}: the resumed owner must take back a worktree whose task was never saved`,
        WORKTREE_RECLAIM_WAIT_MS);
      const send = (requestKey: string, extra: object = {}) => page.send('send', { type: 'targets-request', kind: 'send', requestKey,
        target: { kind: 'project', id: r.repo }, text: `Work on ${requestKey}`, route: f.route, useWorktree: true, ...extra,
      }) as Promise<{ ok: boolean; data: { accepted?: boolean }; error?: { code: string } }>;
      const replayed = await send('cut', cut);
      assert.deepEqual([replayed.error?.code, replayed.data?.accepted],
        cutBy === 'hold at acceptance' ? [undefined, true] : ['DELIVERY_UNCERTAIN', undefined], cutBy);
      assert.deepEqual((await send('fresh')).data, first.data, cutBy);
    }
    await clock.elapse();
    assert.deepEqual([owned(), r.trees().length, usage()], [kept, kept.length, counted],
      `${cutBy}: only unsaved worktrees go, and neither a cut note nor its replay is another use`);
    assert.equal(existsSync(r.row(saved).worktreePath!), true, cutBy);
    assert.equal(r.row(cutTask).worktreePath !== undefined, kept.includes(cutTask) && cutBy !== 'next owner', cutBy);
    if (cutBy === 'next owner') commitVolatileAppSession('local', null, true);
    await f.queue.dispose();
    await f.runtime.close();
  }
  assertSlowFsObserved(t);
});

test('targets-request asks tasks, targets and delegation in that order for a first delegated note and stops at a refusal', async t => {
  const prompts = capabilityPrompts();
  const f = await createQueryRuntimeFixture(t, { delegation: 'unapproved', approve: {}, capabilityPrompt: prompts.prompt });
  const page = f.pages.get('query-full')!;
  const call = (body: object) => page.send('send', { type: 'targets-request', ...body }) as Promise<{ ok: boolean; error?: { code: string } }>;
  const receipts = () => f.db.prepare("SELECT count(*) AS n FROM plugin_task_requests WHERE operation = 'target'").get();
  const delegate = (requestKey: string) => call({ kind: 'send', requestKey, target: { kind: 'bot', id: 'bot-d' }, ...DELEGATED_NOTE });

  assert.equal((await delegate('unsupported')).error?.code, 'PERMISSION_DENIED');
  assert.deepEqual(prompts.keys(), []);
  createHostReviewContextResolver({ acceptedInput: () => null });

  const sending = delegate('first');
  for (const [index, key] of ['agent:tasks', 'agent:targets'].entries()) {
    const asked = await prompts.next(index + 1);
    assert.equal(asked.key, key);
    asked.answer('granted');
  }
  const delegation = await prompts.next(3);
  assert.equal(delegation.key, 'agent:delegation');
  delegation.answer('declined');
  assert.equal((await sending).error?.code, 'PERMISSION_DENIED');
  assert.deepEqual([capabilityApprovals(f), receipts()], [[true, true, false], { n: 0 }]);

  assert.equal((await delegate('again')).error?.code, 'PERMISSION_DENIED');
  assert.equal(prompts.asked.length, 3);
  const listed = await call({ kind: 'list', targetKind: 'bot' });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual([prompts.asked.length, receipts()], [3, { n: 0 }]);
});

test('targets-request asks only tasks and targets for a plain target request and never for delegation it cannot run', async t => {
  const prompts = capabilityPrompts();
  const f = await createQueryRuntimeFixture(t, { delegation: 'unapproved', approve: {}, capabilityPrompt: prompts.prompt });
  const page = f.pages.get('query-full')!;
  const call = (body: object) => page.send('send', { type: 'targets-request', ...body }) as Promise<{ ok: boolean; data?: { delegation?: { execution: boolean } }; error?: { code: string } }>;
  const receipts = () => f.db.prepare("SELECT count(*) AS n FROM plugin_task_requests WHERE operation = 'target'").get();
  const delegate = (requestKey: string) => call({ kind: 'send', requestKey, target: { kind: 'bot', id: 'bot-d' }, ...DELEGATED_NOTE });

  const listing = call({ kind: 'list', targetKind: 'bot' });
  const tasks = await prompts.next(1);
  assert.equal(tasks.key, 'agent:tasks');
  tasks.answer('granted');
  const targets = await prompts.next(2);
  assert.equal(targets.key, 'agent:targets');
  targets.answer('granted');
  assert.equal((await listing).ok, true);
  assert.equal((await call({ kind: 'capabilities' })).data?.delegation?.execution, false);
  assert.equal((await delegate('unsupported')).error?.code, 'UNSUPPORTED_CAPABILITY');
  assert.deepEqual([prompts.keys(), capabilityApprovals(f), receipts()], [['agent:tasks', 'agent:targets'], [true, true, false], { n: 0 }]);

  createHostReviewContextResolver({ acceptedInput: () => null });
  assert.equal((await call({ kind: 'capabilities' })).data?.delegation?.execution, true);
  assert.equal((await call({ kind: 'list', targetKind: 'bot' })).ok, true);
  assert.equal(prompts.asked.length, 2);
  const sending = delegate('withdrawn');
  const delegation = await prompts.next(3);
  assert.equal(delegation.key, 'agent:delegation');
  delegation.answer('withdrawn');
  assert.equal((await sending).error?.code, 'PERMISSION_DENIED');
  assert.deepEqual([capabilityApprovals(f), receipts()], [[true, true, false], { n: 0 }]);
});

test('targets-request opens a project task on its route and permission, delivers the first note once and refuses what Host cannot run', async t => {
  const titles: Array<[string, string, unknown]> = [];
  const f = await boundTargetQueue(t, { taskTitle(...args) { titles.push(args); } });
  const pluginId = installedGhostStoragePart(f.installed.get('query-full')!);
  const projectDir = normalizeWorkingDirForStorage(path.join(f.profile, 'repo-target'))!;
  await fs.mkdir(projectDir, { recursive: true });
  f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(projectDir, 8000);
  const send = (requestKey: string, text: string, extra: object = {}) => f.call({
    kind: 'send', requestKey, target: { kind: 'project', id: projectDir }, text, route: f.route, ...extra,
  });
  const pluginSessions = () => (f.db.prepare("SELECT count(*) AS n FROM sessions WHERE source = 'plugin'").get() as { n: number }).n;
  const opened = pluginSessions();
  const row = (id: string) => ({ ...f.db.prepare(`SELECT source, title, working_dir AS workingDir, workspace_kind AS workspace,
    permission_mode AS mode, agent_kind AS agent, provider_id AS provider, model FROM sessions WHERE id = ?`).get(id) as Record<string, unknown> });

  for (const [extra, code] of [
    [{ route: undefined }, 'UNSUPPORTED_CAPABILITY'],
    [{ route: { ...f.route, modelGroup: 'fast' } }, 'UNSUPPORTED_CAPABILITY'],
    [{ route: { ...f.route, agentDeviceId: 'device-1' } }, 'UNSUPPORTED_CAPABILITY'],
    [{ route: { ...f.route, agentKind: 'acp', providerId: 'acp-plugin:x' } }, 'UNSUPPORTED_CAPABILITY'],
    [{ delivery: 'steer' }, 'INVALID_PARAMS'],
    [{ autoTitle: true, title: 'Both' }, 'INVALID_PARAMS'],
    [{ permissionMode: 'auto' }, 'PERMISSION_DENIED'],
    [{ target: { kind: 'project', id: path.join(f.profile, 'unlisted') } }, 'TARGET_UNAVAILABLE'],
    [{ useWorktree: true }, 'UNSUPPORTED_CAPABILITY'],
    [{ useWorktree: true, baseRef: 'main' }, 'UNSUPPORTED_CAPABILITY'],
    [{ baseRef: 'main' }, 'INVALID_PARAMS'],
    [{ useWorktree: 'yes' }, 'INVALID_PARAMS'],
  ] as const) {
    assert.equal((await send('refused', 'Nope', extra)).error?.code, code, JSON.stringify(extra));
  }
  assert.deepEqual([f.receipts(), pluginSessions()], [{ n: 0 }, opened]);

  for (const [index, cut] of [
    () => { f.state.writable = false; }, () => { f.state.generation++; }, () => { f.queue.holdForDesktop(HOLD_MESSAGE); },
  ].entries()) {
    f.state.onInsert = () => { f.state.onInsert = cut; };
    const lost = await send(`lost-${index}`, 'Never delivered');
    assert.equal(lost.ok, false, JSON.stringify(lost));
    assert.equal(f.state.onInsert, undefined);
    f.state.writable = true;
    if (f.queue.isHeldForDesktop()) assert.equal(await f.queue.releaseDesktopHold(), true);
    assert.equal((await send(`lost-${index}`, 'Never delivered')).error?.code, 'DELIVERY_UNCERTAIN');
  }
  assert.equal(f.maker.sessions.size, 0);

  writePluginTaskConfig(pluginId, { permissionMode: 'auto' });
  const first = await send('first', 'Start in the repo', { title: 'Repo run', permissionMode: 'auto' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const taskId = String(first.data.taskId);
  assert.deepEqual(first.data, { taskId, accepted: true, delivery: 'queue' });
  assert.notEqual(taskId, f.taskId);
  assert.deepEqual(row(taskId), {
    source: 'plugin', title: 'Repo run', workingDir: projectDir, workspace: 'project',
    mode: 'auto', agent: 'cc', provider: 'xd', model: 'claude-sonnet-4-6',
  });
  assert.deepEqual(f.db.prepare("SELECT count(*) AS n FROM plugin_task_requests WHERE operation = 'create' AND request_key = ?")
    .get(`target-project:${taskId}`), { n: 1 });
  await waitUntil(() => f.maker.getSession(taskId)?.sent.length === 1, 'the first note must start the project task');
  const live = f.maker.getSession(taskId)!;
  assert.equal(live.workDir, projectDir);
  assert.match(JSON.stringify(live.sent), /Start in the repo/);
  assert.deepEqual(await send('first', 'Start in the repo', { title: 'Repo run', permissionMode: 'auto' }), first);
  assert.equal((await send('first', 'Edited', { title: 'Repo run', permissionMode: 'auto' })).error?.code, 'REQUEST_KEY_CONFLICT');
  await waitUntil(() => (f.db.prepare('SELECT last_used_at AS at FROM recent_workdirs WHERE path = ?').get(projectDir) as { at: number }).at > 8000,
    'the project moves up in recent folders');
  live.emit({ type: 'done', data: { status: 'completed' } });
  await waitUntil(async () => (await f.call({ kind: 'get', requestKey: 'first' })).data.settled === true, 'the project note settles with its turn');
  assert.deepEqual(titles, []);

  const named = await send('named', 'Name this from the note', { autoTitle: true });
  assert.equal(named.ok, true, JSON.stringify(named));
  const namedId = String(named.data.taskId);
  assert.deepEqual([row(namedId).title, row(namedId).mode], [DEFAULT_DRAFT_SESSION_TITLE, 'auto']);
  await waitUntil(() => titles.length === 1, 'an automatic title must be scheduled');
  assert.deepEqual(titles, [[namedId, 'Name this from the note', 'claude-code']]);
  await waitUntil(() => f.maker.getSession(namedId)?.sent.length === 1, 'the named note must reach its task');

  const create = f.maker.createSession;
  const receiptTask = (requestKey: string) => (f.db.prepare(`SELECT json_extract(payload, '$.taskId') AS id
    FROM plugin_task_requests WHERE operation = 'target' AND request_key = ?`).get(requestKey) as { id: string } | undefined)?.id;
  let beforeStart: { requestKey: string; change(id: string): void } | undefined;
  f.maker.createSession = async (opts: Parameters<typeof create>[0]) => {
    const pending = beforeStart;
    if (pending && receiptTask(pending.requestKey) === opts.id) {
      beforeStart = undefined;
      pending.change(opts.id);
    }
    return create(opts);
  };
  for (const [requestKey, change] of [
    ['lowered', () => { writePluginTaskConfig(pluginId, { permissionMode: 'ask' }); }],
    ['archived', (id: string) => { f.db.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(id); }],
  ] as const) {
    writePluginTaskConfig(pluginId, { permissionMode: 'auto' });
    beforeStart = { requestKey, change };
    const stopped = await send(requestKey, 'Never dispatched', { permissionMode: 'auto' });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    const stoppedId = String(stopped.data.taskId);
    await waitUntil(async () => beforeStart === undefined && Boolean((await f.queue.getProjection(stoppedId)).error),
      `${requestKey} must stop before the agent`);
    assert.equal(f.maker.getSession(stoppedId)?.sent.length ?? 0, 0);
  }
  assert.equal(JSON.stringify([...f.maker.sessions.values()].map(item => item.sent)).includes('Never'), false);
  assertSlowFsObserved(t);
});

function targetRepository(f: Awaited<ReturnType<typeof boundTargetQueue>>) {
  const root = path.join(f.profile, 'target-repositories');
  const origin = path.join(root, 'origin.git');
  const repo = normalizeWorkingDirForStorage(path.join(root, 'app'))!;
  mkdirSync(repo, { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
  { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(path.join(repo, 'app.txt'), 'main\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'main');
  git(repo, 'checkout', '-q', '-b', 'topic');
  writeFileSync(path.join(repo, 'app.txt'), 'topic\n');
  git(repo, 'commit', '-q', '-am', 'topic');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main', 'topic');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'branch', '-q', '-D', 'topic');
  f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(repo, 8000);
  const original = () => [git(repo, 'rev-parse', 'HEAD'), git(repo, 'branch', '--show-current'),
    git(repo, 'status', '--porcelain', '--untracked-files=no'), readFileSync(path.join(repo, 'app.txt'), 'utf8')];
  const before = original();
  const trees = () => git(repo, 'worktree', 'list', '--porcelain').split('\n')
    .filter(line => line.startsWith('worktree ')).map(line => line.slice(9)).filter(tree => tree !== repo);
  const branches = () => git(repo, 'branch', '--format=%(refname:short)').split('\n').filter(name => name !== 'main');
  return {
    repo, origin, git, trees, branches,
    entries: () => readWorktreesForRead(f.profile),
    clean: () => ({ trees: trees(), branches: branches(), entries: readWorktreesForRead(f.profile), untouched: isDeepStrictEqual(original(), before) }),
    send: (requestKey: string, extra: object = {}) => f.call({
      kind: 'send', requestKey, target: { kind: 'project', id: repo }, text: `Work on ${requestKey}`, route: f.route, useWorktree: true, ...extra,
    }),
    row: (id: unknown) => ({ ...f.db.prepare(`SELECT working_dir AS workingDir, worktree_path AS worktreePath, project_dir AS projectDir,
      workspace_kind AS workspace FROM sessions WHERE id = ?`).get(id) as Record<string, string> }),
    taskOf: (requestKey: string) => (f.db.prepare(`SELECT json_extract(payload, '$.taskId') AS id FROM plugin_task_requests
      WHERE operation = 'target' AND request_key = ?`).get(requestKey) as { id: string }).id,
  };
}

const NOTHING_LEFT = { trees: [], branches: [], entries: [], untouched: true };

test('targets-request opens each project task in its own managed worktree from the requested base and reports a stale one', async t => {
  const f = await boundTargetQueue(t, { worktrees: lifecycle => lifecycle });
  const r = targetRepository(f);
  const topic = r.git(r.repo, 'rev-parse', 'refs/remotes/origin/topic');

  const [first, twin] = await Promise.all([r.send('fresh', { baseRef: ' origin/topic ' }), r.send('fresh', { baseRef: ' origin/topic ' })]);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(twin, first);
  assert.deepEqual(first.data, { taskId: first.data.taskId, accepted: true, delivery: 'queue' });
  const [tree] = r.trees();
  assert.deepEqual([r.trees().length, r.entries().map(entry => entry.sessionId)], [1, [first.data.taskId]]);
  assert.deepEqual(r.row(first.data.taskId), { workingDir: tree, worktreePath: tree, projectDir: r.repo, workspace: 'project' });
  assert.deepEqual([r.git(tree!, 'rev-parse', 'HEAD'), readFileSync(path.join(tree!, 'app.txt'), 'utf8')], [topic, 'topic\n']);
  await waitUntil(() => f.maker.getSession(String(first.data.taskId))?.sent.length === 1, 'the note must start the worktree task');
  assert.equal(f.maker.getSession(String(first.data.taskId))!.workDir, tree);
  assert.deepEqual(await r.send('fresh', { baseRef: 'origin/topic' }), first);
  assert.equal((await r.send('fresh', { baseRef: 'origin/main' })).error?.code, 'REQUEST_KEY_CONFLICT');
  assert.equal((await r.send('fresh', { useWorktree: false })).error?.code, 'REQUEST_KEY_CONFLICT');
  assert.equal(r.trees().length, 1);

  const nested = normalizeWorkingDirForStorage(path.join(r.repo, 'packages', 'web'))!;
  mkdirSync(nested, { recursive: true });
  f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(nested, 7000);
  const inner = await r.send('nested', { target: { kind: 'project', id: nested } });
  assert.equal(inner.ok, true, JSON.stringify(inner));
  assert.deepEqual([r.row(inner.data.taskId).projectDir, r.trees().length], [nested, 2]);

  r.git(r.origin, 'update-ref', '-d', 'refs/heads/topic');
  const gone = await r.send('gone', { baseRef: 'origin/topic' });
  assert.equal(gone.data.worktreeBaseStaleReason, 'not-on-remote', JSON.stringify(gone));
  r.git(r.repo, 'remote', 'set-url', 'origin', path.join(f.profile, 'missing.git'));
  const offline = await r.send('offline', { baseRef: 'origin/topic' });
  assert.equal(offline.data.worktreeBaseStaleReason, 'fetch-failed', JSON.stringify(offline));
  const implicit = await r.send('implicit');
  assert.deepEqual(implicit.data, { taskId: implicit.data.taskId, accepted: true, delivery: 'queue' });
  for (const [requestKey, reply, extra] of [['gone', gone, { baseRef: 'origin/topic' }], ['offline', offline, { baseRef: 'origin/topic' }], ['implicit', implicit, {}]] as const) {
    assert.deepEqual(await r.send(requestKey, extra), reply, requestKey);
    const read = (await f.call({ kind: 'get', requestKey })).data;
    assert.deepEqual([read.status, read.taskId, read.worktreeBaseStaleReason],
      ['accepted', reply.data.taskId, reply.data.worktreeBaseStaleReason], requestKey);
    const own = r.row(reply.data.taskId);
    assert.equal(r.git(own.workingDir!, 'rev-parse', 'HEAD'), requestKey === 'implicit' ? r.git(r.repo, 'rev-parse', 'HEAD') : topic, requestKey);
  }
  assert.deepEqual([r.trees().length, new Set(r.trees()).size, r.clean().untouched], [5, 5, true]);
  assertSlowFsObserved(t);
});

test('targets-request reports a worktree it cannot create and never starts the task in the project folder', async t => {
  const f = await boundTargetQueue(t, { worktrees: lifecycle => lifecycle });
  const r = targetRepository(f);
  const plain = normalizeWorkingDirForStorage(path.join(f.profile, 'plain-project'))!;
  await fs.mkdir(plain);
  f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(plain, 9000);
  const opened = f.db.prepare('SELECT count(*) AS n FROM sessions').get();
  for (const [requestKey, extra] of [
    ['no-base', { baseRef: 'origin/absent' }],
    ['no-repository', { target: { kind: 'project', id: plain } }],
  ] as const) {
    const failed = await r.send(requestKey, extra);
    assert.equal(failed.error?.code, 'WORKTREE_UNAVAILABLE', JSON.stringify(failed));
    assert.equal((await r.send(requestKey, extra)).error?.code, 'DELIVERY_UNCERTAIN', requestKey);
  }
  assert.deepEqual([r.clean(), f.db.prepare('SELECT count(*) AS n FROM sessions').get(), f.maker.sessions.size], [NOTHING_LEFT, opened, 0]);
  assert.deepEqual(await fs.readdir(plain), []);
  assertSlowFsObserved(t);
});

test('targets-request takes back the worktree of a project task that was never saved and keeps the one that was', async t => {
  let created: ((sessionId: string) => unknown) | undefined;
  let removing: (() => Promise<void>) | undefined;
  const f = await boundTargetQueue(t, {
    worktrees: lifecycle => ({
      ...lifecycle,
      async discardPrecreatedWorktree(sessionId, worktreePath, options) {
        assert.equal(options?.reclaimOrphanedRuntimeLeases, true);
        await removing?.();
        return lifecycle.discardPrecreatedWorktree(sessionId, worktreePath, options);
      },
      async createWorktree(request, options) {
        assert.equal(options?.awaitFullCheckout, true);
        const result = await lifecycle.createWorktree(request, options);
        const next = created;
        created = undefined;
        await next?.(request.sessionId);
        return result;
      },
    }),
  });
  const r = targetRepository(f);
  const pluginId = installedGhostStoragePart(f.installed.get('query-full')!);
  for (const [requestKey, code, change, replay] of [
    ['cancelled', 'SUPERSEDED', () => f.call({ kind: 'cancel', requestKey: 'cancelled' }), 'SUPERSEDED'],
    ['removed', 'TARGET_UNAVAILABLE', () => f.db.prepare('DELETE FROM recent_workdirs WHERE path = ?').run(r.repo), 'DELIVERY_UNCERTAIN'],
    ['lowered', 'PERMISSION_DENIED', () => writePluginTaskConfig(pluginId, { permissionMode: 'ask' }), 'DELIVERY_UNCERTAIN'],
  ] as const) {
    f.db.prepare('INSERT OR IGNORE INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(r.repo, 8000);
    writePluginTaskConfig(pluginId, { permissionMode: 'auto' });
    let seen = 0;
    created = sessionId => {
      seen = r.entries().filter(entry => entry.sessionId === sessionId && existsSync(entry.path)).length;
      return change();
    };
    const extra = { baseRef: 'origin/topic', ...(requestKey === 'lowered' ? { permissionMode: 'auto' } : {}) };
    const stopped = await r.send(requestKey, extra);
    assert.deepEqual([stopped.error?.code, seen], [code, 1], `${requestKey} ${JSON.stringify(stopped)}`);
    assert.deepEqual([r.clean(), r.row(r.taskOf(requestKey))], [NOTHING_LEFT, {}], requestKey);
    if (requestKey === 'removed') f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(r.repo, 8000);
    assert.equal((await r.send(requestKey, extra)).error?.code, replay, requestKey);
  }

  let lock = '';
  let locked = false;
  created = async sessionId => {
    const entry = r.entries().find(item => item.sessionId === sessionId)!;
    lock = path.join(os.tmpdir(), `cindy-worktree-${process.getuid?.() ?? 0}-${worktreeResourceId(await physicalWorktreeKey(entry.path))}.lock`);
    assert.equal(existsSync(lock), false);
  };
  f.state.onInsert = () => { f.state.onInsert = () => { locked = existsSync(lock); f.state.generation++; }; };
  assert.equal((await r.send('saved')).ok, false);
  assert.equal(locked, true, 'the task must be saved while its worktree is locked against removal');
  const saved = r.taskOf('saved');
  const [tree] = r.trees();
  assert.deepEqual([r.row(saved).worktreePath, r.entries().map(entry => entry.sessionId)], [tree, [saved]]);
  const lost = randomUUID();
  await createPluginTargetStore(f.dbClient, () => {}).reserve({
    id: 'plugin-target:lost', pluginId, requestKey: 'lost', hash: 'v2:lost', taskId: lost,
    target: { kind: 'project', id: r.repo }, approvalRevision: 'any', status: 'pending',
  });
  const exited = await f.worktrees!.createWorktree(
    { sessionId: lost, baseRepo: r.repo, name: 'process-exited', sourceBranch: 'main' },
    { awaitFullCheckout: true, assertWriteAllowed() {} });
  assert.equal(exited.ok, true, JSON.stringify(exited));
  assert.equal(r.trees().length, 2);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  removing = () => { reached.resolve(); return release.promise; };
  f.bind();
  await reached.promise;
  let disabled = false;
  void f.runtime.setEnabled(pluginId, false).then(() => { disabled = true; });
  await waitUntil(() => disabled, 'turning a plugin off must not wait for worktree cleanup');
  f.queue.holdForDesktop(HOLD_MESSAGE);
  f.runtime.pauseForDesktop(HOLD_MESSAGE);
  assert.equal(await f.queue.releaseDesktopHold(), true);
  let resumed = false;
  const resuming = f.runtime.resumeAfterDesktop().then(ok => { resumed = true; return ok; });
  for (let i = 0; i < 200; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([resumed, r.trees().length], [false, 2], 'a hold must wait for the removal that already started');
  removing = undefined;
  release.resolve();
  assert.equal(await resuming, true);
  await waitUntil(() => r.entries().length === 1 && r.branches().length === 1, 'the next start must take back a worktree whose task was never saved',
    WORKTREE_RECLAIM_WAIT_MS);
  assert.deepEqual([r.trees(), r.entries().map(entry => entry.sessionId)], [[tree], [saved]]);
  assertSlowFsObserved(t);
});

test('targets-request leaves a worktree cut by a profile hold untouched until the same owner resumes', async t => {
  for (const phase of ['checkout', 'created'] as const) {
    let cut: (() => void) | undefined;
    let interrupted: boolean | undefined;
    const f = await boundTargetQueue(t, {
      worktrees: lifecycle => ({
        ...lifecycle,
        async createWorktree(request, options) {
          const fire = () => {
            const next = cut;
            cut = undefined;
            if (!next) return;
            next();
            interrupted = options?.signal?.aborted;
          };
          const result = await lifecycle.createWorktree(request, { ...options, assertWriteAllowed() {
            if (phase === 'checkout' && r.entries().some(entry => existsSync(path.join(entry.path, '.git')))) fire();
            options?.assertWriteAllowed?.();
          } });
          if (phase === 'created') fire();
          return result;
        },
      }),
    });
    const r = targetRepository(f);
    cut = () => {
      f.queue.holdForDesktop(HOLD_MESSAGE);
      f.runtime.pauseForDesktop(HOLD_MESSAGE);
    };
    const stopped = await r.send('held', { baseRef: 'origin/topic' }).catch(error => ({ ok: false, error }));
    assert.deepEqual([stopped.ok, interrupted], [false, true], phase);
    const taskId = r.taskOf('held');
    assert.deepEqual([r.entries().map(entry => entry.sessionId), r.trees().length, r.row(taskId)], [[taskId], 1, {}], phase);
    f.bind();
    for (let i = 0; i < 200; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([r.entries().length, r.trees().length], [1, 1], `${phase}: nothing is removed while the profile is held`);
    assert.equal(await f.queue.releaseDesktopHold(), true, phase);
    const restarted = f.sandbox.waitForPage(f.sandbox.pages.length + 1);
    assert.equal(await f.runtime.resumeAfterDesktop(), true, phase);
    const page = await restarted;
    await waitUntil(() => r.entries().length === 0 && r.branches().length === 0, `${phase}: the resumed owner must take the worktree back`,
      WORKTREE_RECLAIM_WAIT_MS);
    assert.deepEqual(r.clean(), NOTHING_LEFT, phase);
    const again = await page.send('send', { type: 'targets-request', kind: 'send', requestKey: 'held-again',
      target: { kind: 'project', id: r.repo }, text: 'Work again', route: f.route, useWorktree: true, baseRef: 'origin/topic' }) as { ok: boolean };
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(r.trees().length, 1, phase);
    await f.queue.dispose();
    await f.runtime.close();
  }
  for (const phase of ['rebound', 'closed'] as const) {
    let cut: (() => unknown) | undefined;
    let interrupted: boolean | undefined;
    const f = await boundTargetQueue(t, {
      worktrees: lifecycle => ({
        ...lifecycle,
        createWorktree: (request, options) => lifecycle.createWorktree(request, { ...options, assertWriteAllowed() {
          const next = r.entries().some(entry => existsSync(path.join(entry.path, '.git'))) ? cut : undefined;
          if (next) {
            cut = undefined;
            next();
            interrupted = options?.signal?.aborted;
          }
          options?.assertWriteAllowed?.();
        } }),
      }),
    });
    const r = targetRepository(f);
    cut = phase === 'rebound' ? f.bind : () => void f.runtime.close();
    const stopped = await r.send('cut').catch(() => ({ ok: false }));
    assert.deepEqual([stopped.ok, interrupted, r.row(r.taskOf('cut'))], [false, true, {}], phase);
    if (phase === 'rebound') assert.deepEqual(r.clean(), NOTHING_LEFT);
    await f.queue.dispose();
    await f.runtime.close();
  }
  assertSlowFsObserved(t);
});

test('target worktree recovery only takes back unsaved project tasks of the current owner', async t => {
  const f = await createQueryRuntimeFixture(t);
  const store = createPluginTargetStore(f.dbClient, () => {});
  const project = { kind: 'project', id: '/fixture/repo' } as const;
  const owner = 'owner-a';
  const entry = (sessionId: string, dataOwnerId: string | undefined = owner) => ({
    sessionId, name: sessionId, path: `/fixture/repo/.cindy-worktrees/${sessionId}`, baseRepo: project.id,
    branch: `cindy/${sessionId}`, sourceBranch: 'main', createdAt: '2026-12-25T00:00:00.000Z',
    ...(dataOwnerId ? { ownerStamp: { dataOwnerId } } : {}),
  });
  const reserve = async (taskId: string, target: PluginTargetReceipt['target'] = project) => {
    await store.reserve({ id: `plugin-target:${taskId}`, pluginId: 'plugin', requestKey: taskId, hash: 'v2:x', taskId, target, approvalRevision: 'r', status: 'pending' });
  };
  for (const id of ['pending', 'cancelled', 'accepted', 'saved', 'receipt-only', 'other-owner', 'unstamped']) await reserve(id);
  await reserve('task-target', { kind: 'task', id: 'task-target' });
  await store.cancel('plugin', 'cancelled');
  await store.accept('plugin-target:accepted', 'queue');
  const save = (id: string) => f.db.prepare(`INSERT INTO sessions (id, title, model, effort, permission_mode, status, source, agent_kind,
    workspace_kind, created_at, updated_at) VALUES (?, 'Saved', 'm', 'high', 'ask', 'deleted', 'plugin', 'cc', 'project', 1, 1)`).run(id);
  save('saved');
  f.db.prepare(`INSERT INTO plugin_task_requests (id, plugin_id, operation, target_id, request_key, fingerprint, payload, revision, created_at)
    VALUES ('receipt-only', 'plugin', 'create', '', 'target-project:receipt-only', 'x', '{}', 0, 1)`).run();
  let entries = [...['pending', 'cancelled', 'accepted', 'saved', 'receipt-only', 'no-receipt', 'task-target'].map(id => entry(id)),
    entry('other-owner', 'owner-b'), { ...entry('unstamped'), ownerStamp: undefined }];
  const removed: string[] = [];
  let current = owner;
  let writable = true;
  let beforeRemove: ((id: string) => void) | undefined;
  const refused: string[] = [];
  let prepare = async (): Promise<PrepareHandoffWorktreeResult> => ({ ok: false, message: 'no base' });
  const execution = {
    sessionCreated() {},
    capture: () => () => { if (!writable) throw new Error('held'); },
    worktrees: {
      ownerId: () => current,
      entries: () => entries,
      prepare: () => prepare(),
      async discard(item: { sessionId: string }, options: { ownerId: string; assertWriteAllowed(): void; canRemove(): Promise<boolean> }) {
        assert.equal(options.ownerId, current);
        beforeRemove?.(item.sessionId);
        try { options.assertWriteAllowed(); } catch (error) { refused.push(item.sessionId); throw error; }
        if (!await options.canRemove()) return { status: 'preserved', reason: 'claimed' };
        removed.push(item.sessionId);
        entries = entries.filter(other => other.sessionId !== item.sessionId);
        return { status: 'discarded' };
      },
    },
  };
  const worktrees = createHostPluginTargetWorktrees({
    execution: () => execution,
    captureTaskDb: check => { check(); return { client: f.dbClient, check }; },
    projects: async () => [{ kind: 'project', id: project.id, label: 'repo', detail: project.id }],
  });
  writable = false;
  await worktrees.recover();
  assert.deepEqual(removed, []);
  writable = true;
  await worktrees.recover();
  assert.deepEqual(removed, ['pending', 'cancelled']);

  removed.length = 0;
  current = 'owner-b';
  await worktrees.recover();
  assert.deepEqual(removed, ['other-owner']);

  removed.length = 0;
  current = owner;
  await reserve('late');
  entries = [entry('late')];
  beforeRemove = save;
  await worktrees.recover();
  assert.deepEqual([removed, entries.length], [[], 1]);

  await reserve('held');
  entries = [entry('held')];
  beforeRemove = () => { writable = false; };
  await worktrees.recover();
  assert.deepEqual([removed, refused], [[], ['held']]);
  writable = true;
  beforeRemove = undefined;

  await reserve('building');
  const checkout = Promise.withResolvers<void>();
  const built = { ok: true as const, sessionId: 'building', meta: entry('building'), staleBaseReason: 'fetch-failed' };
  prepare = async () => { entries = [entry('building')]; await checkout.promise; return built; };
  const opened: unknown[] = [];
  const open = async (place: unknown) => { opened.push(place); };
  const building = worktrees.create({ taskId: 'building', project: project.id }, () => {}, open);
  await worktrees.recover();
  assert.deepEqual([removed, entries.length], [[], 1], 'recovery must leave a worktree that is still being created');
  checkout.resolve();
  assert.equal(await building, undefined, 'a stale default base is not reported when no base was asked for');
  const place = { workingDir: built.meta.path, projectDir: project.id, worktreePath: built.meta.path };
  assert.deepEqual(opened, [place]);
  prepare = async () => built;
  assert.deepEqual(await worktrees.create({ taskId: 'based', project: project.id, baseRef: 'origin/topic' }, () => {}, open), { staleBaseReason: 'fetch-failed' });

  let revoked = false;
  prepare = async () => { revoked = true; return { ok: false, message: 'no base' }; };
  await assert.rejects(worktrees.create({ taskId: 'revoked', project: project.id }, () => { if (revoked) throw new Error('plugin revoked'); }, open), /plugin revoked/);
  assert.equal(opened.length, 2);
});

test('tasks-request serves own tasks, runs, messages, and single-writer setHidden with isolation and write-authority fences', async t => {
  let profileHeld = false;
  let writable = true;
  const maintenance = {
    closed: false,
    assertAccepting() {
      if (this.closed) throw new Error('MAINTENANCE');
    },
  };
  let observeSql: ((sql: string) => void) | undefined;
  const f = await createQueryRuntimeFixture(t, {
    onStatement: sql => observeSql?.(sql),
    plugins: [
      {
        id: 'task-owner-a',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'task-owner-a', name: 'Task Owner A',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { tasks: true, targets: true, hiddenTasks: true },
        },
      },
      {
        id: 'task-owner-b',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'task-owner-b', name: 'Task Owner B',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { tasks: true },
        },
      },
    ],
    isProfileHeld: () => profileHeld,
    assertWritable: () => { if (!writable) throw new Error('READ_ONLY'); },
    maintenance,
  });

  const pluginA = installedGhostStoragePart(f.installed.get('task-owner-a')!);
  const pluginB = installedGhostStoragePart(f.installed.get('task-owner-b')!);
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, model, effort, fast_mode, permission_mode, plan_mode_enabled, provider_id, source, status, created_at, updated_at, hidden_at)
    VALUES
      ('ptask-1', 'cc', 'Task One', 'claude-sonnet-4-6', '', 0, 'ask', 0, 'anthropic', 'plugin', 'active', 1000, 1000, NULL),
      ('ptask-2', 'codex', 'Task Two', 'gpt-5', 'medium', 0, 'ask', 0, 'openai', 'plugin', 'active', 2000, 2000, 2000),
      ('ptask-revoked', 'cc', 'Revoked Task', 'claude-sonnet-4-6', '', 0, 'ask', 0, 'anthropic', 'plugin', 'active', 3000, 3000, NULL),
      ('ptask-other', 'cc', 'Other Plugin Task', 'claude-sonnet-4-6', '', 0, 'ask', 0, 'anthropic', 'plugin', 'active', 4000, 4000, NULL)
  `).run();
  f.db.prepare(`
    INSERT INTO plugin_task_requests (id, plugin_id, operation, target_id, request_key, fingerprint, payload, revision, created_at)
    VALUES
      ('ptask-1', ?, 'create', 'ptask-1', 'rk-1', 'fp-1', '{}', 0, 1000),
      ('ptask-2', ?, 'create', 'ptask-2', 'rk-2', 'fp-2', '{}', 0, 2000),
      ('ptask-revoked', ?, 'create', 'ptask-revoked', 'rk-r', 'fp-r', '{"ownershipRevoked":true}', 0, 3000),
      ('ptask-other', ?, 'create', 'ptask-other', 'rk-b', 'fp-b', '{}', 0, 4000),
      ('run-1', ?, 'send', 'ptask-1', 'srk-1', 'sfp-1', '{"runId":"run-1","taskId":"ptask-1","inputMessageId":"plugin-task:run-1","status":"completed","acceptedAt":1500,"acceptedConfig":{"agentKind":"cc","providerId":"anthropic","model":"claude-sonnet-4-6","effort":"","fastMode":false},"acceptedModelGroup":"internal-grp","imLaneRevision":9,"usage":{"status":"unavailable","reason":"n/a"}}', 0, 1500),
      ('run-im-hidden', ?, 'send', 'ptask-1', 'srk-im', 'sfp-im', '{"runId":"run-im-hidden","taskId":"ptask-1","inputMessageId":"plugin-task:run-im","status":"completed","acceptedAt":1600,"imAdmission":{"botId":"b1","routeKey":"r1"},"acceptedConfig":{"agentKind":"cc","providerId":"anthropic","model":"claude-sonnet-4-6","effort":"","fastMode":false},"usage":{"status":"unavailable","reason":"n/a"}}', 0, 1600)
  `).run(pluginA, pluginA, pluginA, pluginB, pluginA, pluginA);
  f.db.prepare(`
    INSERT INTO messages (id, client_id, session_id, role, content, created_at, agent_meta)
    VALUES
      ('tm-1', 'plugin-task:run-1', 'ptask-1', 'user', '[{"type":"text","text":"Start work"}]', 1500, NULL),
      ('tm-2', 'cid-tm-2', 'ptask-1', 'assistant', '[{"type":"text","text":"Progress update"}]', 1550, '{"pluginProgressInputId":"plugin-task:run-1"}'),
      ('tm-3', 'cid-tm-3', 'ptask-1', 'assistant', '[{"type":"text","text":"Other turn"}]', 1700, NULL)
  `).run();

  const pageA = f.pages.get('task-owner-a')!;
  const pageB = f.pages.get('task-owner-b')!;

  const capsA = await pageA.send('send', { type: 'tasks-request', kind: 'capabilities' }) as {
    ok: boolean;
    data: { operations: string[]; hiddenTasks: boolean };
  };
  assert.equal(capsA.ok, true);
  assert.deepEqual(capsA.data.operations, [...HOST_PLUGIN_TASK_OPERATIONS, 'models']);
  assert.equal(capsA.data.hiddenTasks, true);

  const capsB = await pageB.send('send', { type: 'tasks-request', kind: 'capabilities' }) as {
    ok: boolean;
    data: { hiddenTasks: boolean };
  };
  assert.equal(capsB.ok, true);
  assert.equal(capsB.data.hiddenTasks, false);

  const list1 = await pageA.send('send', { type: 'tasks-request', kind: 'list', limit: 1 }) as {
    ok: boolean;
    data: { items: Array<{ taskId: string }>; nextCursor: string | null };
  };
  assert.equal(list1.ok, true);
  assert.deepEqual(list1.data.items.map(item => item.taskId), ['ptask-1']);
  assert.equal(list1.data.nextCursor, 'ptask-1');

  const list2 = await pageA.send('send', { type: 'tasks-request', kind: 'list', after: list1.data.nextCursor!, limit: 10 }) as {
    ok: boolean;
    data: { items: Array<{ taskId: string; hidden: boolean }>; nextCursor: string | null };
  };
  assert.equal(list2.ok, true);
  assert.deepEqual(list2.data.items.map(item => item.taskId), ['ptask-2']);
  assert.equal(list2.data.items[0]!.hidden, true);

  const crossGet = await pageA.send('send', { type: 'tasks-request', kind: 'get', taskId: 'ptask-other' }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(crossGet.ok, false);
  assert.equal(crossGet.error.code, 'TASK_NOT_FOUND');

  const runRes = await pageA.send('send', { type: 'tasks-request', kind: 'getRun', runId: 'run-1' }) as {
    ok: boolean;
    data: Record<string, unknown>;
  };
  assert.equal(runRes.ok, true);
  assert.equal(runRes.data.runId, 'run-1');
  assert.equal('acceptedModelGroup' in runRes.data, false);
  assert.equal('imLaneRevision' in runRes.data, false);

  const imRunRes = await pageA.send('send', { type: 'tasks-request', kind: 'getRun', runId: 'run-im-hidden' }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(imRunRes.ok, false);
  assert.equal(imRunRes.error.code, 'TASK_NOT_FOUND');

  const runsList = await pageA.send('send', { type: 'tasks-request', kind: 'listRuns', taskId: 'ptask-1' }) as {
    ok: boolean;
    data: { items: Array<{ runId: string }> };
  };
  assert.equal(runsList.ok, true);
  assert.deepEqual(runsList.data.items.map(r => r.runId), ['run-1']);

  const progressMsgs = await pageA.send('send', {
    type: 'tasks-request', kind: 'readMessages', taskId: 'ptask-1', progressForRun: 'run-1',
  }) as { ok: boolean; data: { progressForRun: string; items: Array<{ id: string }> } };
  assert.equal(progressMsgs.ok, true);
  assert.equal(progressMsgs.data.progressForRun, 'run-1');
  assert.deepEqual(progressMsgs.data.items.map(m => m.id), ['cid-tm-2']);

  const hiddenDenied = await pageB.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-other', hidden: true }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(hiddenDenied.ok, false);
  assert.equal(hiddenDenied.error.code, 'PERMISSION_DENIED');

  const unhidden = await pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-2', hidden: false }) as {
    ok: boolean; data: { hidden: boolean };
  };
  assert.equal(unhidden.ok, true);
  assert.equal(unhidden.data.hidden, false);
  assert.equal(f.revealed.length, 1);
  assert.equal(f.revealed[0]!.id, 'ptask-2');

  const imDenied = await pageB.send('send', { type: 'tasks-request', kind: 'imProjects' }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(imDenied.ok, false);
  assert.equal(imDenied.error.code, 'PERMISSION_DENIED');

  const imCaps = await pageA.send('send', { type: 'tasks-request', kind: 'capabilities' }) as { data: Record<string, unknown> };
  assert.deepEqual(
    ['imProjects', 'imProjectOverrides', 'imProjectRestore', 'companionImLanes'].map(flag => imCaps.data[flag]),
    [false, false, false, false],
  );
  const receiptCount = () => (f.db.prepare('SELECT COUNT(*) AS n FROM plugin_task_requests').get() as { n: number }).n;
  const receiptsBeforeIm = receiptCount();
  const projects = 'Shared IM projects are unavailable on this Host';
  const lanes = 'IM task lanes are unavailable on this Host';
  const lane = { botId: 'bot-1', routeKey: 'chat-1' };
  const imRequests: Array<[Record<string, unknown>, string]> = [
    [{ kind: 'imProjects' }, projects],
    [{ kind: 'imProjectConfig', imProject: 'chat' }, projects],
    [{ kind: 'confirmImPermission', imProject: 'chat', permissionMode: 'bypassPermissions', conversation: { label: 'Team', kind: 'group' } }, projects],
    [{ kind: 'followImProject', taskId: 'ptask-1', expectedRevision: 1, imProject: 'chat' }, projects],
    [{ kind: 'listBindings' }, lanes],
    [{ kind: 'setPairingCandidates', candidates: [] }, lanes],
    [{ kind: 'reportStatus', botId: 'bot-1', status: 'connected' }, lanes],
    [{ kind: 'ensureLane', ...lane, chatType: 'direct' }, lanes],
    [{ kind: 'listLanes', botId: 'bot-1' }, lanes],
    [{ kind: 'archiveLane', ...lane, expectedRevision: 1 }, lanes],
    [{ kind: 'resetLane', ...lane, expectedRevision: 1 }, lanes],
    [{ kind: 'setLaneModel', ...lane, expectedRevision: 1, route: 'plugin-default' }, lanes],
  ];
  for (const [request, message] of imRequests) {
    assert.deepEqual(
      await pageA.send('send', { type: 'tasks-request', ...request }),
      { ok: false, error: { code: 'UNSUPPORTED_CAPABILITY', message, retryable: false } },
      String(request.kind),
    );
  }
  assert.equal(receiptCount(), receiptsBeforeIm);

  const archiveUnsupported = await pageA.send('send', { type: 'tasks-request', kind: 'archive', taskId: 'ptask-1' }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(archiveUnsupported.ok, false);
  assert.equal(archiveUnsupported.error.code, 'UNSUPPORTED_CAPABILITY');

  const readHiddenRow = () => (f.db.prepare('SELECT hidden_at FROM sessions WHERE id = ?').get('ptask-1') as { hidden_at: number | null }).hidden_at;

  profileHeld = true;
  const heldRead = await pageA.send('send', { type: 'tasks-request', kind: 'get', taskId: 'ptask-1' }) as { ok: boolean };
  assert.equal(heldRead.ok, true, 'read-only query still works when only profile lease is held');
  const heldWrite = await pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(heldWrite.ok, false);
  assert.equal(heldWrite.error.code, 'PERMISSION_DENIED');
  assert.equal(readHiddenRow(), null);
  profileHeld = false;

  writable = false;
  const roWrite = await pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(roWrite.ok, false);
  assert.equal(roWrite.error.code, 'PERMISSION_DENIED');
  assert.equal(readHiddenRow(), null);
  writable = true;

  let receipts = 0;
  let updates = 0;
  observeSql = sql => {
    if (/^select .*from .?plugin_task_requests/i.test(sql) && ++receipts === 2) writable = false;
    if (/^update .?sessions/i.test(sql)) updates++;
  };
  const lost = await pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true });
  observeSql = undefined;
  assert.equal(receipts, 2);
  assert.deepEqual(lost, roWrite);
  assert.equal(updates, 0);
  assert.equal(readHiddenRow(), null);
  writable = true;

  maintenance.closed = true;
  await assert.rejects(pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true }));
  assert.equal(readHiddenRow(), null);
  maintenance.closed = false;

  const releaseHold = f.runtime.builtinChanges.hold(pluginA);
  await assert.rejects(pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true }));
  assert.equal(readHiddenRow(), null);
  releaseHold();

  const hidden = await pageA.send('send', {
    type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-2', hidden: true,
  }) as { ok: boolean; data: { hidden: boolean } };
  assert.equal(hidden.ok, true);
  assert.equal(hidden.data.hidden, true);
  assert.equal('receipt' in hidden.data, false);
  const owned = await pageA.send('send', { type: 'tasks-request', kind: 'get', taskId: 'ptask-1' }) as {
    ok: boolean; data: { taskId: string };
  };
  assert.equal(owned.ok, true);
  assert.equal(owned.data.taskId, 'ptask-1');
  assert.equal('receipt' in owned.data, false);
  const concurrent = new Database(f.db.name, { fileMustExist: true });
  try {
    const revealedBefore = f.revealed.length;
    let revised = 0;
    observeSql = sql => {
      if (!/^update .?sessions/i.test(sql)) return;
      observeSql = undefined;
      revised = concurrent.prepare("UPDATE plugin_task_requests SET revision = revision + 1 WHERE id = 'ptask-1'").run().changes;
    };
    const stale = await pageA.send('send', {
      type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true,
    }) as { ok: boolean; error: { code: string } };
    assert.equal(revised, 1);
    assert.equal(readHiddenRow(), null);
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, 'REVISION_CONFLICT');
    const unchanged: unknown[] = [];
    const after: unknown[] = [];
    for (const [taskId, next] of [['ptask-1', true], ['ptask-2', false]] as const) {
      const readState = () => f.db.prepare('SELECT hidden_at, updated_at FROM sessions WHERE id = ?').get(taskId);
      unchanged.push(readState());
      let revoked = 0;
      observeSql = sql => {
        if (!/^update .?sessions/i.test(sql)) return;
        observeSql = undefined;
        revoked = concurrent.prepare(`UPDATE plugin_task_requests
          SET payload = json_set(payload, '$.ownershipRevoked', json('true')), revision = revision + 1
          WHERE id = ? AND plugin_id = ? AND operation = 'create'`).run(taskId, pluginA).changes;
      };
      const denied = await pageA.send('send', {
        type: 'tasks-request', kind: 'setHidden', taskId, hidden: next,
      }) as { ok: boolean; error: { code: string } };
      assert.equal(revoked, 1);
      assert.equal(denied.ok, false);
      assert.equal(denied.error.code, 'TASK_NOT_FOUND');
      after.push(readState());
    }
    assert.deepEqual(after, unchanged, 'a revoked task must not change visibility');
    assert.equal(f.revealed.length, revealedBefore);
  } finally {
    observeSql = undefined;
    concurrent.close();
  }

  f.runtime.pauseForDesktop(HOLD_MESSAGE);
  await assert.rejects(
    pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true }),
    /HOST_PROFILE_IN_USE_BY_DESKTOP/,
  );
  assert.equal(readHiddenRow(), null);

  await assert.rejects(
    pageA.send('send', { type: 'tasks-request', kind: 'capabilities', mobilePageId: '00000000-0000-4000-8000-000000000003' }),
  );
  assertSlowFsObserved(t);
});

test('mid-await revocation, owner boundary, pause, and close fail closed across query cores and clear companion watchers', async t => {
  let revision = 'rev-1';
  let approvedCapabilities = true;
  let live = true;
  let writable = true;
  let dbCurrent = true;
  let boundaryPending = false;
  const pushed: GhostPipeCompanionsChanged[] = [];

  const ghost = (): InstalledGhost => ({
    dir: '/fixture/plugin',
    enabled: true,
    approval: { state: 'approved', revision },
    ...(approvedCapabilities ? {
      taskCapabilityApproved: true as const,
      targetCapabilityApproved: true as const,
      observeCapabilityApproved: true as const,
      companionsCapabilityApproved: true as const,
    } : {}),
    manifest: {
      schemaVersion: 3, id: 'p1', name: 'P1', version: '1.0.0', kind: 'chip', entry: 'main.js',
      agent: { observe: true, companions: true, targets: true, tasks: true, hiddenTasks: true, hostTools: ['history'] },
    },
  } as InstalledGhost);

  let releaseObserve!: () => void;
  let observeStarted!: () => void;
  const observeGate = new Promise<void>(resolve => { releaseObserve = resolve; });
  const observeEntered = new Promise<void>(resolve => { observeStarted = resolve; });

  let releaseWrite!: () => void;
  let writeStarted!: () => void;
  const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
  const writeEntered = new Promise<void>(resolve => { writeStarted = resolve; });
  let writeCommitted = false;

  const ctx: HostPluginPipeQueryContext = {
    isLive: () => live,
    canWrite: () => live && writable,
    isDbOwnerCurrent: () => dbCurrent,
    isBoundaryPending: () => boundaryPending,
  };
  const ports: HostPluginPipeQueryPorts = {
    getGhost: () => ghost(),
    availableGhosts: () => [ghost()],
    readOrgImLane: () => null,
    sendToPlugin: (_id, payload) => { pushed.push(payload); return true; },
    hostRequests: createHostPluginHostRequests({ media: () => null, machineStatus: () => Promise.reject(new Error('unused')), warn() {} }),
    observe: {
      async projectTasks(_project, assertAuthorized) {
        observeStarted();
        await observeGate;
        assertAuthorized();
        return [];
      },
      async sessionStatus() { return []; },
    },
    companions: {
      async list() { return []; },
      async avatar() { return { src: null, fallback: 'A' }; },
      async reply() { return null; },
      async history() { return null; },
    },
    targets: {
      store() { throw new Error('unused'); },
      async candidates() { return []; },
      async targetForSession() { return { kind: 'task', id: 't1' }; },
      async session() { return 't1'; },
    },
    tasks: {
      async list() { return { items: [], nextCursor: null }; },
      async get() { throw new Error('unused'); },
      async getRun() { throw new Error('unused'); },
      async listRuns() { return { items: [], nextCursor: null }; },
      async readMessages() { return { items: [], nextCursor: null }; },
      async setHidden(_pluginId, _taskId, _hidden, assertWritable) {
        writeStarted();
        await writeGate;
        assertWritable();
        writeCommitted = true;
        return { taskId: 't1', title: 'T', status: 'active', revision: 1, resolvedConfig: { agentKind: 'cc', providerId: 'anthropic', model: 'm', effort: '', fastMode: false }, hidden: true };
      },
    },
  };

  const queries = createHostPluginPipeQueryCore(ports);
  t.after(() => queries.close());

  const pendingObserve = queries.handleObserveRequest('p1', { type: 'observe-request', kind: 'project-tasks', project: '/p' }, ctx);
  await observeEntered;
  revision = 'rev-2';
  releaseObserve();
  const observeRes = await pendingObserve as { ok: boolean; error: { code: string } };
  assert.equal(observeRes.ok, false);
  assert.equal(observeRes.error.code, 'PERMISSION_DENIED');

  const pendingWrite = queries.handleTasksRequest('p1', { type: 'tasks-request', kind: 'setHidden', taskId: 't1', hidden: true }, ctx);
  await writeEntered;
  writable = false;
  releaseWrite();
  const writeRes = await pendingWrite;
  assert.equal(writeRes.ok, false);
  assert.equal(writeRes.error.code, 'PERMISSION_DENIED');
  assert.equal(writeCommitted, false);

  writable = true;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const watchRes = await queries.handleCompanionsRequest('p1', { type: 'companions-request', kind: 'watch' }, ctx) as {
    ok: boolean; data: { subscriptionId: string };
  };
  assert.equal(watchRes.ok, true);
  queries.invalidateCompanions();
  t.mock.timers.tick(50);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0]!.subscriptionId, watchRes.data.subscriptionId);

  const watch = async () => {
    const result = await queries.handleCompanionsRequest('p1', { type: 'companions-request', kind: 'watch' }, ctx);
    assert.ok(result && typeof result === 'object' && 'ok' in result && result.ok === true);
    queries.invalidateCompanions();
  };
  queries.invalidateCompanions();
  revision = 'rev-3';
  t.mock.timers.tick(2000);
  assert.equal(pushed.length, 1, 'replacement must not inherit a queued update');
  await watch();
  boundaryPending = true;
  t.mock.timers.tick(2000);
  assert.equal(pushed.length, 1, 'a switching account must not get a queued update');
  boundaryPending = false;
  await watch();
  queries.pause();
  queries.invalidateCompanions();
  t.mock.timers.tick(50);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pushed.length, 1, 'pause must clear companion watchers');
  t.mock.timers.reset();

  boundaryPending = true;
  assert.throws(() => queries.handleHostRequest('p1', { type: 'host-request', kind: 'control-points' }, ctx, t.signal), /PLUGIN_PAGE_UNAVAILABLE/);
  boundaryPending = false;
  dbCurrent = false;
  const dbCut = await queries.handleTasksRequest('p1', { type: 'tasks-request', kind: 'list' }, ctx);
  assert.equal(dbCut.ok, false);
  assert.equal(dbCut.error.code, 'PERMISSION_DENIED');
  dbCurrent = true;
  live = false;
  const closedCut = await queries.handleTargetsRequest('p1', { type: 'targets-request', kind: 'capabilities' }, ctx) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(closedCut.ok, false);
  assert.equal(closedCut.error.code, 'PERMISSION_DENIED');
  live = true;
  approvedCapabilities = false;
  for (const denied of [
    await queries.handleObserveRequest('p1', { type: 'observe-request', kind: 'project-tasks', project: '/p' }, ctx),
    await queries.handleCompanionsRequest('p1', { type: 'companions-request', kind: 'list' }, ctx),
    await queries.handleTargetsRequest('p1', { type: 'targets-request', kind: 'capabilities' }, ctx),
    await queries.handleTasksRequest('p1', { type: 'tasks-request', kind: 'list' }, ctx),
  ] as Array<{ ok: boolean; error: { code: string } }>) {
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'PERMISSION_DENIED');
  }
});

test('uninstall drains the original page and reinstalling the same package requires a fresh subscription', async t => {
  const f = await createQueryRuntimeFixture(t);
  const original = f.installed.get('query-full')!;
  const page = f.pages.get('query-full')!;
  const request = { type: 'companions-request', kind: 'watch' };
  const watch = await page.send('send', request) as { data: { subscriptionId: string } };
  const id = installedGhostStoragePart(original);
  await f.runtime.uninstall(id, ghostInstallApprovalToken(original.approval), () => {});
  await assert.rejects(page.send('send', request));
  const next = await f.manager.install(path.join(f.profile, 'query-full.cindy'), {
    namespace: 'local',
    taskCapabilityApproved: true,
    targetCapabilityApproved: true,
    observeCapabilityApproved: true,
    companionsCapabilityApproved: true,
  });
  assert.ok('ghost' in next && next.ghost, JSON.stringify(next));
  assert.equal(installedGhostStoragePart(next.ghost), id);
  const ready = f.sandbox.waitForPage(2);
  await f.runtime.reconcile();
  const replacement = await ready;
  await assert.rejects(page.send('send', request));
  assert.deepEqual(await replacement.send('send', {
    type: 'companions-request', kind: 'unwatch', subscriptionId: watch.data.subscriptionId,
  }), { ok: true, data: { stopped: false } });
  const current = await replacement.send('send', request) as typeof watch;
  assert.notEqual(current.data.subscriptionId, watch.data.subscriptionId);
  assertSlowFsObserved(t);
});

test('runtime boundary cut and runtime.close reject post-cut query operations cleanly', async t => {
  const f = await createQueryRuntimeFixture(t);
  const page = f.pages.get('query-full')!;
  const releaseBoundary = beginAppSessionBoundary();
  try {
    await assert.rejects(page.send('send', { type: 'host-request', kind: 'control-points' }));
    await assert.rejects(page.send('send', { type: 'tasks-request', kind: 'capabilities' }));
  } finally {
    releaseBoundary();
  }
  await f.runtime.close();
  await assert.rejects(page.send('send', { type: 'tasks-request', kind: 'list' }));
  assertSlowFsObserved(t);
});

function localTaskCatalog(): { catalog: Catalog; views: ProviderView[] } {
  const model = (id: string, extra: Partial<CatalogModel> = {}): CatalogModel => ({
    id,
    name: id,
    contextWindow: 200_000,
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    ...extra,
  });
  const xdProvider: Provider = {
    id: 'xd',
    name: 'Cindy AI',
    source: 'builtin',
    agents: ['claude-code', 'codex', 'pi'],
    auth: { method: 'apiKey' },
    routing: {
      'claude-code': { wireProtocol: 'anthropic-messages', authStrategy: 'api_key' } as never,
      codex: { wireProtocol: 'openai-responses', authStrategy: 'api_key' } as never,
      pi: { wireProtocol: 'anthropic-messages', authStrategy: 'api_key' } as never,
    },
    models: {
      'claude-code': [
        model('claude-sonnet-4-6', { supportsFastMode: true }),
        model('claude-opus-4-6', { supportsFastMode: true }),
      ],
      codex: [
        model('gpt-5.4', { supportsFastMode: false }),
        model('gpt-5.4-mini', { efforts: ['low', 'medium'], defaultEffort: 'medium', supportsFastMode: false }),
      ],
      pi: [
        model('pi-sonnet-4-6', { supportsFastMode: false }),
      ],
    },
  };
  const catalog = { providers: [xdProvider] } as Catalog;
  return { catalog, views: buildRegistry(catalog, { xd: true }, {}, { disabledModels: {}, disabledProviders: {} }) };
}

async function exclusiveTaskProfile(profile: string) {
  const occupancy = await acquireHostAdmission(profile, {
    async verifyRetirement(root) { assert.equal(root, profile); },
    async fenceDatabases(root) { assert.equal(root, profile); },
  }, true);
  assert.ok(occupancy.admission);
  return occupancy.admission;
}

test('bound task creation commits the session and receipt once without dispatching or changing the queue', async t => {
  const route = { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'medium', fastMode: false };
  const { views } = localTaskCatalog();
  const f = await createQueryRuntimeFixture(t, {
    modelRouteSources: () => ({ localViews: async () => views, localAgents: () => ['claude-code'] }),
  });
  const page = f.pages.get('query-full')!;
  const request = { type: 'tasks-request', kind: 'create', route, title: 'Cold task', requestKey: 'first' };
  const create = async (overrides: object = {}) => await page.send('send', { ...request, ...overrides }) as
    | { ok: true; data: { taskId: string } }
    | { ok: false; error: { code: string } };
  let onAdmit: (() => void) | undefined;
  const maker = createFakeMaker();
  const queue = createInputQueue({
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    hub: { publish() {} },
    sent() { assert.fail('cold task must not be sent'); },
  });
  t.after(() => queue.dispose());
  let generation = 1;
  let busy = false;
  let pending = false;
  let notify = true;
  const events: string[] = [];
  const counters = () => f.db.prepare(`
    SELECT (SELECT count(*) FROM sessions WHERE source = 'plugin') AS tasks,
      (SELECT count(*) FROM plugin_task_requests) AS receipts,
      (SELECT count(*) FROM messages) AS messages
  `).get();
  setSessionOpeningModelAdmission(async body => {
    onAdmit?.();
    return body;
  });
  const checkCaps = async (enabled: boolean) => {
    const result = await page.send('send', { type: 'tasks-request', kind: 'capabilities' }) as {
      ok: boolean; data: { operations: string[]; exactRoute: boolean; remoteRoutes: boolean };
    };
    assert.equal(result.ok, true);
    assert.equal(result.data.operations.includes('create'), enabled);
    assert.equal(result.data.operations.includes('send'), enabled);
    assert.equal(result.data.operations.includes('cancel'), enabled);
    assert.equal(result.data.exactRoute, enabled);
    assert.equal(result.data.remoteRoutes, false);
  };
  await checkCaps(false);
  assert.equal((await create()).ok, false);
  const running = queue.isTurnRunning;
  const queued = queue.hasPendingQueuedWork;
  queue.isTurnRunning = (id: string) => busy || running(id);
  queue.hasPendingQueuedWork = (id: string) => pending || queued(id);
  const shared = await acquireHostAdmission(f.profile, {
    async verifyRetirement() { assert.fail(); },
    async fenceDatabases() { assert.fail(); },
  });
  f.cleanup.after(shared.release);
  const legacy = enterLegacyWriter(f.profile);
  f.cleanup.after(legacy.release);
  const services = {
    profileDir: f.profile, admission: shared.admission,
    inputQueue: queue,
    taskWriteAdmission: {
      readOwnerStamp: () => ({ dataOwnerId: f.ownerId, ownerGeneration: generation }),
      profileHoldGeneration: () => queue.profileHoldGeneration(),
      isOwnerBoundaryPending: () => false,
      assertWritable() { if (queue.isHeldForDesktop()) throw new Error('held'); },
    },
  };
  const bind = () => bindPluginTaskCreation(services, {
    current: () => true,
    plugins: () => f.runtime,
    sessionCreated(id) {
      events.push(id);
      if (!notify) throw new Error('delivery lost');
    },
  });
  const none = { tasks: 0, receipts: 0, messages: 0 };
  assert.equal(shared.admission, null);
  bind();
  const unowned = await create();
  assert.deepEqual(counters(), none);
  assert.equal(unowned.ok, false);
  await checkCaps(false);
  legacy.release();
  shared.release();
  const lease = await exclusiveTaskProfile(f.profile);
  f.cleanup.after(lease.release);
  assert.throws(() => enterLegacyWriter(f.profile));
  services.admission = lease;
  bind();
  await checkCaps(true);
  assert.deepEqual(counters(), none);
  for (const change of [
    () => { queue.holdForDesktop(HOLD_MESSAGE); },
    () => { generation++; },
    () => { pending = true; },
    () => { busy = true; },
    () => { services.inputQueue = { ...queue }; },
  ]) {
    let admitted = false;
    onAdmit = () => { admitted = true; change(); };
    const response = await create();
    assert.equal(admitted, true, JSON.stringify(response));
    assert.equal(response.ok, false);
    assert.deepEqual(counters(), none);
    assert.deepEqual(events, []);
    if (queue.isHeldForDesktop()) assert.equal(await queue.releaseDesktopHold(), true);
    busy = pending = false;
    services.inputQueue = queue;
  }
  onAdmit = undefined;
  assert.equal((await create({ route: { ...route, agentDeviceId: 'peer' } })).ok, false);
  assert.equal((await create({ permissionMode: 'auto' })).ok, false);
  f.db.exec("CREATE TEMP TRIGGER refuse_creation BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT,'blocked'); END");
  assert.equal((await create()).ok, false);
  assert.deepEqual(counters(), none);
  f.db.exec('DROP TRIGGER refuse_creation');
  notify = false;
  assert.equal((await create()).ok, false);
  assert.equal(events.length, 1);
  notify = true;
  const [left, right] = await Promise.all([create(), create()]);
  assert.ok(left.ok && right.ok);
  assert.equal(left.data.taskId, right.data.taskId);
  assert.deepEqual(events, [left.data.taskId]);
  assert.equal((await create({ title: 'Another task' })).ok, false);
  assert.deepEqual(counters(), { tasks: 1, receipts: 1, messages: 0 });
  const pair = await Promise.all([create({ requestKey: 'second' }), create({ requestKey: 'second' })]);
  assert.ok(pair[0].ok && pair[1].ok);
  assert.equal(pair[0].data.taskId, pair[1].data.taskId);
  assert.deepEqual(counters(), { tasks: 2, receipts: 2, messages: 0 });
  assert.deepEqual(events, [left.data.taskId, pair[0].data.taskId]);
  assert.equal(maker.sessions.size, 0);
  onAdmit = () => lease.release();
  assert.equal((await create({ requestKey: 'lost-lease' })).ok, false);
  await checkCaps(false);
  assert.deepEqual(counters(), { tasks: 2, receipts: 2, messages: 0 });
  assertSlowFsObserved(t);
});

for (const rebind of [false, true]) test(`bound plugin task sends once and reconciles after restart (rebind=${rebind})`,
  t => runBoundTask(t, rebind, false));

test('plugin task content reaches the live queue and survives durable replay', t => runBoundTask(t, true, true));

test('released task admission refuses dispatch and cancellation of an active run',
  t => runBoundTask(t, false, false, true));

async function runBoundTask(t: TestContext, rebind: boolean, rich: boolean, release = false) {
  const maker = createFakeMaker();
  const { catalog, views } = localTaskCatalog();
  const previous = getActiveCatalog();
  setActiveCatalog(catalog);
  t.after(() => setActiveCatalog(previous));
  let writable = true;
  let duringRoute: (() => void) | undefined;
  const f = await createQueryRuntimeFixture(t, {
    maker,
    assertWritable() { if (!writable) throw new Error('revoked'); },
    modelRouteSources: () => ({
      localAgents: () => ['claude-code'],
      localViews: async () => { duringRoute?.(); return views; },
    }),
  });
  const page = f.pages.get('query-full')!;
  const call = (body: object) => page.send('send', { type: 'tasks-request', ...body });
  const route = { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'medium', fastMode: false };
  const getOwner = getCurrentDbClientSnapshot;
  const storage = new OwnerSessionStorage({ db: () => f.dbClient });
  Object.assign(maker, { getSessionMeta: (id: string) => storage.get(id) });
  let sends = 0;
  const off = maker.onSent(() => { sends++; });
  const hub = { publish() {} };
  let failBeforeAdmission = false;
  const rejectedPaths: string[] = [];
  const newQueue = () => createInputQueue({
    createAttachments({ assertCurrent }: { assertCurrent(): void }) {
      const attachments = createHostAttachments({ getOwner, assertCurrent });
      return {
        ...attachments,
        async materialize(...args: Parameters<typeof attachments.materialize>) {
          if (failBeforeAdmission) {
            const [, item] = args;
            rejectedPaths.push(...[...item.files ?? [], ...item.contextFiles ?? []].map(file => file.path).filter(Boolean));
            throw new Error('Unavailable before admission');
          }
          return attachments.materialize(...args);
        },
      };
    },
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    getPersistedClientIds: getPersistedInputClientIds,
    async admitLocalRoute(opts: { providerId?: string; model?: string }) {
      assert.equal(opts.providerId, route.providerId);
      assert.equal(opts.model, route.model);
    },
    getMaker: () => maker,
    getOwner,
    hub,
    statDirectory: (dir: string) => fs.stat(dir),
    readSession: createHostSessionReader(() => false),
    persistMessage: createHostMessageStore({ getOwner, publish: hub.publish }),
    sent() {},
  });
  let queue = newQueue();
  setSessionOpeningModelAdmission(async body => body);
  let generation = 1;
  let ownerId = f.ownerId;
  const admission = await exclusiveTaskProfile(f.profile);
  f.cleanup.after(admission.release);
  const bind = () => bindPluginTaskCreation({
    profileDir: f.profile, admission,
    inputQueue: queue,
    taskWriteAdmission: {
      readOwnerStamp: () => ({ dataOwnerId: ownerId, ownerGeneration: generation }),
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => queue.profileHoldGeneration(),
      assertWritable() { if (queue.isHeldForDesktop() || !writable) throw new Error('held'); },
    },
  }, { current: () => true, plugins: () => f.runtime, sessionCreated() {} });
  bind();
  try {
    const opened = await call({ kind: 'create', title: 'Local', requestKey: 'create-local', route }) as {
      ok: boolean; data: { taskId: string; revision: number };
    };
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const { taskId, revision } = opened.data;
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m8AAAAASUVORK5CYII=';
    const file = (text: string, name: string) => ({ base64: Buffer.from(text).toString('base64'), name });
    const text = 'Local task';
    const context = 'Build output: step 3';
    const media = {
      context, attachments: [{ base64: png, name: 'shot.png' }, file('body', 'body.txt')],
      contextAttachments: [file('private context', 'context.txt')],
    };
    const input = { kind: 'send', taskId, expectedRevision: revision, text, ...(rich ? media : {}) };
    type Reply = { ok: boolean; data: PluginTaskRun };
    const submit = async (requestKey: string) => await call({ ...input, requestKey }) as Reply;
    const getRun = async (runId: string) => await call({ kind: 'getRun', runId }) as Reply;
    const cancel = async (runId: string) => await call({ kind: 'cancel', runId, requestKey: 'stop-' + runId }) as Reply;
    const rows = () => f.db.prepare("SELECT count(*) AS n FROM plugin_task_requests WHERE operation = 'send'").get();
    if (rich) {
      const invalid = await call({ ...input, attachments: [{ base64: 'AB==' }], requestKey: 'first' }) as Reply;
      assert.equal(invalid.ok, false);
      assert.deepEqual(rows(), { n: 0 });
    }
    for (const invalidate of [
      () => { writable = false; }, () => { generation++; }, () => { ownerId = 'other-account'; },
      () => { queue.holdForDesktop(HOLD_MESSAGE); },
    ]) {
      let fired = false;
      duringRoute = () => { fired = true; invalidate(); };
      const reply = await submit('revoked');
      assert.ok(fired, JSON.stringify(reply));
      assert.equal(reply.ok, false);
      assert.deepEqual(rows(), { n: 0 });
      assert.equal(sends, 0);
      writable = true;
      ownerId = f.ownerId;
      if (queue.isHeldForDesktop()) assert.equal(await queue.releaseDesktopHold(), true);
    }
    duringRoute = undefined;
    const waitFor = async (predicate: () => Promise<boolean>, name: string) => {
      const end = Date.now() + 8000;
      do {
        if (await predicate()) return;
        await new Promise(resolve => setImmediate(resolve));
      } while (Date.now() < end);
      assert.fail(name);
    };
    const [first, concurrent] = await Promise.all([submit('first'), submit('first')]);
    assert.ok(first.ok, JSON.stringify(first));
    assert.equal(concurrent.ok, true, JSON.stringify(concurrent));
    assert.equal(concurrent.data.runId, first.data.runId);
    assert.deepEqual(rows(), { n: 1 });
    const original = first.data.runId;
    assert.equal((await submit('first')).data.runId, original);
    await waitFor(async () => sends === 1 && (await getRun(original)).data.status === 'running', 'run must dispatch');
    const live = maker.getSession(taskId)!;
    assert.equal(live.sent.length, 1);
    assert.equal((await getRun(original)).data.execution?.instanceId, live.instanceId);
    if (release) {
      admission.release();
      const cancelled = await cancel(original);
      const next = await submit('after-release');
      assert.deepEqual([cancelled.ok, next.ok, live.aborted, sends, rows()], [false, false, 0, 1, { n: 1 }]);
      assert.equal((await getRun(original)).data.status, 'running');
      return;
    }
    if (rich) {
      const blocks = live.sent[0] as Array<{ type: string; text?: string; path?: string }>;
      assert.ok(Array.isArray(blocks));
      assert.ok(blocks.some(block => block.type === 'text' && block.text?.includes(pluginMessageText(text, context))));
      const image = blocks.find(block => block.type === 'image');
      assert.ok(image?.path && path.isAbsolute(image.path));
      assert.equal((await fs.readFile(image.path)).toString('base64'), png);
      const files = blocks.filter(block => block.type === 'file');
      assert.deepEqual(await Promise.all(files.map(block => fs.readFile(block.path!, 'utf8'))), ['body', 'private context']);
      for (const changed of [
        { text: 'Edited' }, { context: 'Other context' }, { attachments: [file('changed', 'body.txt')] },
        { contextAttachments: [file('changed', 'context.txt')] },
        { contextAttachments: [file('private context', 'renamed.txt')] },
      ]) {
        const response = await call({ ...input, requestKey: 'first', ...changed }) as { ok: boolean; error: { code: string } };
        assert.equal(response.ok, false);
        assert.equal(response.error.code, 'IDEMPOTENCY_CONFLICT');
      }
      assert.deepEqual(rows(), { n: 1 });
      assert.equal(sends, 1);
    }
    const generationAtStart = live.generation;
    live.generation++;
    assert.equal((await getRun(original)).data.status, 'reconciling');
    live.generation = generationAtStart;
    assert.equal((await getRun(original)).data.status, 'running');
    const queued = await submit('cancel-queued');
    assert.equal(queued.data.status, 'queued');
    const dropped = await cancel(queued.data.runId);
    assert.ok(dropped.ok, JSON.stringify(dropped));
    assert.equal(dropped.data.status, 'cancelled');
    assert.equal(live.aborted, 0);
    live.emit({ type: 'text', data: { text: 'Confirmed result' } });
    live.emit({ type: 'done', data: { status: 'completed' } });
    await waitFor(async () => (await getRun(original)).data.status === 'completed', 'terminal receipt missing');
    const terminal = (await getRun(original)).data;
    assert.ok(terminal.outputMessageId);
    const message = f.db.prepare('SELECT role FROM messages WHERE session_id = ? AND client_id = ?');
    assert.deepEqual(message.get(taskId, terminal.outputMessageId), { role: 'assistant' });
    assert.deepEqual(message.get(taskId, first.data.inputMessageId), { role: 'user' });
    assert.equal(message.get(taskId, queued.data.inputMessageId), undefined);
    if (rich) {
      const page = await call({ kind: 'readMessages', taskId }) as {
        ok: boolean; data: { items: { id: string; content: unknown }[] };
      };
      assert.ok(page.ok, JSON.stringify(page));
      const saved = f.db.prepare('SELECT content FROM messages WHERE session_id = ? AND client_id = ?')
        .get(taskId, first.data.inputMessageId) as { content: string };
      const raw = saved.content;
      const history = JSON.parse(raw);
      assert.deepEqual(page.data.items.find(item => item.id === first.data.inputMessageId)?.content, history);
      assert.equal(history.text, pluginMessageText(text, context));
      const [range] = history.pastedTextRanges;
      assert.equal(range.start, text.length + 2);
      assert.equal(range.end, history.text.length);
      assert.ok(range.display);
      assert.equal(history.images.length, 1);
      assert.equal(history.images[0].originalName, 'shot.png');
      assert.equal((await fs.readFile(hostBlobStore.resolveSafe(history.images[0].url).absPath)).toString('base64'), png);
      assert.equal(history.files.length, 1);
      assert.equal(await fs.readFile(history.files[0].path, 'utf8'), 'body');
      assert.equal(raw.includes('context.txt'), false);
      assert.equal(raw.includes('private context'), false);
    }
    if (rich) {
      failBeforeAdmission = true;
      const failed = await submit('before-admission');
      failBeforeAdmission = false;
      assert.ok(failed.ok);
      assert.equal(failed.data.status, 'failed');
      assert.equal(rejectedPaths.length, 2);
      for (const filePath of rejectedPaths) await assert.rejects(fs.stat(filePath), { code: 'ENOENT' });
      const replay = await submit('before-admission');
      assert.equal(replay.data.runId, failed.data.runId);
      assert.equal(replay.data.status, 'failed');
      assert.equal((await getRun(original)).data.status, terminal.status);
      assert.equal(message.get(taskId, failed.data.inputMessageId), undefined);
      assert.equal(sends, 1);
    }
    const another = rich ? await call({
      kind: 'send', taskId, expectedRevision: revision, text: '', attachments: [media.attachments[0]], requestKey: 'abort-running',
    }) as Reply : await submit('abort-running');
    assert.ok(another.ok, JSON.stringify(another));
    await waitFor(async () => sends === 2 && (await getRun(another.data.runId)).data.status === 'running', 'second run must dispatch');
    if (rich) assert.ok(live.sent[1].some((block: { type: string }) => block.type === 'image'));
    const stopping = await cancel(another.data.runId);
    assert.ok(stopping.ok, JSON.stringify(stopping));
    await waitFor(async () => ['cancelled', 'interrupted'].includes((await getRun(another.data.runId)).data.status), 'cancel settlement');
    assert.equal(live.aborted, 1);
    assert.equal(sends, 2);
    const last = await submit('before-restart');
    await waitFor(async () => sends === 3 && (await getRun(last.data.runId)).data.status === 'running', 'last run must start');
    const manual = { clientId: 'manual-old', text: 'preserve me' };
    await queue.enqueue(taskId, manual);
    const waiting = await submit('pending-input');
    assert.equal(waiting.data.status, 'queued');
    if (rebind) bind();
    await queue.stop(taskId, { keepQueue: true, pauseQueue: true });
    const expected = [manual.clientId, waiting.data.inputMessageId];
    const persistedIds = async () => (await loadAgentInputQueueSnapshotState(taskId)).items.map(item => item.clientId);
    assert.deepEqual(await persistedIds(), expected);
    await queue.dispose();
    queue = newQueue();
    bind();
    assert.deepEqual((await submit('first')).data, terminal);
    assert.equal((await submit('cancel-queued')).data.status, 'cancelled');
    const projection = await queue.getProjection(taskId);
    assert.equal(projection.queuePaused, true);
    const observed = await queue.pluginTaskQueue().inspect(taskId);
    assert.equal(observed.pending.some((item: { clientId: string }) => item.clientId === last.data.inputMessageId), false);
    assert.equal(observed.execution, null);
    if (rich) {
      const restored = observed.pending.find((item: { clientId: string }) => item.clientId === waiting.data.inputMessageId)!;
      assert.equal(restored.text, pluginMessageText(text, context));
      assert.equal(restored.autoReviewUserText, text);
      assert.equal(restored.files?.length, 2);
      assert.equal(restored.contextFiles?.length, 1);
      assert.equal(await fs.readFile(restored.contextFiles[0].path, 'utf8'), 'private context');
      assert.equal(JSON.stringify(projection).includes('context.txt'), false);
    }
    assert.equal(sends, 3);
    const rawReceipt = () => f.db.prepare('SELECT revision, payload FROM plugin_task_requests WHERE id = ?').get(last.data.runId);
    const before = rawReceipt();
    const detail = await getRun(last.data.runId);
    const list = await call({ kind: 'listRuns', taskId }) as { data: { items: PluginTaskRun[] } };
    const listed = list.data.items.find(item => item.runId === last.data.runId);
    assert.deepEqual([detail.data.status, listed?.status], rebind
      ? ['reconciling', 'reconciling'] : ['interrupted', 'interrupted']);
    assert.equal(list.data.items.find(item => item.runId === waiting.data.runId)?.status, 'queued');
    const retries = await Promise.all([submit('before-restart'), submit('before-restart')]);
    for (const reply of retries) {
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.equal(reply.data.runId, last.data.runId);
      assert.equal(reply.data.status, detail.data.status);
    }
    assert.equal(sends, 3);
    assert.deepEqual(await persistedIds(), expected);
    assert.deepEqual(rawReceipt(), before);
    assert.deepEqual(projection.pendingQueue.map((item: { clientId: string }) => item.clientId), expected);
    assert.equal((await submit('pending-input')).data.runId, waiting.data.runId);
    assert.equal((await cancel(waiting.data.runId)).data.status, 'cancelled');
    assert.deepEqual(await persistedIds(), [manual.clientId]);
    assert.equal(message.get(taskId, waiting.data.inputMessageId), undefined);
    assert.deepEqual(rows(), { n: rich ? 6 : 5 });
    assert.deepEqual(f.db.prepare(
      "SELECT count(*) AS n FROM plugin_task_requests WHERE operation = 'send' AND json_extract(payload, '$.status') = 'failed'",
    ).get(), { n: rich ? 1 : 0 });
    assert.equal(sends, 3);
    const revoked = await call({ kind: 'create', title: 'Retired', requestKey: 'revoked-task', route }) as typeof opened;
    let checks = 0;
    duringRoute = () => { if (++checks === 2) generation++; };
    const retiring = await call({
      ...input, taskId: revoked.data.taskId, expectedRevision: revoked.data.revision, requestKey: 'retiring',
    }) as Reply;
    await waitFor(async () => checks >= 2 && !(await queue.getProjection(revoked.data.taskId)).turnInProgress,
      'generation change at acceptance must block dispatch');
    assert.equal(sends, 3);
    duringRoute = undefined;
    const duplicate = await call({
      ...input, taskId: revoked.data.taskId, expectedRevision: revoked.data.revision, requestKey: 'retiring',
    }) as Reply;
    assert.equal(duplicate.data.runId, retiring.data.runId);
    assert.equal(sends, 3);
    if (rebind) {
      await queue.dispose();
      clearCurrentDbClient(f.dbClient);
      f.db.close();
      const dbPath = path.join(f.profile, 'cindy-queries.db');
      let afterObservation: (() => void) | undefined;
      const reopened = await createMigratedDb(dbPath);
      const client = createDbClientForHandle({ db: reopened, drizzle: drizzle(reopened, { schema }) });
      setCurrentDbClient(client, f.ownerId);
      const concurrent = new Database(dbPath);
      queue = newQueue();
      const originalQueue = queue.pluginTaskQueue;
      queue.pluginTaskQueue = () => {
        const tasks = originalQueue();
        const observe = tasks.observe;
        tasks.observe = (id: string) => {
          const result = observe(id);
          afterObservation?.();
          return result;
        };
        return tasks;
      };
      bind();
      try {
        const persisted = () => reopened.prepare('SELECT revision, payload FROM plugin_task_requests WHERE id = ?').get(last.data.runId);
        assert.deepEqual(persisted(), before);
        assert.equal((await getRun(last.data.runId)).data.status, 'reconciling');
        assert.deepEqual(persisted(), before);
        assert.deepEqual(await persistedIds(), [manual.clientId]);
        let writes = 0;
        const changeOnRead = (status: string) => {
          afterObservation = () => {
            afterObservation = undefined;
            writes += concurrent.prepare(`UPDATE plugin_task_requests SET revision = revision + 1,
              payload = json_set(payload, '$.status', ?) WHERE id = ?`).run(status, last.data.runId).changes;
          };
        };
        changeOnRead('stopping');
        assert.equal((await getRun(last.data.runId)).data.status, 'stopping');
        assert.equal(writes, 1);
        assert.equal((await getRun(last.data.runId)).data.status, 'reconciling');
        changeOnRead('interrupted');
        const terminalList = await call({ kind: 'listRuns', taskId }) as typeof list;
        assert.equal(terminalList.data.items.find(item => item.runId === last.data.runId)?.status, 'interrupted');
        assert.equal(writes, 2);
        assert.equal((await getRun(last.data.runId)).data.status, 'interrupted');
        assert.equal(sends, 3);
      } finally {
        afterObservation = undefined;
        concurrent.close();
        await queue.dispose();
        clearCurrentDbClient(client);
        reopened.close();
      }
    }
    assertSlowFsObserved(t);
  } finally {
    off();
    await queue.dispose();
  }
}

for (const scenario of ['cold', 'hot', 'lost', 'retired', 'reinstall', 'before-claim', 'unsigned', 'late', 'changed', 'held', 'reloaded']) test(
  'signed task origin uses the bound queue and one retry: ' + scenario, t => runSignedTask(t, scenario));

for (const answer of ['gateway', 'gateway-cold']) {
  for (const scenario of ['cold', 'lost', 'retired', 'reinstall', 'unsigned', 'late', 'changed', 'held', 'reloaded', 'live-revoke',
    ...answer === 'gateway-cold' ? ['concurrent', 'cleared', 'replaced', 'race-owner', 'race-held', 'race-cycled', 'race-stable'] : []]) test(
    `signed task origin through the production answer gateway: ${answer} ${scenario}`, t => runSignedTask(t, `${answer}:${scenario}`));
}

for (const scenario of ['send-granted', 'send-denied', 'load-granted', 'load-denied', 'owner', 'reload', 'hold']) test(
  'initial plugin permission before tool result: ' + scenario,
  t => runSignedTask(t, (scenario.endsWith('denied') ? 'gateway:' : 'gateway-cold:') + 'initial-' + scenario));

test('signed live plugin cannot use a pending confirmation on the next session', t => runSignedTask(t, 'live-replace'));

type LostGrant = {
  pid: number;
  document: string;
  confirmation: string;
  taskId: string;
  callId: string;
  revision: Extract<InstalledGhost['approval'], { state: 'approved' }>['revision'];
  preferenceStamp: string;
};

async function preferenceStamp() {
  const { dev, ino, mtimeNs, size } = await fs.stat(ownerScopedUserDataPath('ghost-errand-prefs.json'), { bigint: true });
  return [dev, ino, mtimeNs, size].join('/');
}

function observeLiveCommit(t: TestContext, db: Database.Database, client: ReturnType<typeof createDbClientForHandle>,
  taskId: string, committed: () => void) {
  let inside = false;
  let sawCommit = false;
  let settled = false;
  t.mock.method(db, 'transaction', new Proxy(db.transaction, {
    apply(make, receiver, args) {
      const transaction = Reflect.apply(make, receiver, args);
      if (!inside) return transaction;
      return new Proxy(transaction, {
        apply(run, context, values) {
          const result = Reflect.apply(run, context, values);
          assert.equal(db.inTransaction, false);
          const reader = new Database(db.name, { readonly: true, fileMustExist: true });
          try {
            assert.deepEqual(reader.prepare('SELECT * FROM permission_writes').all(), [{ task: taskId, mode: 'acceptEdits' }]);
            assert.equal(reader.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(taskId), 'acceptEdits');
          } finally { reader.close(); }
          sawCommit = true;
          committed();
          return result;
        },
      });
    },
  }));
  t.mock.method(client, 'tx', new Proxy(client.tx, {
    apply(tx, receiver, args) {
      if (args[0] !== 'bots.persistSessionPermission' || sawCommit) return Reflect.apply(tx, receiver, args);
      assert.deepEqual(args[1], { sessionId: taskId, mode: 'acceptEdits' });
      const completed = new WeakSet<Promise<unknown>>();
      const stop = promiseHooks.onSettled(promise => { completed.add(promise); });
      inside = true;
      try {
        const reply = Reflect.apply(tx, receiver, args);
        settled = sawCommit && completed.has(reply);
        return reply;
      } finally {
        inside = false;
        stop();
      }
    },
  }));
  return () => assert.ok(settled, 'The in-process client must settle before returning to the recovery owner');
}

const restartCases = [
  { name: 'signed live plugin at SQLite commit before client return', cut: 'live-commit', exit: 80 },
  { name: 'signed live plugin loses only the confirmed window reply', cut: 'live-reply', exit: 81 },
  { name: 'signed live plugin serializes explicit revocation behind the grant', cut: 'live-revoke', exit: 82 },
  { name: 'signed live plugin compensates before a queued revocation', cut: 'live-rollback', exit: 83 },
  { name: 'signed plugin restart after a lost grant', cut: 'reply', exit: 77 },
  { name: 'signed plugin interruption before updateConfiguration', cut: 'sqlite', exit: 78 },
  { name: 'signed plugin interruption before publish', cut: 'preferences', exit: 79 },
] as const;

type Restart = { profile: string; point: typeof restartCases[number]; prior?: LostGrant };

for (const point of restartCases) test(point.name, async t => {
  const scenario = point.cut.startsWith('live-') ? point.cut : 'lost';
  if (process.send && process.argv[2] === 'lost-grant-writer') {
    const profile = await fs.realpath(process.argv[3]!);
    assert.equal(path.dirname(profile), await fs.realpath(os.tmpdir()));
    assert.match(path.basename(profile), /^cindy-lost-grant-[a-zA-Z0-9]+$/);
    assert.deepEqual(await fs.readdir(profile), []);
    await runSignedTask(t, scenario, { profile, point });
    assert.fail('Writer returned without crossing the lost reply boundary');
  }
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-lost-grant-')));
  try {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const imports = process.execArgv.filter((arg, index, args) =>
      arg === '--import' || args[index - 1] === '--import' || arg.startsWith('--import='));
    const writer = fork(fileURLToPath(import.meta.url), ['lost-grant-writer', profile], {
      env, execArgv: [...imports, '--test-name-pattern=^' + point.name + '$'],
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    const receipts: LostGrant[] = [];
    writer.on('message', receipt => receipts.push(receipt as LostGrant));
    const [code, signal] = await once(writer, 'close');
    assert.equal(signal, null);
    assert.equal(code, point.exit);
    assert.equal(receipts.length, 1);
    const prior = receipts[0]!;
    assert.equal(prior.pid, writer.pid);
    assert.notEqual(prior.pid, process.pid);
    await runSignedTask(t, scenario, { profile, prior, point });
    t.diagnostic(`grant writer=${prior.pid} successor=${process.pid} ${scenario === 'lost' ? 'writes=1 ' : ''}automatic=0 point=${point.cut}`);
  } finally {
    t.after(() => fs.rm(profile, { recursive: true, force: true }));
  }
});

async function runSignedTask(t: TestContext, requested: string, restart?: Restart) {
  const answerRoute = /^gateway(-cold)?(?::(.+))?$/.exec(requested);
  const viaGateway = !!answerRoute;
  const coldAnswer = !!answerRoute?.[1];
  const scenario = answerRoute ? answerRoute[2] ?? 'cold' : requested;
  const prior = restart?.prior;
  const liveCut = scenario.startsWith('live-');
  const revoked = scenario === 'live-revoke' || scenario === 'live-rollback';
  const rollback = scenario === 'live-rollback';
  const expectedChanges = rollback ? ['acceptEdits', 'ask', 'ask'] : revoked ? ['acceptEdits', 'ask'] : ['acceptEdits'];
  const finalMode = revoked ? 'ask' : 'acceptEdits';
  const coldTask = scenario !== 'hot' && !liveCut;
  const maker = createFakeMaker();
  let createdSessions = 0;
  if (coldAnswer) {
    const create = maker.createSession.bind(maker);
    Object.assign(maker, {
      async createSession(opts: Parameters<typeof create>[0]) {
        createdSessions++;
        const restoredSession = await create(opts);
        const emit = restoredSession.emitStatus.bind(restoredSession);
        let status = 'active';
        return Object.assign(restoredSession, {
          getStatus: () => status,
          emitStatus(next: string) { status = next; emit(next); },
        });
      },
    });
  }
  let dispatches = 0;
  if (restart || liveCut) t.after(maker.onSent(() => { dispatches++; }));
  const { catalog, views } = localTaskCatalog();
  const previous = getActiveCatalog();
  setActiveCatalog(catalog);
  t.after(() => setActiveCatalog(previous));
  let held = false;
  let queueHold: () => unknown = () => null;
  const f = await createQueryRuntimeFixture(t, {
    maker, restart, isProfileHeld: () => held || Boolean(queueHold()),
    modelRouteSources: () => ({ localAgents: () => ['claude-code'], localViews: async () => views }),
  });
  const route = { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'medium', fastMode: false };
  const getOwner = getCurrentDbClientSnapshot;
  const storage = new OwnerSessionStorage({ db: () => f.dbClient });
  Object.assign(maker, { getSessionMeta: (id: string) => storage.get(id) });
  const hub = { publish() {} };
  const newQueue = () => createInputQueue({
    createAttachments: ({ assertCurrent }: { assertCurrent(): void }) => createHostAttachments({ getOwner, assertCurrent }),
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    getPersistedClientIds: getPersistedInputClientIds,
    async admitLocalRoute(opts: { providerId?: string; model?: string }) {
      assert.equal(opts.providerId, route.providerId);
      assert.equal(opts.model, route.model);
    },
    getMaker: () => maker,
    getOwner,
    hub,
    statDirectory: (dir: string) => fs.stat(dir),
    readSession: createHostSessionReader(() => false),
    persistMessage: createHostMessageStore({ getOwner, publish: hub.publish }),
    sent() {},
  });
  setSessionOpeningModelAdmission(async body => body);

  let queue = newQueue();
  f.cleanup.after(() => queue.dispose());
  if (viaGateway) queueHold = () => queue.profileHoldReason();
  const holdGeneration = () => viaGateway ? queue.profileHoldGeneration() : 1;

  const page = f.pages.get('query-full')!;
  const plugin = f.installed.get('query-full')!;
  const id = installedGhostStoragePart(plugin);
  if (!prior) writePluginTaskConfig(id, { permissionMode: 'ask' });
  const admission = await acquireHostAdmission(f.profile, {
    async verifyRetirement(root) { assert.equal(root, f.profile); },
    async fenceDatabases(root) { assert.equal(root, f.profile); },
  }, !prior);
  f.cleanup.after(() => admission.release());
  const changes: string[] = [];
  const starts = new Set<(event: { type: string; session: { id: string } }) => void>();
  async function reopen(taskId: string) {
    const meta = await storage.get(taskId);
    assert.ok(meta && meta.id === taskId && meta.permissionMode);
    assert.equal(await storage.getStatus(taskId), 'active');
    return attach(taskId, meta.permissionMode);
  }
  function attach(taskId: string, mode: unknown = f.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(taskId)) {
    assert.ok(mode === 'ask' || mode === 'acceptEdits');
    const stop = Promise.withResolvers<void>();
    const stream = viaGateway ? { async *events() { await stop.promise; }, async close() { stop.resolve(); }, async abort() {} } : {};
    const live = new Session({
      id: taskId, workDir: f.profile, agentKind: 'claude-code', permissionMode: mode, logger: silentLog as never,
      capabilities: { permissionModes: [{ id: 'ask' }, { id: 'acceptEdits' }], setPermissionModeMidSession: { supported: true } } as never,
      handle: { ...stream, setInteractionResolver() {}, async setPermissionMode(mode: string) { changes.push(mode); } } as unknown as ConstructorParameters<typeof Session>[0]['handle'],
    });
    maker.sessions.set(taskId, live);
    for (const listener of starts) listener({ type: 'session:created', session: { id: taskId } });
    f.cleanup.after(() => maker.closeSessionIfCurrent(live));
    return live;
  }
  const owner = { dataOwnerId: f.ownerId, ownerGeneration: 1 };
  const events: string[] = [];
  const activeLease = admission.admission!;
  const lease = { profile: activeLease.profile, release: activeLease.release.bind(activeLease), assertCurrent: () => activeLease.assertCurrent(),
    assertDeliveryCurrent: () => activeLease.assertCurrent() };
  const authority = { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
    assertWritable: lease.assertCurrent, profileHoldGeneration: holdGeneration };
  const sessionControlAdmission = createSessionControlAdmission(lease, () => owner, () => () => {})!;
  f.cleanup.after(sessionControlAdmission.dispose);
  assert.notEqual(sessionControlAdmission.current(), lease);
  const instanceId = prior ? 'native-b' : 'native-a';
  let restores = 0;
  let afterRestore: (() => void | Promise<void>) | undefined;
  let barriers = 0;
  let beforeRestore: (() => Promise<void>) | undefined;
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: f.profile, instanceId, admission: () => lease,
    heldReason: () => queueHold() as string | null, maker: () => null, orca: () => null,
    captureDocument: (request, admission) => confirmations.captureDocument(request, () => owner, admission),
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({ current: () => true, onRegistered() {} }));
  async function startOwner() {
    const attach = await owners.beginStartup();
    attach({ current: () => true, rotate: async () => assert.fail(), im: { official: () => null } });
  }
  await startOwner();
  f.cleanup.after(owners.retire);
  f.cleanup.after(() => confirmations.close());
  const db = new DatabaseSync(path.join(f.profile, 'handover-reboot.sqlite'));
  f.cleanup.after(() => db.close());
  if (!prior) db.exec(transportCloseSql(['receipt', 'boot', 'scope', 'file', f.ownerId], 9, undefined));
  admitRetiredPluginWriter(lease, db, f.ownerId, lease.assertCurrent);

  if (!prior && scenario !== 'unsigned') {
    db.exec(pluginTaskRetirementSql());
    admitRetiredPluginWriter(lease, db, f.ownerId, lease.assertCurrent);
  }
  const startsListener = (onEvent: (event: { type: string; session: { id: string } }) => void) => {
    starts.add(onEvent);
    return () => { starts.delete(onEvent); };
  };
  type Gateway = NonNullable<ReturnType<PluginAnswerPorts['gateway']>>;
  type Guard = NonNullable<Parameters<Gateway['answerPluginCall']>[3]>;
  const scope = new AsyncLocalStorage<Guard>();
  const revision = () => {
    const ghost = f.runtime.getHostToolGhost(id);
    assert.ok(ghost?.approval.state === 'approved');
    return ghost.approval.revision;
  };
  async function reinstall() {
    const previousRevision = revision();
    const replacement = await writeTestCindyPackage(path.join(f.profile, 'replacement.cindy'),
      { ...plugin.manifest, version: '2.0.0' }, { 'main.js': 'globalThis.__pluginId = "query-full";' });
    const installed = await f.manager.update(replacement, {
      expectedInstalledApproval: ghostInstallApprovalToken(plugin.approval),
      namespace: 'local', taskCapabilityApproved: true, targetCapabilityApproved: true,
    });
    assert.ok('ghost' in installed && installed.ghost, JSON.stringify(installed));
    assert.notEqual(revision(), previousRevision);
  }
  let background: string;
  const unexpected = (): never => assert.fail('Unexpected gateway port');
  const production = viaGateway ? createHostPluginGateway({
    runtime: f.runtime, profileDir: f.profile, ownerId: f.ownerId, version: 'test',
    getSession: key => maker.getSession(key) ?? undefined,
    async restoreSession(key, check) {
      await check();
      await beforeRestore?.();
      const restoredSession = await queue.restoreSession(key, check);
      restores++;
      await afterRestore?.();
      return restoredSession;
    },
    cards: {
      send: unexpected, writeMessage: unexpected, publishMessage: unexpected,
      async request(sessionId: string, prompt: { kind: string }) {
        assert.equal(sessionId, background);
        assert.equal(prompt.kind, 'permission');
        return { kind: 'permission', behavior: 'allow', permissionUpdates: [] };
      },
    } as never,
    credentials: { encrypt: unexpected, decrypt: unexpected, read: () => null },
    requestHostPermission: unexpected,
    fileConfirmation: new GhostGrantConfirmBridge({ broadcast: unexpected }),
    pluginDevices: {
      getLocalDeviceId: unexpected, deviceLabel: unexpected, captureCaller: unexpected,
      captureTarget: unexpected, invoke: unexpected, withAccountAccess: unexpected,
    } as never,
  }) : undefined;
  if (production) f.cleanup.after(() => production.close());
  const gateway = production ?? {
    answerPluginCall: createHostAnswerRoute({
      async assertSession(sessionId) {
        assert.equal(sessionId, background);
        return { owner, session: { clearedAt: null } };
      },
      async authorize(input) { assert.ok(input.stillCurrent()); },
      resolveTool: () => ({ ok: true, instance: id, revision: revision(), ghostId: plugin.manifest.id,
        namespace: 'local', tool: { name: 'echo' } }),
      async run(grant, args, signal) {
        await grant.assertCurrent();
        const dispatcher = guardAnswerDispatcher(f.runtime.dispatcher, scope.getStore());
        const result = await dispatcher.callGhostTool({ ghostId: id, sessionId: background, tool: grant.tool, args, signal });
        assert.ok(result.ok);
        return { content: [{ type: 'text', text: String(result.result) }] };
      },
    }, scope),
  };
  const services = createLiveRuntimePorts({
    lease: () => sessionControlAdmission.current() as { assertCurrent(): void; assertDeliveryCurrent(): void } | null,
    holdGeneration, assertWritable: lease.assertCurrent,
    gateway: () => gateway, pluginRevision: revision, device: () => null, memory: () => null, protection: () => null,
  });
  const forbidden = (): never => assert.fail('Credential access');
  services.beginStartup()({ current: f.runtime.current,
    credentials: { encrypt: forbidden, decrypt: forbidden, read: forbidden, write: forbidden, remove: forbidden } });
  const inputs = {
    ...services.ports, profileDir: f.profile, admission: lease, plugins: f.runtime,
    taskWriteAdmission: authority, captureWave4: owners.capture, sessionControlAdmission,
    profileWritableListeners: new Set(),
    hostProfile: createHostProfile({ ...authority, account: () => null, fetch: forbidden, applyProfile: forbidden, invalidateAccount: forbidden }),
    account: { realm: 'global' }, hostLog: { warn: (message: string) => t.diagnostic(message) },
    hostWriteRefusal: queueHold, assertHostIpcWritable: lease.assertCurrent, runtime: { owner: owner.dataOwnerId },
    generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} },
    profileHolds: { subscribe: () => () => {} }, ownerBoundary: { onStop: () => () => {} }, interactionBroker: {},

    get inputQueue() { return queue; },
    eventHub: { publish(event: { patch: { permissionMode: string } }) { events.push(event.patch.permissionMode); } },
    targetedConfirmations: confirmations, agentGraph: { maker: { getSession: (key: string) => maker.getSession(key), on: startsListener } },
  } as unknown as Parameters<typeof hostAssemblySources>[0];
  let expectedGrant: LostGrant | undefined;
  let checkRelocation: (() => void) | undefined;
  if (restart && !prior && (rollback || (!liveCut && restart.point.cut !== 'reply'))) {
    const { point } = restart;
    const bind = f.runtime.bindTaskExecutionPorts;
    t.mock.method(f.runtime, 'bindTaskExecutionPorts', (ports: Parameters<typeof bind>[0]) => {
      const writer = ports.taskPermissions;
      assert.ok(writer);
      if (rollback) {
        const observed = t.mock.method(writer, 'updateConfiguration');
        checkRelocation = () => {
          assert.equal(observed.mock.callCount(), 1);
          assert.match(String(observed.mock.calls[0]!.error), /preferences are relocating/i);
        };
        return bind(ports);
      }
      const update = writer.updateConfiguration;
      let updates = 0;
      function interrupt(): never {
        assert.ok(expectedGrant);
        assert.equal(dispatches, 0);
        assert.deepEqual(events, []);
        assert.equal(f.db.inTransaction, false);
        assert.equal(updates, point.cut === 'sqlite' ? 0 : 1);
        assert.deepEqual(f.db.prepare('SELECT * FROM permission_writes').all(),
          [{ task: expectedGrant.taskId, mode: 'acceptEdits' }]);
        assertSlowFsObserved(t);
        process.exit(point.exit);
      }
      writer.updateConfiguration = (...args) => {
        assert.equal(args[0], id);
        assert.equal(args[1], 'acceptEdits');
        if (point.cut === 'sqlite') interrupt();
        update(...args);
        updates++;
      };
      writer.publish = (task, mode) => {
        assert.equal(point.cut, 'preferences');
        assert.equal(task, expectedGrant?.taskId);
        assert.equal(mode, 'acceptEdits');
        interrupt();
      };
      bind(ports);
    });
  }
  bindPluginTaskCreation(inputs, { plugins: () => f.runtime, current: f.runtime.current, sessionCreated() {} });
  const refused = {
    ok: false, error: { code: 'PERMISSION_DENIED', message: 'Task write permission was not confirmed', retryable: false },
  };
  if (prior && restart) {
    const { taskId } = prior;
    assert.equal(revision(), prior.revision);
    const expectedMode = restart.point.cut === 'sqlite' || scenario === 'live-commit' || rollback ? 'ask' : 'acceptEdits';
    const restartedStamp = await preferenceStamp();
    if (restart.point.cut === 'preferences') assert.notEqual(restartedStamp, prior.preferenceStamp);
    else assert.equal(restartedStamp, prior.preferenceStamp);
    assert.equal(readPluginTaskConfig(id, { allowMigrate: false }).permissionMode, expectedMode);
    const restored = liveCut ? await reopen(taskId) : undefined;
    if (restored) assert.deepEqual(restored.stablePermissionModeState, { mode: finalMode, generation: 0 });
    const successor = await signedPluginWindow(t, owner, confirmations, inputs, instanceId);
    const read = await page.send('send', { type: 'tasks-request', kind: 'get', taskId }) as { ok: boolean; data: PluginTaskView };
    assert.ok(read.ok);
    assert.equal(read.data.taskId, taskId);
    assert.equal(read.data.permissionMode, finalMode);
    assert.deepEqual(await successor.observe(taskId), { available: false, granted: false });
    assert.ok(prior.document && successor.documentId);
    assert.notEqual(successor.documentId, prior.document);
    assert.equal(await successor.decide(prior.confirmation, prior.document, true), false);
    assert.equal(await successor.decide(prior.confirmation, false, true), false);
    assert.equal((await successor.retry(taskId)).granted, false);
    const replay = await page.send('send', {
      type: 'tasks-request', kind: 'create', requestKey: 'signed', title: 'signed', route, callId: prior.callId,
    });
    assert.deepEqual(replay, refused);
    const denied = await page.send('send', { type: 'tasks-request', kind: 'requestWriteAccess', taskId });
    assert.deepEqual(denied, refused);
    assert.deepEqual(await queue.pluginTaskQueue().inspect(taskId), { pending: [], execution: null });
    assert.equal(maker.sessions.size, restored ? 1 : 0);
    assert.equal(dispatches, 0);
    assert.deepEqual(changes, []);
    assert.deepEqual(events, []);
    assert.deepEqual(f.db.prepare('SELECT * FROM permission_writes ORDER BY rowid').all(),
      expectedChanges.map(mode => ({ task: taskId, mode })));
    assert.equal(f.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(taskId), finalMode);
    assert.equal(f.db.prepare('SELECT count(*) FROM messages WHERE session_id = ?').pluck().get(taskId), 0);
    assert.equal(readPluginTaskConfig(id, { allowMigrate: false }).permissionMode, expectedMode);
    assert.equal(await preferenceStamp(), restartedStamp);
    if (restored) {
      assertSlowFsObserved(t);
      if (scenario === 'live-commit') {
        const explicit = await page.send('send', {
          type: 'tasks-request', kind: 'send', taskId, requestKey: 'after-live-cut',
          text: 'Explicit send', expectedRevision: read.data.revision,
        }) as { ok: boolean; error?: { code: string } };
        assert.equal(explicit.ok, false);
        assert.equal(explicit.error?.code, 'PERMISSION_DENIED');
      }
      assert.equal(maker.getSession(taskId), restored);
      assert.deepEqual(restored.stablePermissionModeState, { mode: finalMode, generation: 0 });
      assert.equal(dispatches, 0);
      t.diagnostic(`writes=${expectedChanges.join('>')} session=sqlite=${finalMode} preference=${expectedMode} replay=0`);
      return;
    }
    if (restart.point.cut !== 'reply') {
      const call = (request: object) => page.send('send', { type: 'tasks-request', ...request });
      const created = await call({ kind: 'create', requestKey: 'after-cut', title: 'After restart', route }) as {
        ok: boolean; data: PluginTaskView;
      };
      assert.ok(created.ok);
      assert.notEqual(created.data.taskId, taskId);
      assert.equal(created.data.permissionMode, expectedMode);
      const send = { kind: 'send', taskId, requestKey: 'explicit-after-cut', text: 'Explicit send', expectedRevision: read.data.revision };
      type Sent = { ok: true; data: PluginTaskRun } | { ok: false; error: { code: string } };
      const result = await call(send) as Sent;
      if (expectedMode === 'ask') {
        assert.equal(result.ok, false);
        assert.equal(result.error.code, 'PERMISSION_DENIED');
        assert.equal(dispatches, 0);
        assert.equal(maker.sessions.has(taskId), false);
      } else {
        assert.ok(result.ok, JSON.stringify(result));
        const { runId } = result.data;
        const until = async (...statuses: string[]) => {
          const deadline = Date.now() + 8000;
          do {
            const state = await call({ kind: 'getRun', runId }) as Sent;
            assert.ok(state.ok);
            if (statuses.includes(state.data.status)) return;
            await new Promise(resolve => setImmediate(resolve));
          } while (Date.now() < deadline);
          assert.fail('Missing execution receipt');
        };
        await until('running');
        const replayed = await call(send) as Sent;
        assert.ok(replayed.ok);
        assert.equal(replayed.data.runId, runId);
        assert.equal(dispatches, 1);
        const live = maker.getSession(taskId)!;
        assert.equal(live.stablePermissionModeState.mode, 'acceptEdits');
        const cancelled = await call({ kind: 'cancel', runId, requestKey: 'cancel-after-cut' }) as Sent;
        assert.ok(cancelled.ok);
        await until('cancelled', 'interrupted');
        assert.equal(live.aborted, 1);
        assert.equal(await maker.closeSessionIfCurrent(live, 'idle', { onlyIfIdle: true }), 'closed');
        assert.equal(maker.sessions.has(taskId), false);
      }
      assert.equal(await preferenceStamp(), restartedStamp);
      const later = expectedMode === 'ask' ? 'acceptEdits' : 'ask';
      writePluginTaskConfig(id, { permissionMode: later });
      const laterStamp = await preferenceStamp();
      assert.notEqual(laterStamp, restartedStamp);
      const unchanged = async () => {
        assert.equal(await preferenceStamp(), laterStamp);
        assert.equal(readPluginTaskConfig(id, { allowMigrate: false }).permissionMode, later);
        assert.deepEqual(f.db.prepare('SELECT * FROM permission_writes').all(), [{ task: taskId, mode: 'acceptEdits' }]);
        assert.equal(dispatches, expectedMode === 'ask' ? 0 : 1);
        assert.deepEqual(events, []);
      };
      if (later === 'ask') {
        const next = await call({ kind: 'get', taskId }) as { ok: boolean; data: PluginTaskView };
        assert.ok(next.ok);
        assert.equal(next.data.permissionMode, 'acceptEdits');
        const denied = await call({ ...send, requestKey: 'after-revoke', expectedRevision: next.data.revision }) as Sent;
        assert.equal(denied.ok, false);
        assert.equal(denied.error.code, 'PERMISSION_DENIED');
        await unchanged();
      }
      held = true;
      await assert.rejects(successor.retry(taskId));
      held = false;
      assert.equal((await successor.retry(taskId)).granted, false);
      await unchanged();
      const switched = await signedPluginWindow(t, { dataOwnerId: 'next-owner', ownerGeneration: 2 }, confirmations, inputs, instanceId);
      await assert.rejects(switched.retry(taskId));
      await unchanged();
      await reinstall();
      assert.equal((await successor.retry(taskId)).granted, false);
      await unchanged();
      db.exec('DELETE FROM plugin_task_retirement');
      await assert.rejects(successor.retry(taskId));
      await unchanged();
      t.diagnostic(`cut=${restart.point.cut} default=${expectedMode} task=acceptEdits explicit=${dispatches} later=${later}`);
    }
    return;
  }
  const created = await page.send('send', {
    type: 'tasks-request', kind: 'create', requestKey: 'permission', title: 'Access', route,
  }) as { ok: boolean; data: PluginTaskView };
  assert.equal(created.ok, true);
  const request = (taskId: string) => page.send('send', {
    type: 'tasks-request', kind: 'requestWriteAccess', taskId,
  });
  background = created.data.taskId;
  assert.equal((await request(background) as { ok: boolean }).ok, false);
  if (!coldAnswer) attach(background);
  else assert.equal(maker.getSession(background), null);
  const example = { plugin: plugin.manifest.id, namespace: 'local', tool: 'echo' };
  const client = await signedPluginWindow(t, owner, confirmations, inputs, instanceId);
  const tasks = () => {
    const count = f.db.prepare('SELECT count(*) FROM sessions').pluck().get();
    assert.ok(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0);
    return count;
  };
  const raced = ['cleared', 'replaced', 'race-owner', 'race-held', 'race-cycled'];
  if (coldAnswer && raced.includes(scenario)) {
    const before = tasks();
    const generation = queue.profileHoldGeneration();
    const delivered: string[] = [];
    f.sandbox.received.set('signed', call => {
      delivered.push(call);
      void page.send('send', { type: 'tool-result', callId: call, ok: true, result: 'done' });
    });
    afterRestore = async () => {
      afterRestore = undefined;
      barriers++;
      if (scenario === 'cleared') f.db.prepare('UPDATE sessions SET cleared_at = ? WHERE id = ?').run(Date.now(), background);
      if (scenario === 'replaced') attach(background);
      if (scenario === 'race-owner') {
        owner.dataOwnerId = 'replacement-owner';
        owner.ownerGeneration++;
      }
      if (scenario === 'race-held' || scenario === 'race-cycled') queue.holdForDesktop('Host profile held for the trial');
      if (scenario === 'race-cycled') assert.equal(await queue.releaseDesktopHold(), true);
    };
    const settled = await client.call(background, { ...example, args: { label: 'signed' } })
      .then(value => ({ ok: value.ok }), (error: Error) => ({ ok: false, error: error.message }));
    const widened = f.db.prepare("SELECT count(*) FROM sessions WHERE permission_mode != 'ask'").pluck().get();
    t.diagnostic(`race=${scenario} barriers=${barriers} restores=${restores} sessions=${createdSessions} delivered=${delivered.length} ` +
      `created=${tasks() - before} widened=${widened} hold=${queue.profileHoldGeneration() - generation} settled=${JSON.stringify(settled)}`);
    assert.equal(barriers, 1);
    assert.equal(restores, 1);
    assert.equal(createdSessions, 1);
    assert.deepEqual(delivered, []);
    assert.equal(settled.ok, false);
    assert.equal(tasks(), before);
    assert.equal(widened, 0);
    assert.deepEqual(events, []);
    assert.deepEqual(changes, []);
    assert.equal(dispatches, 0);
    if (scenario === 'race-held') assert.equal(await queue.releaseDesktopHold(), true);
    return;
  }
  if (coldAnswer && scenario === 'race-stable') {
    afterRestore = async () => {
      afterRestore = undefined;
      barriers++;
      await Promise.resolve();
    };
  }
  if (coldAnswer && scenario === 'concurrent') {
    const before = tasks();
    const arrived = Promise.withResolvers<void>();
    let waiting = 0;
    beforeRestore = async () => {
      if (++waiting === 2) arrived.resolve();
      await arrived.promise;
    };
    const labels = ['signed', 'rival'];
    const delivered = new Map<string, string>();
    const settle = (call: Promise<{ ok: boolean }>) => call.then(value => ({ ok: value.ok }), (error: Error) => ({ ok: false, error: error.message }));
    const answers = labels.map(label => {
      const sent = Promise.withResolvers<void>();
      f.sandbox.received.set(label, call => { delivered.set(label, call); sent.resolve(); });
      const outcome = settle(client.call(background, { ...example, args: { label } }));
      return { label, outcome, ready: Promise.race([sent.promise, outcome]) };
    });
    await Promise.all(answers.map(answer => answer.ready));
    const created: Record<string, boolean> = {};
    for (const [label, call] of delivered) {
      const reply = await page.send('send', {
        type: 'tasks-request', kind: 'create', requestKey: label, title: label, route, callId: call,
      }) as { ok: boolean };
      created[label] = reply.ok;
      await page.send('send', { type: 'tool-result', callId: call, ok: true, result: 'done' });
    }
    const outcomes = await Promise.all(answers.map(answer => answer.outcome));
    t.diagnostic(`concurrent restores=${restores} sessions=${createdSessions} delivered=${[...delivered.keys()]} created=${JSON.stringify(created)} outcomes=${JSON.stringify(outcomes)}`);
    assert.equal(createdSessions, 1);
    assert.equal(delivered.size, 1);
    assert.deepEqual(Object.values(created), [true]);
    assert.equal(tasks(), before + 1);
    assert.deepEqual(outcomes.map(outcome => outcome.ok).sort(), [false, true]);
    assert.deepEqual(events, []);
    assert.equal(dispatches, 0);
    return;
  }
  const pending = Promise.withResolvers<string>();
  let delivered = 0;
  f.sandbox.received.set('signed', call => { delivered++; pending.resolve(call); });
  let result = client.call(background, { ...example, args: { label: 'signed' } });
  let callId = await Promise.race([pending.promise, result.then(() => assert.fail('Missing signed call'))]);
  let target = await page.send('send', {
    type: 'tasks-request', kind: 'create', requestKey: 'signed', title: 'signed', route, callId,
  }) as { ok: boolean; data: PluginTaskView };
  if (coldAnswer) {
    assert.ok(maker.getSession(background));
    assert.equal(restores, 1);
    assert.equal(createdSessions, 1);
    assert.equal(delivered, 1);
    assert.equal(barriers, scenario === 'race-stable' ? 1 : 0);
    assert.equal(target.ok, scenario !== 'unsigned', JSON.stringify(target));
    const count = tasks();
    const replayed = await page.send('send', {
      type: 'tasks-request', kind: 'create', requestKey: 'signed', title: 'signed', route, callId,
    }) as { ok: boolean; data?: PluginTaskView };
    assert.equal(tasks(), count);
    assert.ok(!replayed.ok || (target.ok && replayed.data?.taskId === target.data.taskId), JSON.stringify(replayed));
    const plain = await page.send('send', {
      type: 'tasks-request', kind: 'create', requestKey: 'plain', title: 'plain', route,
    }) as { ok: boolean; data: PluginTaskView };
    assert.equal(plain.ok, true);
    assert.equal(plain.data.permissionMode, 'ask');
    assert.deepEqual(await request(plain.data.taskId), refused);
    assert.equal(f.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(plain.data.taskId), 'ask');
    t.diagnostic(`cold-first=${target.ok} replay=${JSON.stringify(replayed.ok ? replayed.data?.taskId === (target.ok && target.data.taskId) : replayed)}`);
  }
  if (scenario === 'unsigned') {
    assert.equal(target.ok, false);
    await page.send('send', { type: 'tool-result', callId, ok: true, result: 'done' });
    assert.equal((await result).ok, true);
    return;
  }
  assert.equal(target.ok, true, JSON.stringify(target));
  const taskId = target.data.taskId;
  assert.equal(maker.sessions.has(taskId), false);
  if (scenario === 'before-claim') {
    const subscribed = starts.size > 0;
    attach(taskId);
    maker.sessions.delete(taskId);
    assert.equal(starts.size, 0);
    const first = request(taskId);
    const observed = await Promise.race([first, client.prompt.then(async prompt => {
      await client.decide(prompt);
      return first;
    })]);
    assert.deepEqual(observed, refused);
    assert.equal(subscribed, true);
    assert.deepEqual(await request(taskId), refused);
    await page.send('send', { type: 'tool-result', callId, ok: true, result: 'done' });
    assert.equal((await result).ok, true);
    assert.equal((await client.observe(taskId)).available, false);
    assert.equal((await client.retry(taskId)).granted, false);
    assert.deepEqual(events, []);
    assert.equal(f.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(taskId), 'ask');
    return;
  }
  const active = liveCut ? await reopen(taskId) : coldTask ? undefined : attach(taskId);
  const decision = request(taskId);
  const prompt = await Promise.race([client.prompt, decision.then(value => assert.fail(JSON.stringify(value)))]);
  if (scenario.startsWith('initial-')) {
    const grant = !scenario.endsWith('denied');
    const held = scenario === 'initial-hold';
    if (held) queue.holdForDesktop(HOLD_MESSAGE);
    assert.equal(await client.decide(prompt, false, grant), true);
    const verdict = await decision as { ok: boolean; data?: { granted: boolean } };
    if (held) assert.equal(verdict.ok, false);
    else {
      assert.equal(verdict.ok, true);
      assert.equal(verdict.data?.granted, grant);
      assert.deepEqual(await request(taskId), refused);
    }
    const sending = scenario.startsWith('initial-send');
    if (sending) {
      const call = (input: object) => page.send('send', { type: 'tasks-request', ...input });
      const view = await call({ kind: 'get', taskId }) as { ok: boolean; data: PluginTaskView };
      assert.ok(view.ok);
      const sent = Promise.withResolvers<void>();
      f.cleanup.after(maker.onSent(() => sent.resolve()));
      const run = await call({ kind: 'send', taskId, expectedRevision: view.data.revision,
        requestKey: 'initial-send', text: 'First message', context: 'New task' }) as { ok: boolean };
      assert.ok(run.ok);
      await sent.promise;
    } else if (!held) await reopen(taskId);
    if (scenario === 'initial-owner') owner.ownerGeneration++;
    if (scenario === 'initial-reload') client.reload();
    const reply = scenario === 'initial-owner' || scenario === 'initial-reload' || held
      ? assert.rejects(result) : result.then(value => assert.equal(value.ok, true));
    await page.send('send', { type: 'tool-result', callId, ok: true, result: 'done' });
    await reply;
    assert.equal(delivered, 1);
    assert.equal(f.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(taskId),
      grant && !held ? 'acceptEdits' : 'ask');
    assert.equal(f.db.prepare('SELECT COUNT(*) FROM messages WHERE session_id = ?').pluck().get(taskId), sending ? 1 : 0);
    if (sending) assert.equal(maker.getSession(taskId)?.sent.length, 1);
    return;
  }
  assert.equal(await client.decide(prompt, true), false);
  assert.equal(await client.decide(prompt), true);
  assert.equal(await client.decide(prompt), false);
  assert.deepEqual(await decision, { ok: true, data: { granted: false } });
  assert.deepEqual(await request(taskId), refused);
  await page.send('send', { type: 'tool-result', callId, ok: true, result: 'done' });
  assert.equal((await result).ok, true);
  assert.deepEqual(changes, []);
  if (scenario === 'reinstall') {
    assert.equal((await client.observe(taskId)).available, true);
    await reinstall();
    assert.equal((await client.retry(taskId)).granted, false);
    assert.equal((await client.observe(taskId)).available, false);
    assert.deepEqual(events, []);
    assert.equal(f.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(taskId), 'ask');
    return;
  }
  if (scenario === 'retired') {
    assert.equal((await client.observe(taskId)).available, true);
    const offline = await signedPluginWindow(t, owner, confirmations, { ...inputs, plugins: null }, instanceId);
    await assert.rejects(offline.observe(taskId), /Original plugin task writer unavailable/);
    await assert.rejects(offline.retry(taskId), /Original plugin task writer unavailable/);
    client.reload();
    await assert.rejects(client.retry(taskId));
    await assert.rejects(client.observe(taskId));
    assert.deepEqual(events, []);
    assert.equal(f.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(taskId), 'ask');
    return;
  }
  const mode = f.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck();
  assert.equal(mode.get(taskId), 'ask');
  const lifetime = restart ? '' : 'TEMP ';
  f.db.exec(`CREATE ${lifetime}TABLE permission_writes(task TEXT, mode TEXT);
    CREATE ${lifetime}TRIGGER count_changes AFTER UPDATE OF permission_mode ON sessions
    BEGIN INSERT INTO permission_writes VALUES(NEW.id, NEW.permission_mode); END`);
  const other = await signedPluginWindow(t, owner, confirmations, inputs, instanceId);
  other.setReadOnly(true);
  await assert.rejects(other.observe(background));
  await assert.rejects(other.observe(taskId));
  await assert.rejects(other.retry(taskId));
  other.setReadOnly(false);
  other.reload();
  assert.deepEqual(await other.observe(background), { available: false, granted: false });
  await assert.rejects(other.observe(taskId), /permission request changed/i);
  await assert.rejects(other.retry(taskId));
  await assert.rejects(client.retry(taskId));
  assert.equal((await client.observe(taskId)).available, true);
  held = true;
  await assert.rejects(client.retry(taskId));
  held = false;
  assert.equal((await client.observe(taskId)).available, true);
  const applying = client.retry(taskId);
  const confirm = await Promise.race([client.prompt, applying.then(() => assert.fail('No retry prompt'))]);
  assert.equal((await client.retry(taskId)).granted, false);
  assert.equal(await client.decide(confirm, true, true), false);
  if (scenario === 'late' || scenario === 'changed' || scenario === 'held' || scenario === 'reloaded') {
    const rejected = assert.rejects(applying);
    if (scenario === 'held') held = true;
    if (scenario === 'reloaded') {
      client.reload();
      await assert.rejects(client.observe(taskId));
    }
    if (scenario === 'late') { attach(taskId); maker.sessions.delete(taskId); }
    if (scenario === 'changed') {
      owner.dataOwnerId = 'replacement-owner';
      owner.ownerGeneration++;
    }
    await client.decide(confirm, false, true);
    await rejected;
    assert.deepEqual(events, []);
    assert.deepEqual(f.db.prepare('SELECT * FROM permission_writes').all(), []);
    assert.equal(mode.get(taskId), 'ask');
    assert.equal(readPluginTaskConfig(id, { allowMigrate: false }).permissionMode, 'ask');
    return;
  }
  if (scenario === 'live-replace') {
    assert.ok(active);
    const rejected = assert.rejects(applying);
    const next = await withSessionRestartLock(taskId, async () => {
      await maker.closeSessionIfCurrent(active);
      return reopen(taskId);
    });
    assert.notEqual(next, active);
    assert.deepEqual(active.stablePermissionModeState, next.stablePermissionModeState);
    await client.decide(confirm, false, true);
    await rejected;
    assert.equal(await client.decide(confirm, false, true), false);
    await assert.rejects(client.retry(taskId), /permission request changed/i);
    assert.deepEqual(next.stablePermissionModeState, { mode: 'ask', generation: 0 });
    assert.equal(maker.getSession(taskId), next);
    assert.equal(mode.get(taskId), 'ask');
    assert.deepEqual(f.db.prepare('SELECT * FROM permission_writes').all(), []);
    assert.equal(readPluginTaskConfig(id, { allowMigrate: false }).permissionMode, 'ask');
    assert.deepEqual(changes, []);
    assert.deepEqual(events, []);
    assert.equal(dispatches, 0);
    assertSlowFsObserved(t);
    return;
  }
  if (liveCut && restart) {
    assert.ok(active);
    assert.deepEqual(active.stablePermissionModeState, { mode: 'ask', generation: 0 });
    assert.ok(process.send);
    const receipt = async () => {
      const sent: LostGrant = {
        pid: process.pid, taskId, callId, document: client.documentId, confirmation: confirm, revision: revision(),
        preferenceStamp: await preferenceStamp(),
      };
      await new Promise<void>((resolve, reject) => process.send!(sent, error => error ? reject(error) : resolve()));
    };
    const atCommit = scenario === 'live-commit';
    if (atCommit) await receipt();
    let relocating: Promise<void> | undefined;
    let revoke: Promise<unknown> | undefined;
    const manual = createSetSessionPermissionMode({
      commitSessionPermissionMode: (key, next, remote) => commitSessionPermissionModeWith({
        maker, log: silentLog as never,
        async assertPermissionSettingsEditable() {
          assert.deepEqual(changes, rollback ? ['acceptEdits', 'ask'] : ['acceptEdits']);
          assert.deepEqual(events, rollback ? [] : ['acceptEdits']);
        },
        broadcastSessionPatched(key, patch) {
          assert.equal(key, taskId);
          events.push(String(patch.permissionMode));
        },
        async syncBotLinkedLanePermissions() {},
        markRemoteSettingPersistedInsideHandler() { assert.fail(); },
      }, key, next, remote),
    });
    const assertSettled = observeLiveCommit(t, f.db, f.dbClient, taskId, () => {
      assert.throws(() => assertSessionNotRestarting(taskId), SessionRestartInProgressError);
      assert.equal(maker.getSession(taskId), active);
      assert.deepEqual(active.stablePermissionModeState, { mode: 'acceptEdits', generation: 1 });
      assert.deepEqual(changes, ['acceptEdits']);
      assert.deepEqual(events, []);
      assert.equal(dispatches, 0);
      assert.equal(readPluginTaskConfig(id, { allowMigrate: false }).permissionMode, 'ask');
      if (atCommit) {
        assertSlowFsObserved(t);
        process.exit(restart.point.exit);
      }
      if (revoked) queueMicrotask(() => {
        assertSettled();
        assert.throws(() => assertSessionNotRestarting(taskId), SessionRestartInProgressError);
        if (rollback) relocating = updateGhostPrefsForRelocation('ghost-errand-prefs.json', raw => raw);
        revoke = manual(taskId, 'ask');
      });
    });
    if (!rollback && !atCommit) client.loseReply();
    const outcome = assert.rejects(applying, rollback ? /\[INTERNAL\] Host handler failed/ : /RESULT_UNKNOWN/);
    assert.equal(await client.decide(confirm, false, true), true);
    await outcome;
    assertSettled();
    assertSessionNotRestarting(taskId);
    assert.equal(client.lostGrant, !rollback);
    if (revoked) assert.equal(await revoke, true);
    await relocating;
    if (rollback) {
      assert.ok(checkRelocation);
      checkRelocation();
    }
    assert.deepEqual(changes, expectedChanges);
    assert.deepEqual(events, rollback ? ['ask'] : expectedChanges);
    assert.equal(mode.get(taskId), finalMode);
    assert.equal((await storage.get(taskId))?.permissionMode, finalMode);
    assert.deepEqual(active.stablePermissionModeState, { mode: finalMode, generation: expectedChanges.length });
    assert.equal(await client.decide(confirm, false, true), false);
    if (rollback) await assert.rejects(client.retry(taskId), /permission request changed/i);
    else assert.equal((await client.retry(taskId)).granted, false);
    assert.equal(dispatches, 0);
    assert.deepEqual(f.db.prepare('SELECT * FROM permission_writes ORDER BY rowid').all(),
      expectedChanges.map(mode => ({ task: taskId, mode })));
    assertSlowFsObserved(t);
    await receipt();
    process.exit(restart.point.exit);
  }
  if (restart && restart.point.cut !== 'reply') {
    expectedGrant = {
      pid: process.pid, taskId, callId, document: client.documentId, confirmation: confirm, revision: revision(),
      preferenceStamp: await preferenceStamp(),
    };
    const sent = expectedGrant;
    assert.ok(process.send);
    await new Promise<void>((resolve, reject) => process.send!(sent, error => error ? reject(error) : resolve()));
    await Promise.all([client.decide(confirm, false, true), applying]);
    assert.fail('Confirmed writer missed the requested interruption');
  }
  if (scenario === 'lost') client.loseReply();
  const reply = scenario === 'lost'
    ? assert.rejects(applying, /RESULT_UNKNOWN/)
    : applying.then(result => assert.equal(result.granted, true));
  assert.equal(await client.decide(confirm, false, true), true);
  await reply;
  assert.equal(client.lostGrant, scenario === 'lost');
  if (restart) {
    assert.equal(mode.get(taskId), 'acceptEdits');
    assert.deepEqual(events, ['acceptEdits']);
    assert.equal(dispatches, 0);
    assertSlowFsObserved(t);
    const receipt: LostGrant = {
      pid: process.pid, taskId, callId, document: client.documentId, confirmation: confirm, revision: revision(),
      preferenceStamp: await preferenceStamp(),
    };
    assert.ok(process.send);
    return new Promise<never>(() => process.send!(receipt, error => process.exit(error ? 1 : 77)));
  }
  assert.equal((await client.retry(taskId)).available, false);
  assert.equal((await client.observe(taskId)).available, false);
  assert.equal(mode.get(taskId), 'acceptEdits');
  assert.equal(mode.get(background), 'ask');
  assert.deepEqual(f.db.prepare('SELECT * FROM permission_writes').all(), [{ task: taskId, mode: 'acceptEdits' }]);
  assert.equal(f.db.prepare('SELECT count(*) FROM messages WHERE session_id = ?').pluck().get(taskId), 0);
  assert.equal(maker.sessions.has(taskId), !coldTask);
  assert.deepEqual(changes, coldTask ? [] : ['acceptEdits']);
  assert.deepEqual(events, ['acceptEdits']);
  assert.equal(readPluginTaskConfig(id, { allowMigrate: false }).permissionMode, 'acceptEdits');
  if (scenario === 'lost') {
    const call = (value: object) => page.send('send', { type: 'tasks-request', ...value });
    const read = await call({ kind: 'get', taskId }) as { ok: boolean; data: PluginTaskView };
    assert.ok(read.ok);
    const send = {
      kind: 'send', taskId, expectedRevision: read.data.revision, requestKey: 'after-lost',
      text: 'Send after recovery', context: 'Only to the selected task',
      contextAttachments: [{ name: 'instructions.txt', base64: Buffer.from('synthetic input').toString('base64') }],
    };
    let sends = 0;
    const detach = maker.onSent(() => { sends++; });
    f.cleanup.after(detach);
    type RunReply = { ok: boolean; data: PluginTaskRun };
    const first = await call(send) as RunReply;
    assert.ok(first.ok, JSON.stringify(first));
    const { runId, inputMessageId } = first.data;
    const until = async (statuses: string[]) => {
      const end = Date.now() + 8000;
      do {
        const run = await call({ kind: 'getRun', runId }) as RunReply;
        assert.ok(run.ok);
        if (statuses.includes(run.data.status)) return run.data.status;
        await new Promise(resolve => setImmediate(resolve));
      } while (Date.now() < end);
      assert.fail('Missing execution receipt');
    };
    await until(['running']);
    const live = maker.getSession(taskId)!;
    assert.equal(sends, 1);
    assert.equal(live.sent.length, 1);
    const blocks = live.sent[0] as Array<{ type: string; text?: string; path?: string }>;
    assert.ok(blocks.some(block => block.text?.includes(pluginMessageText(send.text, send.context))));
    const file = blocks.find(block => block.type === 'file');
    assert.ok(file?.path);
    assert.equal(await fs.readFile(file.path, 'utf8'), 'synthetic input');
    assert.equal((await call(send) as RunReply).data.runId, runId);
    const cancel = { kind: 'cancel', runId, requestKey: 'cancel-after-lost' };
    assert.equal((await call(cancel) as RunReply).ok, true);
    const settled = await until(['cancelled', 'interrupted']);
    assert.equal(live.aborted, 1);
    assert.equal((await call(cancel) as RunReply).ok, true);
    assert.equal(live.aborted, 1);
    await queue.dispose();
    const afterShutdown = live.aborted;
    assert.equal(afterShutdown, 2);
    assert.equal(maker.sessions.has(taskId), false);
    clearCurrentDbClient(f.dbClient);
    f.db.close();
    const reopened = await createMigratedDb(path.join(f.profile, 'cindy-queries.db'));
    const next = createDbClientForHandle({ db: reopened, drizzle: drizzle(reopened, { schema }) });
    setCurrentDbClient(next, f.ownerId);
    f.cleanup.after(() => { clearCurrentDbClient(next); reopened.close(); });
    queue = newQueue();
    bindPluginTaskCreation(inputs, { plugins: () => f.runtime, current: f.runtime.current, sessionCreated() {} });
    assert.deepEqual(await client.observe(taskId), { available: false, granted: false });
    assert.equal((await client.retry(taskId)).granted, false);
    assert.equal(reopened.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(taskId), 'acceptEdits');
    const replayed = await call(send) as RunReply;
    assert.ok(replayed.ok, JSON.stringify(replayed));
    assert.equal(replayed.data.runId, runId);
    assert.equal(replayed.data.status, settled);
    assert.equal((await call(cancel) as RunReply).ok, true);
    assert.equal((await call({ kind: 'getRun', runId }) as RunReply).data.status, settled);
    const history = reopened.prepare('SELECT content FROM messages WHERE session_id = ? AND client_id = ?')
      .pluck().all(taskId, inputMessageId);
    assert.equal(history.length, 1);
    assert.equal(JSON.parse(String(history[0])).text, pluginMessageText(send.text, send.context));
    assert.equal(String(history[0]).includes('instructions.txt'), false);
    assert.deepEqual(events, ['acceptEdits']);
    assert.equal(readPluginTaskConfig(id, { allowMigrate: false }).permissionMode, 'acceptEdits');
    assert.equal(live.aborted, afterShutdown);
    assert.equal(maker.sessions.has(taskId), false);
    assert.equal(sends, 1);
  }
  assertSlowFsObserved(t);
}

test('device-sync-request serves approved deviceSync plugins through the Host credential codec and resumes after a desktop pause', async t => {
  const mask = (bytes: Buffer) => Buffer.from(bytes.map(byte => byte ^ 0x5a));
  const codec = {
    encrypt: (value: string) => mask(Buffer.from(value, 'utf8')).toString('base64'),
    decrypt: (value: string) => mask(Buffer.from(value, 'base64')).toString('utf8'),
  };
  const manifest = (id: string, deviceSync: boolean) => ({
    schemaVersion: 3, minCindyVersion: '0.1.97', id, name: id, kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
    tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object' } }],
    ...(deviceSync ? { deviceSync: true } : {}),
  });
  const f = await createQueryRuntimeFixture(t, {
    credentials: { read: () => null, write() {}, remove: () => true, ...codec },
    plugins: [
      { id: 'sync-full', manifest: manifest('sync-full', true), approve: {} },
      { id: 'sync-none', manifest: manifest('sync-none', false), approve: {} },
    ],
  });
  const frames: Array<{ peer: string; frame: { kind?: string; publicKey?: string } }> = [];
  const link = attachHostPluginSyncLink({
    self: () => 'host', online: () => true, peers: () => ['mac'], peerName: () => 'Studio',
    eligible: peer => peer === 'mac', revokedByRemote: () => false,
    send: (peer, frame) => { frames.push({ peer, frame: frame as { kind?: string; publicKey?: string } }); },
  });
  t.after(() => link.detach());
  const page = f.pages.get('sync-full')!;
  const status = () => page.send('send', { type: 'device-sync-request', op: 'status' }) as Promise<{ online: boolean; peers: unknown[] }>;

  const ready = await status();
  assert.deepEqual({ online: ready.online, peers: ready.peers }, { online: true, peers: [{ deviceId: 'mac', deviceName: 'Studio' }] });
  assert.deepEqual(
    await f.pages.get('sync-none')!.send('send', { type: 'device-sync-request', op: 'status' }),
    { ok: false, errorCode: 'SYNC_NOT_ALLOWED' },
  );
  assert.deepEqual(
    await page.send('send', { type: 'device-sync-request', op: 'selectAutomationHost', revision: 0, useThisDevice: true }),
    { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' },
  );

  assert.deepEqual(
    await page.send('send', { type: 'device-sync-request', op: 'request', peer: 'mac', data: {} }),
    { ok: false, errorCode: 'SYNC_CONNECTING' },
  );
  const keyFile = ownerScopedPath(f.profile, f.ownerId, DEVICE_SYNC_KEY_FILE_NAME);
  const disk = await fs.readFile(keyFile, 'utf8');
  const stored = JSON.parse(codec.decrypt(disk)) as { publicKey: string; privateKey: string };
  assert.ok(!disk.includes(stored.privateKey));
  assert.deepEqual(frames, [{ peer: 'mac', frame: { version: 1, kind: 'key', publicKey: stored.publicKey } }]);

  const mac = generateDeviceSyncIdentity();
  link.receive('mac', { version: 1, kind: 'key', publicKey: mac.publicKey });
  for (let turn = 0; turn < 200_000 && frames.length < 2; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(frames[1], { peer: 'mac', frame: { version: 1, kind: 'key', publicKey: stored.publicKey } });
  assert.equal((JSON.parse(codec.decrypt(await fs.readFile(keyFile, 'utf8'))) as { peers: Record<string, string> }).peers.mac, mac.publicKey);

  f.runtime.pauseForDesktop(HOLD_MESSAGE);
  await assert.rejects(page.send('send', { type: 'device-sync-request', op: 'status' }), /HOST_PROFILE_IN_USE_BY_DESKTOP/);
  const restarted = f.sandbox.waitForPage(4);
  assert.equal(await f.runtime.resumeAfterDesktop(), true);
  await restarted;
  const id = installedGhostStoragePart(f.installed.get('sync-full')!);
  let replacement: SubstitutePage | undefined;
  for (const candidate of f.sandbox.pages.slice(2)) {
    if ((await candidate.send('ping') as { id: string }).id === id) replacement = candidate;
  }
  const resumed = await replacement!.send('send', { type: 'device-sync-request', op: 'status' }) as { online: boolean };
  assert.equal(resumed.online, true, 'resuming the plugin runtime must bring device sync back online');
});
