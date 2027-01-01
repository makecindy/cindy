import { pluginPreviewAddresses } from '../../../desktop/src/main/loopback-tunnel/pluginPreviewAddresses.js';
import { createHostPluginWindowOpens, type HostPluginWindowOpenCall } from '../agent/wave4/pluginWindowOpensCore.js';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { chromium } from 'playwright-core';

import {
  beginAppSessionBoundary,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  LOCAL_DATA_OWNER_ID,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { findHostIpcEntry, HOST_IPC_FAMILIES, HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { ghostsIpcBindings } from '../ipc-bindings/ghosts.js';
import { PluginCallRecords } from '../../../desktop/src/main/cindy-brain/pluginCallRecordsCore.js';
import { currentCallStore } from '../../../desktop/src/main/cindy-brain/pluginCallStore.js';
import { getGhostCard, upsertGhostCard } from '../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { readGhostRecommendationEntries } from '../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { createGhostPageBridge } from '../../../desktop/src/shared/ghostPageBridge.js';
import { encodeCatalogModelPin } from '../../../desktop/src/shared/catalogModelPin.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostPluginWindowPrompts } from '../agent/wave4/pluginConfirmationsCore.js';
import { withPluginWindowOpens } from '../assembly/wave4-plugin-confirmations-window.js';
import { issueHostPickedDirectory, type HostPluginPickPlatform } from '../agent/wave4/pluginPickDialogsCore.js';
import type { HostPluginWorkspacePlatform } from '../agent/wave4/pluginWorkspaceRequestsCore.js';
import { getDirDepositVault } from '../../../desktop/src/main/cindy-brain/dirDeposit.js';
import { getGhostPickedDirectory, isGhostPickedDir } from '../../../desktop/src/main/cindy-brain/pickGrantsStore.js';
import { dispatchPluginTaskOrigin } from './pluginTaskOriginCore.js';
import { hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { createHostPluginCindyRequests } from './pluginCindyRequestCore.js';
import { createHostPluginCindyImagePorts } from '../assembly/plugin-cindy-images.js';
import { createHostPluginOneshotTextPorts } from '../assembly/plugin-oneshot-text.js';
import type { HostPluginOneshotAgent } from './pluginOneshotTextCore.js';
import type { HostPluginEvaluation } from './pluginCindyEvaluateCore.js';
import {
  setPluginEventSink,
  setPluginEventSubscriptions,
} from '../../../desktop/src/main/scheduler-host/webhook/pluginEvents.js';
import { HOST_ROUTINE_EVENTS_NOT_READY } from './pluginRoutineEventsCore.js';
import type { HostPluginCindySearchPorts } from './pluginCindySearchCore.js';
import { createHostPluginPipeCore } from './pluginPipeCore.js';
import { createHostPluginRuntime } from './runtime.js';

const MEDIA_TABLES = `
  CREATE TABLE media_blobs (hash TEXT PRIMARY KEY NOT NULL, ext TEXT NOT NULL, mime_type TEXT NOT NULL,
    bytes INTEGER NOT NULL, is_cache INTEGER DEFAULT 0 NOT NULL, created_at INTEGER NOT NULL, last_access_at INTEGER NOT NULL);
  CREATE TABLE media_refs (id TEXT PRIMARY KEY NOT NULL, hash TEXT NOT NULL REFERENCES media_blobs(hash) ON DELETE CASCADE,
    ref_kind TEXT NOT NULL, ref_id TEXT NOT NULL, origin_session_id TEXT, origin_kind TEXT, origin_id TEXT, label TEXT,
    created_at INTEGER NOT NULL);
`;
const HOLD_MESSAGE = 'HOST_PROFILE_IN_USE_BY_DESKTOP: pipe fixture hold';
const silentLog = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
  child() { return silentLog; },
};

interface SubstitutePage {
  isClosed(): boolean;
  simulateGone(reason: 'close' | 'crash'): void;
  send(kind: 'ping' | 'send', payload?: unknown): Promise<unknown>;
}

function installSandboxSubstitute(t: TestContext) {
  const pages: SubstitutePage[] = [];
  const delivered: Array<{ type?: string; callId?: string; entryLoaded?: boolean }> = [];
  let entryGate: Promise<void> | null = null;
  let entryHeld: (() => void) | null = null;
  const waiters: Array<{ count: number; resolve: (page: SubstitutePage) => void }> = [];
  let contexts = 0;
  let contextsClosed = 0;
  let pagesClosed = 0;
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
        contexts += 1;
        return {
          once() {}, on() {}, route() {}, routeWebSocket() {},
          browser: () => browser,
          async close() { contextsClosed += 1; },
          async newPage() {
            let closed = false;
            let loadUrl = '';
            let binding: ((source: { page: unknown; frame: unknown }, kind: string, payload?: unknown) => Promise<unknown>) | null = null;
            let scriptCalls = 0;
            let entryLoaded = false;
            const frame = { url: () => loadUrl };
            const listeners = new Map<string, () => void>();
            const page = {
              on(event: string, listener: () => void) { listeners.set(event, listener); },
              isClosed: () => closed,
              simulateGone(reason: 'close' | 'crash') {
                if (reason === 'close') closed = true;
                listeners.get(reason)?.();
              },
              mainFrame: () => frame,
              route() {},
              async close() { closed = true; pagesClosed += 1; },
              async exposeBinding(_name: string, fn: NonNullable<typeof binding>) { binding = fn; },
              async goto(url: string) { loadUrl = url; },
              async addScriptTag() {
                scriptCalls += 1;
                if (scriptCalls === 2) {
                  if (entryGate) entryHeld?.();
                  await entryGate;
                  entryLoaded = true;
                  notifyLoaded(page);
                }
              },
              async evaluateHandle() {
                return { async evaluate(_deliver: unknown, envelope: { type?: string; callId?: string }) {
                  if (envelope && typeof envelope === 'object') delivered.push({ ...envelope, entryLoaded });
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
    pages,
    delivered,
    holdEntryScripts() {
      let release!: () => void;
      entryGate = new Promise(resolve => { release = resolve; });
      const held = new Promise<void>(resolve => { entryHeld = resolve; });
      return { held, release: () => { entryGate = null; entryHeld = null; release(); } };
    },
    waitForPage(count: number): Promise<SubstitutePage> {
      if (pages.length >= count) return Promise.resolve(pages[count - 1]!);
      return new Promise(resolve => { waiters.push({ count, resolve }); });
    },
    contexts: () => contexts,
    contextsClosed: () => contextsClosed,
    pagesClosed: () => pagesClosed,
  };
}

async function createRuntimeFixture(
  t: TestContext,
  opts: {
    requiresCindyAccount?: boolean;
    maintenance?: { closed: boolean; assertAccepting(): void };
    assertWritable?: () => void;
    sessionContext?: { routeGeneration: string; sample: { usedTokens: number; sampledAt: number; contextWindow: number } };
    changeChecks?: boolean | 'on-demand';
    windowOpens?: boolean;
    media?: boolean;
    imageCatalog?: Pick<ReturnType<typeof createHostPluginCindyImagePorts>, 'prepare' | 'config'>;
    oneshot?: HostPluginOneshotAgent['requestUtilityText'];
    textModels?: { fetch: typeof fetch; evaluate: HostPluginEvaluation['callEvaluate'] };
    search?: Omit<HostPluginCindySearchPorts, 'claims'>;
    pickPlatform?: HostPluginPickPlatform & Partial<HostPluginWorkspacePlatform>;
    workspace?: boolean;
    routineEvents?: boolean;
    onDemand?: boolean;
  } = {},
) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-plugin-pipe-'));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const ownerId = opts.requiresCindyAccount ? 'cloud-owner' : LOCAL_DATA_OWNER_ID;
  configureHostOwner({ userDataDir: profile, ownerId: opts.requiresCindyAccount ? ownerId : null });
  if (opts.requiresCindyAccount) commitVolatileAppSession('cloud', ownerId, true);
  else commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);

  const db = new Database(path.join(profile, 'pipe.sqlite'));
  db.exec(`
    CREATE TABLE ghost_cards (
      call_id TEXT PRIMARY KEY,
      ghost_id TEXT,
      session_id TEXT,
      html TEXT,
      height INTEGER,
      v INTEGER,
      updated_at INTEGER
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      status TEXT,
      source TEXT,
      orca_role TEXT,
      remote_host_id TEXT
    );
    INSERT INTO sessions (id, status, source, orca_role)
      VALUES ('sess-active', 'active', 'desktop', NULL),
             ('sess-archived', 'archived', 'desktop', NULL),
             ('sess-worker', 'active', 'desktop', 'worker');
  `);
  db.exec(fsSync.readFileSync(new URL('../../../desktop/drizzle/0187_plugin_call_records.sql',import.meta.url),'utf8'));
  if (opts.media) db.exec(MEDIA_TABLES);
  const dbClient = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(dbClient, ownerId);
  cleanup.after(() => { clearCurrentDbClient(dbClient); db.close(); });

  const manager = createHostGhostManager({ userDataDir: profile, ownerId });
  cleanup.after(() => manager.disposeNotificationIndex());

  const archive = await writeTestCindyPackage(path.join(profile, 'pipe-plugin.cindy'), {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'pipe-plugin',
    name: 'Pipe Plugin',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    launch: opts.onDemand ? 'on-demand' : 'resident',
    card: {},
    mail: true,
    notify: true,
    badge: true,
    panel: { html: 'panel.html' },
    subscribe: { topics: ['session', 'turn'] },
    tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object' } }],
    ...(opts.media || opts.oneshot || opts.textModels || opts.search || opts.imageCatalog
      ? { cindy: {
        ...(opts.imageCatalog ? { image: ['generate'] } : {}),
        ...(opts.media ? { media: ['deposit'] } : {}),
        ...(opts.oneshot ? { text: ['oneshot'] } : {}),
        ...(opts.textModels ? { embed: ['text'], models: ['decisions', 'rerank'] } : {}),
        ...(opts.search ? { search: ['web'] } : {}),
      } }
      : {}),
    ...(opts.changeChecks ? { agent: { checks: true } } : {}),
    ...(opts.windowOpens ? { agent: { schedule: true }, taskView: { html: 'panel.html' }, preview: { hosts: ['example.test', 'localhost', '127.0.0.1'] } } : {}),
    ...(opts.pickPlatform ? { pick: true } : {}),
    ...(opts.workspace ? { workspace: true } : {}),
    ...(opts.routineEvents ? { routineEvents: { events: [{ type: 'ticket.created', name: 'New ticket', fields: ['queue'] }] } } : {}),
    ...(opts.requiresCindyAccount ? { network: { hosts: ['example.invalid'], secrets: [{ key: 'tok', label: 'Tok', source: 'login-email', inject: { header: 'X-Email', format: '{value}' } }] } } : {}),
  }, { 'main.js': '', 'panel.html': '<!doctype html><html><body></body></html>' });
  const installed = await manager.install(archive, {
    namespace: 'local', uiCapabilityApproved: true, ...(opts.changeChecks ? { checksCapabilityApproved: true } : {}),
  });
  assert.ok('ghost' in installed && installed.ghost, JSON.stringify(installed));
  const id = installedGhostStoragePart(installed.ghost);
  let providerId: string | null = null;
  if (opts.changeChecks) {
    db.exec(`CREATE TABLE messages (
      id TEXT PRIMARY KEY, session_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT
    )`);
    const provider = await manager.install(await writeTestCindyPackage(path.join(profile, 'check-provider.cindy'), {
      schemaVersion: 3, minCindyVersion: '0.1.61', id: 'check-provider', name: 'Check Provider', kind: 'chip',
      version: '1.0.0', entry: 'main.js', launch: opts.changeChecks === 'on-demand' ? 'on-demand' : 'resident', panel: { html: 'panel.html' },
      agent: { checks: true, checkSources: ['inbox'] },
    }, { 'main.js': '', 'panel.html': '<!doctype html><html><body></body></html>' }),
    { namespace: 'local', uiCapabilityApproved: true, checksCapabilityApproved: true });
    assert.ok('ghost' in provider && provider.ghost, JSON.stringify(provider));
    providerId = installedGhostStoragePart(provider.ghost);
  }

  let desktopHeld = false;
  const workspaceCreated: string[] = [];
  const pushes: Array<{ channel: string; payload: unknown }> = [];
  const clock = { now: 100_000 };
  const broker = opts.windowOpens ? createHostConfirmations({ current: () => true, onRegistered() {} }) : null;
  if (broker) cleanup.after(() => broker.close());
  const admission = {
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => false,
    assertWritable() { if (desktopHeld) throw new Error(HOLD_MESSAGE); },
    profileHoldGeneration: () => 0,
  };
  const pluginWindowPrompts = broker
    ? withPluginWindowOpens(createHostPluginWindowPrompts({
      confirmations: broker, admission, lease: () => null, readOwnerStamp: getActiveDataOwnerPushStamp,
    }), broker, { readOwnerStamp: getActiveDataOwnerPushStamp, now: () => clock.now,
      ...(opts.pickPlatform ? { platform: () => opts.pickPlatform } : {}),
      ...(opts.workspace ? { admission, drafts: {
        emitSessionCreated: (sessionId: string) => { workspaceCreated.push(sessionId); },
        notifyPluginSessionCreated: ({ sessionId }: { sessionId: string }) => { workspaceCreated.push(sessionId); },
      } } : {}) })
    : undefined;
  const oneshotGraph = opts.oneshot
    ? { maker: { fixture: 'maker' } as never, autoReview: { oneShot: { requestUtilityText: opts.oneshot } } }
    : null;
  const runtime = await createHostPluginRuntime({
    profileDir: profile,
    ownerId,
    manager,
    log: silentLog,
    maintenance: opts.maintenance,
    assertWritable: opts.assertWritable,
    isProfileHeld: () => desktopHeld,
    assets: { bridgeSource: '', executablePath: undefined, nodeWorker: '', libraryWorker: '', close: async () => {} },
    credentials: { read: () => null, write() {}, remove: () => true },
    getLoginEmail: () => null,
    getSession: sessionId => sessionId === 'sess-active' && opts.sessionContext
      ? ({ agentKind: 'codex', readCurrentContext: () => opts.sessionContext! } as never)
      : undefined,
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    invalidateFileConfirmations() {},
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish(channel, payload) { pushes.push({ channel, payload }); },
    ...(pluginWindowPrompts ? { pluginWindowPrompts } : {}),
    ...(opts.textModels ? { cindyTextModels: {
      embed: {
        config: () => ({ models: [{ id: 'text-embedding-3-small', label: 'Small', providerId: 'xd', supportsEdit: false }],
          defaults: { standard: 'text-embedding-3-small', draft: 'text-embedding-3-small', best: 'text-embedding-3-small' } }),
        gateway: () => ({ endpoint: 'https://gateway.fixture.invalid', credential: 'pipe-key', reportRejected() {} }),
        isRouteDisabled: () => false,
        fetch: opts.textModels.fetch,
        usageRecorder: () => ({ observe: async () => {}, close() {} }),
        modelAccess: { ready: () => true, transient: () => false },
        inflightLimit: () => null,
      },
      evaluation: { callEvaluate: opts.textModels.evaluate, readEvaluationImageFile: async () => Buffer.alloc(0) },
    } } : {}),
    ...(opts.oneshot ? { oneshotText: createHostPluginOneshotTextPorts({
      graph: () => oneshotGraph,
      modelAccess: () => null,
      modelGroups: () => ({ localRouteCandidatesInPickOrder: () => [] }),
      auxiliaryModels: () => ({ hasOneshotProviderCredential: () => true }),
    }) } : {}),
    ...(opts.search ? { cindySearch: opts.search } : {}),
    ...(opts.imageCatalog ? { cindyImages: {
      ...createHostPluginCindyImagePorts({ modelAccess: () => null, holdGeneration: () => 0, assertWritable() {} }),
      ...opts.imageCatalog,
    } } : {}),
  });
  cleanup.after(() => runtime.close());
  const windowPushes: Array<{ document: string; channel: string; payload: Record<string, unknown> }> = [];
  const connection = broker?.connect('local', () => false);
  function openWindow(document: string, windowRole: 'main' | 'secondary', owner = getActiveDataOwnerPushStamp()) {
    assert.ok(connection);
    const sender = Object.assign((event: { channel: string; payload: Record<string, unknown> }) => {
      windowPushes.push({ document, channel: event.channel, payload: event.payload });
      return true;
    }, { bindWindow: () => ({ windowRole, connectionGeneration: 1 }) });
    const registration = connection.registerDocument(document, owner, sender as never);
    assert.ok(registration);
    assert.ok(registration.bindAuthenticatedRequest({
      caller: 'local', callerDocument: document, nativeHostInstance: 'instance', owner,
      signal: t.signal, assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {},
    } as never));
    return registration;
  }

  return {
    profile,
    ownerId,
    db,
    dbClient,
    manager,
    runtime,
    id,
    ghost: installed.ghost,
    providerId,
    pushes,
    windowPushes,
    workspaceCreated,
    openWindow,
    clock,
    setHeld(next: boolean) { desktopHeld = next; },
  };
}

function assertSlowFsObserved(t: TestContext) {
  if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
  const state = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first?: number[] } | undefined;
  const delays = state?.first ?? [];
  assert.ok(delays.some(delay => delay > 0), 'expected positive slow-fs delay');
  t.diagnostic(`positive slow-fs delay max=${Math.max(...delays)}ms count=${delays.filter(d => d > 0).length}`);
}

test('Host plugin sandbox routes ping and send through lifecycle, session state, card reopen, and account gates', async t => {
  const browser = installSandboxSubstitute(t);
  const maintenance = { closed: false, assertAccepting() {} };
  const f = await createRuntimeFixture(t, {
    maintenance,
    sessionContext: {
      routeGeneration: 'route-4',
      sample: { usedTokens: 2500, sampledAt: 1_700_000_000_000, contextWindow: 10_000 },
    },
  });
  const pageLoaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await pageLoaded;
  assert.equal(browser.pages.length, 1);

  assert.deepEqual(await page.send('ping'), { ok: true, id: f.id });
  assert.deepEqual(await page.send('send', { type: 'host-request', kind: 'app-context' }), {
    ok: true, context: { region: 'global', locale: 'en' },
  });

  const rec = await page.send('send', {
    type: 'recommendations-update',
    items: [{ id: 'rec-1', label: 'Check', prompt: 'Inspect' }],
  });
  assert.deepEqual(rec, { ok: true });
  assert.ok(readGhostRecommendationEntries().some(entry => entry.id === f.id));

  const states = await page.send('send', {
    type: 'session-state-request',
    sessionIds: ['sess-active', 'sess-archived', 'sess-worker', 'sess-missing'],
  });
  assert.deepEqual(states, {
    ok: true,
    sessions: [
      { sessionId: 'sess-active', status: 'active' },
      { sessionId: 'sess-archived', status: 'archived' },
      { sessionId: 'sess-worker', status: 'out_of_scope' },
      { sessionId: 'sess-missing', status: 'out_of_scope' },
    ],
  });

  await upsertGhostCard({
    callId: 'persisted-card',
    ghostId: f.id,
    sessionId: 'sess-active',
    html: '<p>before</p>',
    height: 120,
    v: 1,
    updatedAt: Date.now(),
  });
  f.runtime.cards.registerCall('active-tool-call', {
    ghostId: f.id,
    sessionId: 'sess-active',
    toolUseId: null,
    logicalGhostId: f.id,
    remoteHostId: null,
  });
  const reopened = await page.send('send', {
    type: 'card-update',
    callId: 'persisted-card',
    sourceCallId: 'active-tool-call',
    html: '<p>reopened</p>',
    v: 2,
  });
  assert.deepEqual(reopened, { ok: true });
  await f.runtime.cards.flushWrites();
  assert.equal((await getGhostCard('persisted-card'))?.html, '<p>reopened</p>');

  const deniedUsage = await page.send('send', { type: 'context-usage-request', callId: 'unknown-call' });
  assert.deepEqual(deniedUsage, { ok: false, errorCode: 'PERMISSION_DENIED' });

  maintenance.closed = true;
  await assert.rejects(page.send('ping'), /maint|stop|busy|retry|升级|维护/i);
  await assert.rejects(page.send('send', { type: 'notify', text: 'during maintenance' }), /maint|stop|busy|retry|升级|维护/i);
  maintenance.closed = false;

  const releaseHold = f.runtime.builtinChanges.hold(f.id);
  try {
    await assert.rejects(page.send('ping'), /PLUGIN_PAGE_UNAVAILABLE/);
    await assert.rejects(page.send('send', { type: 'notify', text: 'during retirement hold' }), /PLUGIN_PAGE_UNAVAILABLE/);
  } finally {
    releaseHold();
  }
  assert.deepEqual(await page.send('ping'), { ok: true, id: f.id });
  assertSlowFsObserved(t);
});

test('Host plugin pipe rejects ping and send during app session boundary or after owner change', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { requiresCindyAccount: true });
  const pageLoaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await pageLoaded;
  assert.deepEqual(await page.send('ping'), { ok: true, id: f.id });

  const releaseBoundary = beginAppSessionBoundary();
  try {
    await assert.rejects(page.send('ping'), /PLUGIN_PAGE_UNAVAILABLE|PERMISSION_DENIED/);
    await assert.rejects(page.send('send', { type: 'notify', text: 'during boundary' }), /PLUGIN_PAGE_UNAVAILABLE/);
  } finally {
    releaseBoundary();
  }
  await assert.rejects(page.send('ping'), /PLUGIN_PAGE_UNAVAILABLE/);

  commitVolatileAppSession('local', null, true);
  await assert.rejects(page.send('ping'), /PLUGIN_PAGE_UNAVAILABLE|PERMISSION_DENIED/);
  await assert.rejects(page.send('send', { type: 'notify', text: 'after owner switch' }), /PLUGIN_PAGE_UNAVAILABLE/);
  assertSlowFsObserved(t);
});

test('Host pauseForDesktop drains in-flight pipe requests, blocks stale pages, and recovers cleanly on resumeAfterDesktop', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t);
  const pageLoaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await pageLoaded;
  assert.equal(browser.contexts(), 1);

  const started = Promise.withResolvers<void>();
  const releaseDb = Promise.withResolvers<void>();
  const originalSelect = f.dbClient.drizzle.select.bind(f.dbClient.drizzle);
  t.mock.method(f.dbClient.drizzle, 'select', (...args: Parameters<typeof originalSelect>) => {
    const query = originalSelect(...args);
    const originalFrom = query.from.bind(query);
    query.from = ((...fromArgs: Parameters<typeof originalFrom>) => {
      const fromQuery = originalFrom(...fromArgs);
      const originalWhere = fromQuery.where.bind(fromQuery);
      fromQuery.where = (async (...whereArgs: Parameters<typeof originalWhere>) => {
        started.resolve();
        await releaseDb.promise;
        return await originalWhere(...whereArgs);
      }) as typeof fromQuery.where;
      return fromQuery;
    }) as typeof query.from;
    return query;
  });

  const inFlight = page.send('send', { type: 'session-state-request', sessionIds: ['sess-active'] });
  await started.promise;
  assert.equal(f.runtime.isPluginBusy(f.id), true);

  f.setHeld(true);
  f.runtime.pauseForDesktop(HOLD_MESSAGE);

  await assert.rejects(page.send('ping'), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(page.send('send', { type: 'notify', text: 'while paused' }), { code: 'PRECONDITION_FAILED' });

  f.setHeld(false);
  let resumedDone = false;
  const resuming = f.runtime.resumeAfterDesktop().then(value => {
    resumedDone = true;
    return value;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(resumedDone, false, 'resumeAfterDesktop must wait for in-flight pipe drain');

  const resumedPage = browser.waitForPage(2);
  releaseDb.resolve();
  await assert.rejects(inFlight, /PLUGIN_PAGE_UNAVAILABLE|PRECONDITION_FAILED/);
  assert.equal(await resuming, true);
  const nextPage = await resumedPage;
  assert.equal(f.runtime.isPluginBusy(f.id), false);
  assert.equal(browser.contexts(), 1);
  assert.equal(browser.pages.length, 2);
  await assert.rejects(page.send('ping'), /PLUGIN_PAGE_UNAVAILABLE/);
  assert.deepEqual(await nextPage.send('ping'), { ok: true, id: f.id });
  assertSlowFsObserved(t);
});

test('without an original-window subscription the Host runtime pipe never sends control state or reports it as observed', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t);
  const pageLoaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await pageLoaded;
  const sent: unknown[] = [];
  const bridge = createGhostPageBridge({
    ping: () => page.send('ping') as never,
    send: payload => { sent.push(payload); return page.send('send', payload); },
  });

  assert.deepEqual(await bridge.api.ping(), { ok: true, id: f.id }, 'the Host ping reports no native UI consumers');
  const capabilities = await page.send('send', { type: 'host-request', kind: 'capabilities' }) as { surfaces?: { nativeUi?: unknown } };
  assert.equal(capabilities.surfaces?.nativeUi, true, 'the Host runtime offers native UI controls to original windows');
  assert.equal(bridge.api.ui.hasConsumers('status'), false);
  assert.equal(bridge.api.ui.hasConsumers('status', { sessionId: 'sess-active' }), false);
  assert.deepEqual(await bridge.api.ui.updateContribution('status', () => ({ title: 'Ready' })), { ok: true, observed: false });
  assert.deepEqual(await bridge.api.ui.updateContribution('status', () => ({ title: 'Ready' }), { sessionId: 'sess-active', clientId: 'client-a' }),
    { ok: true, observed: false });
  assert.deepEqual(sent, [], 'without a subscriber the SDK sends nothing to the Host');
  assert.equal(browser.delivered.some(item => item.type === 'ui-consumers'), false, 'no window subscription reaches the Host page');

  assert.deepEqual(await page.send('send', { type: 'ui-state-update', updates: [{ id: 'status', state: { title: 'Ready' } }] }),
    { ok: true, observed: [false] }, 'a raw update without a subscriber is reported unobserved');
  assert.equal(f.pushes.some(push => /plugin-ui/.test(push.channel)), false, 'nothing is broadcast to windows');
});

test('Host runtime serves context usage for a pending tool call', async t => {
  const browser = installSandboxSubstitute(t);
  const maintenance = { closed: false, assertAccepting() {} };
  const f = await createRuntimeFixture(t, {
    maintenance,
    sessionContext: {
      routeGeneration: 'route-4',
      sample: { usedTokens: 2500, sampledAt: 1_700_000_000_000, contextWindow: 10_000 },
    },
  });
  const pageLoaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await pageLoaded;
  const call = f.runtime.callTool({ ghostId: f.id, tool: 'echo', args: {}, sessionId: 'sess-active', timeoutMs: 2_500 } as never);
  while (!browser.delivered.some(item => item.type === 'tool-call' && item.callId)) {
    t.signal.throwIfAborted();
    await new Promise(resolve => setImmediate(resolve));
  }
  const callId = browser.delivered.find(item => item.type === 'tool-call')!.callId!;
  assert.deepEqual(await page.send('send', { type: 'context-usage-request', callId }), {
    ok: true,
    status: 'available',
    source: 'codex-last-input',
    routeGeneration: 'route-4',
    usedTokens: 2500,
    sampledAt: 1_700_000_000_000,
    windowTrusted: true,
    contextWindow: 10_000,
    percentage: 25,
  });
  await page.send('send', { type: 'tool-result', callId, ok: true, result: 'done' });
  assert.deepEqual(await call, { ok: true, result: 'done' });
});

test('Host runtime.close aborts delivery, drains in-flight pipe calls, and refuses post-close writes', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t);
  const pageLoaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await pageLoaded;

  const entered = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  let observedCurrentAfterClose: boolean | null = null;
  const originalHandle = f.runtime.mailCards.handle.bind(f.runtime.mailCards);
  t.mock.method(f.runtime.mailCards, 'handle', async (id: string, payload: unknown, isCurrent: () => boolean) => {
    assert.equal(isCurrent(), true);
    entered.resolve();
    await unblock.promise;
    observedCurrentAfterClose = isCurrent();
    return originalHandle(id, payload, isCurrent);
  });

  const pendingSend = page.send('send', {
    type: 'mail-draft-update',
    callId: 'close-draft',
    draft: { subject: 'late' },
  });
  await entered.promise;
  assert.equal(f.runtime.isPluginBusy(f.id), true);

  let closeFinished = false;
  const closing = f.runtime.close().then(() => { closeFinished = true; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(closeFinished, false, 'runtime.close must wait for in-flight pipe call to drain');
  await assert.rejects(page.send('ping'), /PLUGIN_PAGE_UNAVAILABLE|PLUGIN_RUNTIME_STOPPED/);
  await assert.rejects(
    page.send('send', { type: 'recommendations-update', items: [{ id: 'late', title: 'Late', prompt: 'No' }] }),
    /PLUGIN_PAGE_UNAVAILABLE|PLUGIN_RUNTIME_STOPPED/,
  );

  unblock.resolve();
  await assert.rejects(pendingSend, /PLUGIN_RUNTIME_STOPPED|PLUGIN_PAGE_UNAVAILABLE/);
  await closing;
  assert.equal(observedCurrentAfterClose, false, 'dispose must abort delivery signal so in-flight current() flips false');
  assert.equal(f.runtime.isPluginBusy(f.id), false);
  assert.deepEqual(readGhostRecommendationEntries(), []);
  assertSlowFsObserved(t);
});

test('createHostPluginPipeCore enforces epoch, context usage, drain timeout, and close boundaries directly', async () => {
  const ghost: InstalledGhost = {
    dir: '/fixture/pipe',
    enabled: true,
    approval: { state: 'approved', revision: 'r1' },
    manifest: {
      schemaVersion: 3,
      id: 'pipe-unit',
      name: 'Pipe Unit',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      subscribe: { topics: ['turn'] },
    },
  };
  let closed = false;
  let paused = false;
  let dbOwnerCurrent = true;
  const controller = new AbortController();
  const blocker = Promise.withResolvers<unknown>();
  const core = createHostPluginPipeCore({
    ownerId: 'owner-a',
    signal: () => controller.signal,
    isClosed: () => closed,
    pauseFailure: () => paused ? { ok: false, errorCode: 'PRECONDITION_FAILED', message: HOLD_MESSAGE } : null,
    canWriteProjection: () => !paused,
    isCurrent: () => !closed,
    isAvailableForSession: () => true,
    admit: () => null,
    getGhost: () => ghost,
    getHostToolGhost: () => ghost,
    receiveCardDelivery: () => undefined,
    executeCore: (_id, payload) => (payload as { type?: string })?.type === 'fetch-request' ? blocker.promise : undefined,
    handleBrowserExtension: async () => ({ ok: true }),
    handleEventVerdict() {},
    mailCards: {
      restore: async () => ({ ok: true }),
      handleRecords: async () => ({ ok: true }),
      handle: async () => ({ ok: true }),
    },
    cards: {
      callInfoOf: () => null,
      reopenForTool: () => false,
      handleCardUpdate() {},
    },
    readCard: async () => null,
    boundCallSession: (_id, callId) => callId === 'bound-call' ? 'sess-1' : null,
    getSession: sessionId => sessionId === 'sess-1'
      ? {
          agentKind: 'codex',
          readCurrentContext: () => ({
            routeGeneration: 'route-3',
            sample: { usedTokens: 1000, sampledAt: 123, contextWindow: 4000 },
          }),
        }
      : undefined,
    readDbSessionRows: async () => [],
    isDbOwnerCurrent: () => dbOwnerCurrent,
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    handleNotify: () => ({ ok: true }),
    handleBadge: () => ({ ok: true }),
    replaceRecommendations: () => ({ ok: true }),
    publishRecommendationsChanged() {},
  });

  assert.deepEqual(await core.ping(ghost), { ok: true, id: 'pipe-unit' });
  const capabilities = await core.send(ghost, { type: 'host-request', kind: 'capabilities' }) as { surfaces?: { nativeUi?: unknown } };
  assert.equal(capabilities.surfaces?.nativeUi, false, 'a pipe without the native UI port declares controls unavailable');
  await assert.rejects(core.send(ghost, { type: 'ui-state-update', updates: [{ id: 'status', state: { title: 'Ready' } }] }),
    /UNSUPPORTED_CAPABILITY/, 'a pipe without the native UI port refuses control state');
  assert.deepEqual(await core.send(ghost, { type: 'context-usage-request', callId: 'bound-call' }), {
    ok: true,
    status: 'available',
    source: 'codex-last-input',
    routeGeneration: 'route-3',
    usedTokens: 1000,
    sampledAt: 123,
    windowTrusted: true,
    contextWindow: 4000,
    percentage: 25,
  });

  dbOwnerCurrent = false;
  assert.deepEqual(await core.send(ghost, { type: 'context-usage-request', callId: 'bound-call' }), {
    ok: false,
    errorCode: 'PERMISSION_DENIED',
  });
  dbOwnerCurrent = true;

  const hanging = core.send(ghost, { type: 'fetch-request', url: 'https://example.invalid/' });
  assert.equal(core.isBusy('pipe-unit'), true);
  assert.equal(core.inFlightCount('pipe-unit'), 1);
  assert.equal(await core.drain('pipe-unit', 0), false);

  paused = true;
  assert.deepEqual(await core.ping(ghost), { ok: false, errorCode: 'PRECONDITION_FAILED', message: HOLD_MESSAGE });
  paused = false;

  core.close();
  closed = true;
  blocker.resolve({ ok: true });
  await assert.rejects(hanging, /PLUGIN_RUNTIME_STOPPED/);
  assert.equal(await core.drain('pipe-unit', 50), true);
  assert.equal(core.isBusy('pipe-unit'), false);
  await assert.rejects(core.ping(ghost), /PLUGIN_RUNTIME_STOPPED/);
  await assert.rejects(core.send(ghost, { type: 'notify', text: 'late' }), /PLUGIN_RUNTIME_STOPPED/);
});

for (const cut of ['none', 'maintenance', 'admission', 'hold', 'unwritable'] as const) {
  test(`mounted card delivery fences fresh card-update under ${cut}`, async t => {
    const browser = installSandboxSubstitute(t);
    const maintenance = { closed: false, assertAccepting() {} };
    let writable = true;
    const f = await createRuntimeFixture(t, {
      maintenance,
      assertWritable: () => {
        if (!writable) throw new Error('HOST_PROFILE_READ_ONLY');
      },
    });
    const called: string[] = [];
    f.runtime.mountCardDelivery(() => ({
      updated(_id, _g, call) { called.push(call); },
      acknowledge() { return false; },
      retire() {},
      close() {},
    }));
    const loaded = browser.waitForPage(1);
    await f.runtime.reconcile();
    const page = await loaded;
    assert.deepEqual(await page.send('ping'), { ok: true, id: f.id });
    f.runtime.cards.registerCall('registered', {
      ghostId: f.id,
      sessionId: 'sess-active',
      toolUseId: null,
      logicalGhostId: f.id,
      remoteHostId: null,
    });
    const release = cut === 'admission' ? f.runtime.builtinChanges.hold(f.id) : () => {};
    if (cut === 'maintenance') maintenance.closed = true;
    if (cut === 'hold') f.setHeld(true);
    if (cut === 'unwritable') writable = false;
    try {
      if (cut === 'maintenance' || cut === 'admission') {
        await assert.rejects(page.send('ping'));
      }
      const result = await page.send('send', {
        type: 'card-update',
        callId: 'registered',
        html: '<p>after</p>',
        v: 2,
      });
      await f.runtime.cards.flushWrites();
      const html = (await getGhostCard('registered'))?.html;
      assert.deepEqual(result, { ok: cut === 'none' });
      assert.equal(html, cut === 'none' ? '<p>after</p>' : undefined);
      assert.deepEqual(called, cut === 'none' ? ['registered'] : []);
      assert.equal(
        f.pushes.some(push => push.channel === 'ghosts:card-updated'),
        cut === 'none',
      );
    } finally {
      release();
      maintenance.closed = false;
      writable = true;
      f.setHeld(false);
    }
    assertSlowFsObserved(t);
  });
}

for (const cut of ['none', 'held', 'pause', 'maintenance', 'admission', 'unwritable'] as const) {
  test(`unmounted persisted card reopen via sourceCallId enforces write authority under ${cut}`, async t => {
    const browser = installSandboxSubstitute(t);
    const maintenance = { closed: false, assertAccepting() {} };
    let writable = true;
    const f = await createRuntimeFixture(t, {
      maintenance,
      assertWritable: () => {
        if (!writable) throw new Error('HOST_PROFILE_READ_ONLY');
      },
    });
    const loaded = browser.waitForPage(1);
    await f.runtime.reconcile();
    const page = await loaded;
    assert.deepEqual(await page.send('ping'), { ok: true, id: f.id });
    await upsertGhostCard({
      callId: 'older',
      ghostId: f.id,
      sessionId: 'sess-active',
      html: '<p>initial</p>',
      height: 120,
      v: 1,
      updatedAt: Date.now(),
    });
    f.runtime.cards.registerCall('src', {
      ghostId: f.id,
      sessionId: 'sess-active',
      toolUseId: null,
      logicalGhostId: f.id,
      remoteHostId: null,
    });
    const release = cut === 'admission' ? f.runtime.builtinChanges.hold(f.id) : () => {};
    if (cut === 'held' || cut === 'pause') f.setHeld(true);
    if (cut === 'pause') f.runtime.pauseForDesktop(HOLD_MESSAGE);
    if (cut === 'maintenance') maintenance.closed = true;
    if (cut === 'unwritable') writable = false;
    try {
      if (cut === 'none') {
        assert.deepEqual(
          await page.send('send', {
            type: 'card-update',
            callId: 'older',
            sourceCallId: 'src',
            html: '<p>changed</p>',
            v: 2,
          }),
          { ok: true },
        );
      } else {
        await assert.rejects(
          page.send('send', {
            type: 'card-update',
            callId: 'older',
            sourceCallId: 'src',
            html: '<p>changed</p>',
            v: 2,
          }),
        );
      }
      await f.runtime.cards.flushWrites();
      const html = (await getGhostCard('older'))?.html;
      assert.equal(html, cut === 'none' ? '<p>changed</p>' : '<p>initial</p>');
      assert.equal(
        f.pushes.some(push => push.channel === 'ghosts:card-updated'),
        cut === 'none',
      );
    } finally {
      release();
      maintenance.closed = false;
      writable = true;
      f.setHeld(false);
    }
    assertSlowFsObserved(t);
  });
}

for (const cut of ['held', 'maintenance', 'admission', 'pause', 'close', 'unwritable'] as const) {
  test(`mid-await cut during persisted card reopen blocks reopen, persist, and broadcast under ${cut}`, async t => {
    const browser = installSandboxSubstitute(t);
    const maintenance = { closed: false, assertAccepting() {} };
    let writable = true;
    const f = await createRuntimeFixture(t, {
      maintenance,
      assertWritable: () => {
        if (!writable) throw new Error('HOST_PROFILE_READ_ONLY');
      },
    });
    const loaded = browser.waitForPage(1);
    await f.runtime.reconcile();
    const page = await loaded;
    await upsertGhostCard({
      callId: 'mid-card',
      ghostId: f.id,
      sessionId: 'sess-active',
      html: '<p>before-mid</p>',
      height: 120,
      v: 1,
      updatedAt: Date.now(),
    });
    f.runtime.cards.registerCall('mid-src', {
      ghostId: f.id,
      sessionId: 'sess-active',
      toolUseId: null,
      logicalGhostId: f.id,
      remoteHostId: null,
    });

    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    let intercepted = false;
    const originalSelect = f.dbClient.drizzle.select.bind(f.dbClient.drizzle);
    t.mock.method(f.dbClient.drizzle, 'select', (...args: Parameters<typeof originalSelect>) => {
      const query = originalSelect(...args);
      if (intercepted) return query;
      intercepted = true;
      const originalFrom = query.from.bind(query);
      query.from = ((...fromArgs: Parameters<typeof originalFrom>) => {
        const fromQuery = originalFrom(...fromArgs);
        const originalWhere = fromQuery.where.bind(fromQuery);
        fromQuery.where = ((...whereArgs: Parameters<typeof originalWhere>) => {
          const whereQuery = originalWhere(...whereArgs);
          const originalLimit = whereQuery.limit.bind(whereQuery);
          whereQuery.limit = (async (...limitArgs: Parameters<typeof originalLimit>) => {
            readStarted.resolve();
            await releaseRead.promise;
            return await originalLimit(...limitArgs);
          }) as typeof whereQuery.limit;
          return whereQuery;
        }) as typeof fromQuery.where;
        return fromQuery;
      }) as typeof query.from;
      return query;
    });

    const inFlight = page.send('send', {
      type: 'card-update',
      callId: 'mid-card',
      sourceCallId: 'mid-src',
      html: '<p>after-mid</p>',
      v: 2,
    });
    await readStarted.promise;

    let closing: Promise<void> | null = null;
    const release = cut === 'admission' ? f.runtime.builtinChanges.hold(f.id) : () => {};
    if (cut === 'held' || cut === 'pause') f.setHeld(true);
    if (cut === 'pause') f.runtime.pauseForDesktop(HOLD_MESSAGE);
    if (cut === 'maintenance') maintenance.closed = true;
    if (cut === 'unwritable') writable = false;
    if (cut === 'close') closing = f.runtime.close();

    try {
      releaseRead.resolve();
      await assert.rejects(inFlight);
      if (closing) await closing;
      await f.runtime.cards.flushWrites();
      assert.equal(f.runtime.cards.callInfoOf('mid-card'), null);
      assert.equal((await getGhostCard('mid-card'))?.html, '<p>before-mid</p>');
      assert.equal(f.pushes.some(push => push.channel === 'ghosts:card-updated'), false);
    } finally {
      release();
      maintenance.closed = false;
      writable = true;
      f.setHeld(false);
    }
    assertSlowFsObserved(t);
  });
}

test('runtime.close and pauseForDesktop drain already-admitted card persistence while rejecting post-cut updates', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t);
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;

  let persistStarted = Promise.withResolvers<void>();
  let releasePersist = Promise.withResolvers<void>();
  let interceptNextInsert = false;
  const originalInsert = f.dbClient.drizzle.insert.bind(f.dbClient.drizzle);
  t.mock.method(f.dbClient.drizzle, 'insert', (...args: Parameters<typeof originalInsert>) => {
    const query = originalInsert(...args);
    if (!interceptNextInsert) return query;
    interceptNextInsert = false;
    const originalValues = query.values.bind(query);
    query.values = ((...valuesArgs: Parameters<typeof originalValues>) => {
      const valuesQuery = originalValues(...valuesArgs);
      const originalOnConflict = valuesQuery.onConflictDoUpdate.bind(valuesQuery);
      valuesQuery.onConflictDoUpdate = (async (...conflictArgs: Parameters<typeof originalOnConflict>) => {
        persistStarted.resolve();
        await releasePersist.promise;
        return await originalOnConflict(...conflictArgs);
      }) as typeof valuesQuery.onConflictDoUpdate;
      return valuesQuery;
    }) as typeof query.values;
    return query;
  });

  f.runtime.cards.registerCall('drain-pause-card', {
    ghostId: f.id,
    sessionId: 'sess-active',
    toolUseId: null,
    logicalGhostId: f.id,
    remoteHostId: null,
  });
  f.runtime.cards.registerCall('post-pause-card', {
    ghostId: f.id,
    sessionId: 'sess-active',
    toolUseId: null,
    logicalGhostId: f.id,
    remoteHostId: null,
  });
  interceptNextInsert = true;
  assert.deepEqual(
    await page.send('send', {
      type: 'card-update',
      callId: 'drain-pause-card',
      html: '<p>flushed-before-pause</p>',
      v: 2,
    }),
    { ok: true },
  );
  await persistStarted.promise;

  f.setHeld(true);
  f.runtime.pauseForDesktop(HOLD_MESSAGE);
  await assert.rejects(
    page.send('send', {
      type: 'card-update',
      callId: 'post-pause-card',
      html: '<p>blocked-during-pause</p>',
      v: 2,
    }),
    { code: 'PRECONDITION_FAILED' },
  );

  f.setHeld(false);
  let resumedDone = false;
  const resuming = f.runtime.resumeAfterDesktop().then(value => {
    resumedDone = true;
    return value;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(resumedDone, false, 'resumeAfterDesktop must wait for admitted card persist drain');

  const resumedPagePromise = browser.waitForPage(2);
  releasePersist.resolve();
  assert.equal(await resuming, true);
  const resumedPage = await resumedPagePromise;
  assert.equal((await getGhostCard('drain-pause-card'))?.html, '<p>flushed-before-pause</p>');
  assert.equal(await getGhostCard('post-pause-card'), null);

  persistStarted = Promise.withResolvers<void>();
  releasePersist = Promise.withResolvers<void>();
  f.runtime.cards.registerCall('drain-close-card', {
    ghostId: f.id,
    sessionId: 'sess-active',
    toolUseId: null,
    logicalGhostId: f.id,
    remoteHostId: null,
  });
  f.runtime.cards.registerCall('post-close-card', {
    ghostId: f.id,
    sessionId: 'sess-active',
    toolUseId: null,
    logicalGhostId: f.id,
    remoteHostId: null,
  });
  interceptNextInsert = true;
  assert.deepEqual(
    await resumedPage.send('send', {
      type: 'card-update',
      callId: 'drain-close-card',
      html: '<p>flushed-before-close</p>',
      v: 2,
    }),
    { ok: true },
  );
  await persistStarted.promise;

  let closeDone = false;
  const closing = f.runtime.close().then(() => { closeDone = true; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(closeDone, false, 'runtime.close must wait for admitted card persist drain');

  await assert.rejects(
    resumedPage.send('send', {
      type: 'card-update',
      callId: 'post-close-card',
      html: '<p>blocked-after-close</p>',
      v: 2,
    }),
    /PLUGIN_PAGE_UNAVAILABLE|PLUGIN_RUNTIME_STOPPED/,
  );

  releasePersist.resolve();
  await closing;
  assert.equal((await getGhostCard('drain-close-card'))?.html, '<p>flushed-before-close</p>');
  assert.equal(await getGhostCard('post-close-card'), null);
  assertSlowFsObserved(t);
});

test('mounted delivery distinguishes old-request card-action-ack settlement from fresh card-update writes and stopInstallation drains admitted writes', async t => {
  const browser = installSandboxSubstitute(t);
  const maintenance = { closed: false, assertAccepting() {} };
  const f = await createRuntimeFixture(t, { maintenance });
  const acks: unknown[] = [];
  const updates: string[] = [];
  f.runtime.mountCardDelivery(() => ({
    acknowledge(_id, _generation, payload) {
      acks.push(payload);
      return true;
    },
    updated(_id, _generation, callId) {
      updates.push(callId);
    },
    retire() {},
    close() {},
  }));
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  assert.deepEqual(await page.send('ping'), { ok: true, id: f.id });
  f.runtime.cards.registerCall('distinguish-call', {
    ghostId: f.id,
    sessionId: 'sess-active',
    toolUseId: null,
    logicalGhostId: f.id,
    remoteHostId: null,
  });

  maintenance.closed = true;
  assert.deepEqual(
    await page.send('send', { type: 'card-action-ack', clickId: 'clk-maint', callId: 'distinguish-call', status: 'done' }),
    { ok: true },
  );
  assert.deepEqual(
    await page.send('send', { type: 'card-update', callId: 'distinguish-call', html: '<p>blocked-maint</p>', v: 2 }),
    { ok: false },
  );
  maintenance.closed = false;

  const releaseHold = f.runtime.builtinChanges.hold(f.id);
  try {
    assert.deepEqual(
      await page.send('send', { type: 'card-action-ack', clickId: 'clk-admit', callId: 'distinguish-call', status: 'done' }),
      { ok: true },
    );
    assert.deepEqual(
      await page.send('send', { type: 'card-update', callId: 'distinguish-call', html: '<p>blocked-admit</p>', v: 2 }),
      { ok: false },
    );
  } finally {
    releaseHold();
  }

  f.setHeld(true);
  assert.deepEqual(
    await page.send('send', { type: 'card-action-ack', clickId: 'clk-held', callId: 'distinguish-call', status: 'done' }),
    { ok: false },
  );
  f.setHeld(false);

  assert.equal(acks.length, 2);
  assert.deepEqual(updates, []);
  await f.runtime.cards.flushWrites();
  assert.equal(await getGhostCard('distinguish-call'), null);

  const persistStarted = Promise.withResolvers<void>();
  const releasePersist = Promise.withResolvers<void>();
  let intercepted = false;
  const originalInsert = f.dbClient.drizzle.insert.bind(f.dbClient.drizzle);
  t.mock.method(f.dbClient.drizzle, 'insert', (...args: Parameters<typeof originalInsert>) => {
    const query = originalInsert(...args);
    if (intercepted) return query;
    intercepted = true;
    const originalValues = query.values.bind(query);
    query.values = ((...valuesArgs: Parameters<typeof originalValues>) => {
      const valuesQuery = originalValues(...valuesArgs);
      const originalOnConflict = valuesQuery.onConflictDoUpdate.bind(valuesQuery);
      valuesQuery.onConflictDoUpdate = (async (...conflictArgs: Parameters<typeof originalOnConflict>) => {
        persistStarted.resolve();
        await releasePersist.promise;
        return await originalOnConflict(...conflictArgs);
      }) as typeof valuesQuery.onConflictDoUpdate;
      return valuesQuery;
    }) as typeof query.values;
    return query;
  });

  assert.deepEqual(
    await page.send('send', { type: 'card-update', callId: 'distinguish-call', html: '<p>admitted-before-stop</p>', v: 2 }),
    { ok: true },
  );
  await persistStarted.promise;

  let stopDone = false;
  const stopping = f.runtime.builtinChanges.stop(f.id).then(() => { stopDone = true; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(stopDone, false, 'stopInstallation must drain already-admitted card persist writes');

  releasePersist.resolve();
  await stopping;
  assert.equal((await getGhostCard('distinguish-call'))?.html, '<p>admitted-before-stop</p>');
  assertSlowFsObserved(t);
});

test('pluginPipe records autonomous activity only for admitted work and never for pure ping probes or refused writes', async t => {
  const browser = installSandboxSubstitute(t);
  let writable = true;
  const f = await createRuntimeFixture(t, {
    assertWritable() {
      if (!writable) throw new Error('HOST_WRITES_DISABLED');
    },
  });
  let clock = 1_760_000_000_000;
  t.mock.method(Date, 'now', () => clock);

  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  let page = await loaded;

  assert.deepEqual(await page.send('ping'), { ok: true, id: f.id });
  clock += 5_000;
  assert.deepEqual(await page.send('ping'), { ok: true, id: f.id });
  await page.send('send', { type: 'host-request', kind: 'app-context' });
  await page.send('send', { type: 'host-request', kind: 'capabilities' });
  await page.send('send', { type: 'session-state-request', sessionIds: ['sess-active'] });
  assert.equal(f.runtime.readPluginLastAutonomousActivityAt(f.id), null);
  assert.equal(f.runtime.readPluginLastActivityAt(f.id), null);
  assert.equal(f.runtime.isPluginBusy(f.id), false);

  f.runtime.cards.registerCall('auto-act-call', {
    ghostId: f.id,
    sessionId: 'sess-active',
    toolUseId: null,
    logicalGhostId: f.id,
    remoteHostId: null,
  });

  clock += 1_000;
  assert.deepEqual(
    await page.send('send', { type: 'card-update', callId: 'unknown-call', html: '<p>ignored</p>', v: 2 }),
    { ok: false },
  );
  assert.equal(f.runtime.readPluginLastAutonomousActivityAt(f.id), null);

  writable = false;
  clock += 1_000;
  await assert.rejects(
    page.send('send', { type: 'card-update', callId: 'auto-act-call', html: '<p>unwritable</p>', v: 2 }),
    /PLUGIN_PAGE_UNAVAILABLE/,
  );
  assert.deepEqual(
    await page.send('send', { type: 'mail-draft-update', callId: 'auto-act-call', draft: { subject: 'blocked' } }),
    { ok: false },
  );
  assert.equal(f.runtime.readPluginLastAutonomousActivityAt(f.id), null);
  writable = true;

  f.setHeld(true);
  clock += 1_000;
  await assert.rejects(
    page.send('send', { type: 'card-update', callId: 'auto-act-call', html: '<p>held</p>', v: 2 }),
    /PLUGIN_PAGE_UNAVAILABLE/,
  );
  assert.deepEqual(
    await page.send('send', { type: 'mail-draft-update', callId: 'auto-act-call', draft: { subject: 'held' } }),
    { ok: false },
  );
  f.runtime.pauseForDesktop(HOLD_MESSAGE);
  await assert.rejects(
    page.send('send', { type: 'event-verdict', eventId: 'evt-held', verdict: 'allow' }),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(f.runtime.readPluginLastAutonomousActivityAt(f.id), null);
  f.setHeld(false);
  const resumedPage = browser.waitForPage(2);
  assert.equal(await f.runtime.resumeAfterDesktop(), true);
  page = await resumedPage;

  clock += 1_000;
  const unmountedCardAt = clock;
  assert.deepEqual(
    await page.send('send', { type: 'card-update', callId: 'auto-act-call', html: '<p>unmounted-ok</p>', v: 2 }),
    { ok: true },
  );
  assert.equal(f.runtime.readPluginLastAutonomousActivityAt(f.id), unmountedCardAt);

  let ackAccept = false;
  let cardUpdateCalls = 0;
  const origHandleCardUpdate = f.runtime.cards.handleCardUpdate.bind(f.runtime.cards);
  t.mock.method(f.runtime.cards, 'handleCardUpdate', (sender: string, payload: unknown, hostMail?: boolean) => {
    cardUpdateCalls += 1;
    return origHandleCardUpdate(sender, payload, hostMail);
  });
  const mounted = f.runtime.mountCardDelivery(() => ({
    acknowledge() { return ackAccept; },
    updated() {},
    retire() {},
    close() {},
  }));
  t.after(() => mounted.close());

  clock += 1_000;
  assert.deepEqual(
    await page.send('send', { type: 'card-action-ack', clickId: 'clk-reject', callId: 'auto-act-call', status: 'done' }),
    { ok: false },
  );
  assert.equal(f.runtime.readPluginLastAutonomousActivityAt(f.id), unmountedCardAt);

  clock += 1_000;
  const mountedAckAt = clock;
  ackAccept = true;
  assert.deepEqual(
    await page.send('send', { type: 'card-action-ack', clickId: 'clk-ok', callId: 'auto-act-call', status: 'done' }),
    { ok: true },
  );
  assert.equal(f.runtime.readPluginLastAutonomousActivityAt(f.id), mountedAckAt);

  clock += 1_000;
  const mountedCardAt = clock;
  cardUpdateCalls = 0;
  assert.deepEqual(
    await page.send('send', { type: 'card-update', callId: 'auto-act-call', html: '<p>mounted-ok</p>', v: 2 }),
    { ok: true },
  );
  assert.equal(cardUpdateCalls, 1);
  assert.equal(f.runtime.readPluginLastAutonomousActivityAt(f.id), mountedCardAt);

  clock += 1_000;
  const corePipeAt = clock;
  assert.deepEqual(
    await page.send('send', { type: 'tool-progress', callId: 'auto-act-call', progress: 'working' }),
    { ok: true },
  );
  assert.equal(f.runtime.readPluginLastAutonomousActivityAt(f.id), corePipeAt);

  clock += 1_000;
  const browserExtAt = clock;
  await page.send('send', { type: 'browser-extension-request', reqId: 'ext-1', op: 'status' });
  assert.equal(f.runtime.readPluginLastAutonomousActivityAt(f.id), browserExtAt);

  clock += 1_000;
  const eventVerdictAt = clock;
  assert.deepEqual(
    await page.send('send', { type: 'event-verdict', eventId: 'evt-1', verdict: 'allow' }),
    { ok: true },
  );
  assert.equal(f.runtime.readPluginLastAutonomousActivityAt(f.id), eventVerdictAt);

  clock += 1_000;
  const mailAt = clock;
  await page.send('send', { type: 'mail-draft-update', callId: 'auto-act-call', draft: { subject: 'ok' } });
  assert.equal(f.runtime.readPluginLastAutonomousActivityAt(f.id), mailAt);

  clock += 60_000;
  assert.deepEqual(await page.send('ping'), { ok: true, id: f.id });
  assert.deepEqual(await page.send('ping'), { ok: true, id: f.id });
  assert.equal(f.runtime.readPluginLastAutonomousActivityAt(f.id), mailAt);
  assert.equal(f.runtime.isPluginBusy(f.id), false);
  assertSlowFsObserved(t);
});

test('pending origin belongs to one endorsed call and is retired with the dispatcher or document', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t);
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const { dispatcher, taskOrigins } = f.runtime;
  const broker = createHostConfirmations({ current: () => true, onRegistered() {} });
  t.after(() => broker.close());
  const owner = { dataOwnerId: 'owner', ownerGeneration: 2 };
  const connection = broker.connect('local', () => false);
  const lease = { assertCurrent() {} };
  for (const path of ['background', 'unendorsed', 'claimed', 'finished', 'reloaded', 'revoked', 'paused']) {
    const request = {
      caller: 'local' as const, callerDocument: path, nativeHostInstance: 'instance', owner,
      signal: t.signal, assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {},
    };
    const sender = Object.assign(() => true, {
      bindWindow: () => ({ windowRole: 'main' as const, connectionGeneration: 1 }),
    });
    const registration = connection.registerDocument(path, owner, path === 'unendorsed' ? () => true : sender);
    assert.ok(registration);
    assert.ok(registration.bindAuthenticatedRequest(request));
    const scope = broker.captureDocument(request, () => owner, lease);
    assert.ok(scope);
    const call = { ghostId: f.id, sessionId: 'sess-active', tool: 'echo', args: {}, callId: path };
    const dispatch = () => dispatchPluginTaskOrigin({
      request, scope, dispatcher, sessionId: call.sessionId, plugin: f.id, revision: 'original',
      lease, check: () => broker.assertEndorsed(scope.registration),
    }, dispatcher, call, input => dispatcher.callGhostTool(input));
    if (path === 'unendorsed') {
      assert.throws(dispatch, /PERMISSION_DENIED/);
      assert.equal(browser.delivered.some(item => item.callId === path), false);
      continue;
    }
    const result = path === 'background' ? dispatcher.callGhostTool(call) : dispatch();
    if (path !== 'background') assert.throws(dispatch, /ANSWER_CALL_CHANGED/);
    while (!browser.delivered.some(item => item.type === 'tool-call' && item.callId === path)) {
      t.signal.throwIfAborted();
      await new Promise(resolve => setImmediate(resolve));
    }
    const finish = async () => {
      await page.send('send', { type: 'tool-result', callId: path, ok: true, result: 'done' });
      assert.deepEqual(await result, { ok: true, result: 'done' });
    };
    let revision = 'original';
    const begin = () => taskOrigins.begin(f.id, path, 'request', captured => assert.equal(captured, revision));
    assert.equal(taskOrigins.begin('other', path, 'request', assert.fail), undefined);
    if (path === 'background') {
      assert.equal(begin(), undefined);
      await finish();
      continue;
    }
    const capture = begin();
    assert.ok(capture);
    assert.equal(begin(), undefined);
    const receipt = { id: 'target', pluginId: f.id, operation: 'create' as const, targetId: '',
      requestKey: 'request', fingerprint: 'input', payload: '{}', revision: 1, createdAt: 2 };
    capture(receipt);
    receipt.fingerprint = 'changed';
    assert.equal(taskOrigins.claimOrigin('other', 'target'), null);
    if (path === 'paused') {
      f.runtime.pauseForDesktop(HOLD_MESSAGE);
      assert.equal(taskOrigins.claimOrigin(f.id, 'target'), null);
      assert.equal((await result).ok, false);
      continue;
    }
    if (path === 'finished') await finish();
    if (path === 'reloaded') registration.retire();
    if (path === 'revoked') {
      revision = 'replacement';
      assert.throws(() => taskOrigins.claimOrigin(f.id, 'target'), /original/);
      revision = 'original';
    }
    const claim = () => taskOrigins.claimOrigin(f.id, 'target');
    const [first, second] = await Promise.all([Promise.resolve().then(claim), Promise.resolve().then(claim)]);
    assert.equal(second, null);
    if (path === 'claimed') {
      assert.ok(first);
      assert.equal(first.receipt.fingerprint, 'input');
      first.check();
    } else assert.equal(first, null);
    capture(receipt);
    assert.equal(claim(), null);
    if (path !== 'finished') await finish();
    if (first) assert.throws(first.check);
  }
});

async function changeCheckPages(t: TestContext, f: Awaited<ReturnType<typeof createRuntimeFixture>>, browser: ReturnType<typeof installSandboxSubstitute>) {
  const loaded = browser.waitForPage(2);
  await f.runtime.reconcile();
  await loaded;
  const pageOf = async (id: string | null) => {
    for (const page of browser.pages) {
      if ((await page.send('ping') as { id?: string }).id === id) return page;
    }
    return assert.fail(`no page for ${id}`);
  };
  const caller = await pageOf(f.id);
  const provider = await pageOf(f.providerId);
  const checks = createGhostPageBridge({ ping: () => caller.send('ping') as never, send: payload => caller.send('send', payload) }).api.checks;
  const nextPush = async (seen: number) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const pushes = browser.delivered.filter(item => item.type === 'change-check') as Array<{ requestId: string; source: string }>;
      if (pushes.length > seen) return pushes[seen]!;
      t.signal.throwIfAborted();
      if (Date.now() > deadline) return assert.fail('the provider was never asked');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  return { caller, provider, checks, nextPush };
}

test('plugin change checks ask the provider once and accept only its own answer', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { changeChecks: true });
  const { caller, provider, checks, nextPush } = await changeCheckPages(t, f, browser);
  const at = Date.now() - 600_000;
  f.db.prepare('INSERT INTO messages (id, session_id, role, created_at, rewind_at, agent_meta) VALUES (?, ?, ?, ?, NULL, ?)')
    .run('m1', 'sess-active', 'user', at, '{}');

  const listed = await checks.list() as { ok: boolean; providers: Array<{ providerId: string; sources: string[] }> };
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.providers.find(item => item.providerId === f.providerId)?.sources, ['inbox']);
  assert.deepEqual(listed.providers.find(item => item.providerId === '@cindy/local-history')?.sources, ['cindy']);

  const iso = (ms: number) => new Date(ms).toISOString();
  const inbox = { providerId: f.providerId!, source: 'inbox', from: iso(at - 60_000), to: iso(at + 60_000) };
  const history = { providerId: '@cindy/local-history', source: 'cindy', from: iso(at - 60_000), to: iso(at + 60_000) };
  const quiet = { ...history, from: iso(at + 60_000), to: iso(at + 120_000) };
  const probing = checks.probe([inbox, history, quiet, inbox]);
  const push = await nextPush(0);
  assert.equal(push.source, 'inbox');
  assert.deepEqual(await caller.send('send', { type: 'change-check-result', requestId: push.requestId, state: 'unchanged' }), { ok: true },
    'another plugin cannot answer for the provider');
  assert.deepEqual(await provider.send('send', { type: 'change-check-result', requestId: push.requestId, state: 'changed' }), { ok: true });
  assert.deepEqual(await probing, { ok: true, results: [
    { ...inbox, state: 'changed' }, { ...history, state: 'changed' }, { ...quiet, state: 'unchanged' }, { ...inbox, state: 'changed' },
  ] });
  assert.deepEqual(await provider.send('send', { type: 'change-check-result', requestId: push.requestId, state: 'unchanged' }), { ok: true });
  assert.equal(browser.delivered.filter(item => item.type === 'change-check').length, 1, 'the same check reaches the provider once');
  assert.deepEqual(await checks.probe([inbox]), { ok: false, errorCode: 'RATE_LIMITED' });
});

test('pending plugin change checks end as unknown at once when Desktop takes over the profile', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { changeChecks: true });
  const { provider, checks, nextPush } = await changeCheckPages(t, f, browser);
  const now = Date.now();
  const inbox = { providerId: f.providerId!, source: 'inbox', from: new Date(now - 120_000).toISOString(), to: new Date(now - 60_000).toISOString() };
  const probing = checks.probe([inbox]).then(value => value, error => error);
  const push = await nextPush(0);
  const started = Date.now();
  f.runtime.pauseForDesktop(HOLD_MESSAGE);
  const settled = await probing as { ok?: boolean; results?: Array<{ state: string }> };
  assert.ok(Date.now() - started < 10_000, 'the caller is released without waiting for the 20 second timeout');
  assert.ok(settled.ok !== true || settled.results?.[0]?.state === 'unknown', JSON.stringify(settled));
  await provider.send('send', { type: 'change-check-result', requestId: push.requestId, state: 'changed' }).catch(() => undefined);
  assert.equal(browser.delivered.filter(item => item.type === 'change-check').length, 1, 'nothing is asked again after the takeover');
  assertSlowFsObserved(t);
});

test('pending plugin change checks end as unknown at once when the account switches', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { changeChecks: true });
  const { checks, nextPush } = await changeCheckPages(t, f, browser);
  const now = Date.now();
  const inbox = { providerId: f.providerId!, source: 'inbox', from: new Date(now - 120_000).toISOString(), to: new Date(now - 60_000).toISOString() };
  const probing = checks.probe([inbox]).then(value => value, error => error);
  await nextPush(0);
  const started = Date.now();
  const releaseBoundary = beginAppSessionBoundary();
  try {
    const settled = await probing as { ok?: boolean; results?: Array<{ state: string }> };
    assert.ok(Date.now() - started < 10_000, 'the caller is released without waiting for the 20 second timeout');
    assert.ok(settled.ok !== true || settled.results?.[0]?.state === 'unknown', JSON.stringify(settled));
  } finally {
    releaseBoundary();
  }
});

test('plugin change checks refuse a caller without the checks approval', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t);
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const checks = createGhostPageBridge({ ping: () => page.send('ping') as never, send: payload => page.send('send', payload) }).api.checks;
  assert.deepEqual(await checks.list(), { ok: false, errorCode: 'PERMISSION_DENIED' });
  assert.deepEqual(await page.send('send', { type: 'change-check-result', requestId: 'nope', state: 'changed' }), { ok: true });
  assert.equal(browser.delivered.some(item => item.type === 'change-check'), false);
});

test('the Cindy history change check never reads another account database', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { changeChecks: true });
  const { checks } = await changeCheckPages(t, f, browser);
  const other = new Database(':memory:');
  other.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, orca_role TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT);
    INSERT INTO sessions VALUES ('other-session', 'active', 'desktop', NULL);
  `);
  const at = Date.now() - 600_000;
  other.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, NULL, ?)').run('o1', 'other-session', 'user', at, '{}');
  const otherClient = createDbClientForHandle({ db: other, drizzle: drizzle(other, { schema }) });
  setCurrentDbClient(otherClient, 'someone-else');
  try {
    const history = { providerId: '@cindy/local-history', source: 'cindy',
      from: new Date(at - 60_000).toISOString(), to: new Date(at + 60_000).toISOString() };
    assert.deepEqual(await checks.probe([history]), { ok: true, results: [{ ...history, state: 'unknown' }] });
  } finally {
    clearCurrentDbClient(otherClient);
    setCurrentDbClient(f.dbClient, f.ownerId);
    other.close();
  }
});

test('plugin schedule, task view and preview requests open once in the original main window with its focused task', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { windowOpens: true });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const bridge = createGhostPageBridge({ ping: () => page.send('ping') as never, send: payload => page.send('send', payload) });
  f.openWindow('doc-side', 'secondary');
  f.openWindow('doc-main', 'main');
  f.runtime.noteDocumentFocus('doc-side', 'sess-archived');
  f.runtime.noteDocumentFocus('doc-main', 'sess-active');

  assert.deepEqual(await bridge.api.liveScreenView({ op: 'screens', deviceId: 'peer' }),
    { ok: false, errorCode: 'PERMISSION_DENIED' });
  assert.deepEqual(await bridge.api.taskView({ peek: true }), { ok: true, sessionId: 'sess-active' });
  assert.equal(f.windowPushes.length, 0, 'peeking reads the original window focus without opening anything');
  assert.deepEqual(await bridge.api.taskView(), { ok: true, sessionId: 'sess-active' });
  assert.deepEqual(await bridge.api.taskView({ sessionId: 'sess-worker' }), { ok: true, sessionId: 'sess-worker' });
  assert.deepEqual(await bridge.api.taskView({ focus: true }), {
    ok: false, errorCode: 'HOST_NOT_READY', message: '任务导航尚未就绪',
  }, 'switching tasks needs window navigation the Host does not have yet');
  assert.deepEqual(await bridge.api.preview({ url: 'https://example.test/a', reuseExisting: true }), { ok: true });
  assert.equal((await bridge.api.preview({ url: 'https://example.test/b' }) as { errorCode?: string }).errorCode, 'RATE_LIMITED');
  f.clock.now += 10_000;
  assert.equal((await bridge.api.preview({ url: 'https://elsewhere.test/' }) as { errorCode?: string }).errorCode, 'URL_NOT_ALLOWED');
  assert.equal((await bridge.api.preview({ url: 'https://example.test/c', mobilePageId: 'phone-page' }) as { errorCode?: string }).errorCode,
    'HOST_NOT_READY', 'a phone page has no original desktop window on the Host');
  assert.deepEqual(await bridge.api.agent.requestSchedule({ name: 'Daily digest', prompt: 'Summarize', intervalMs: 1 }), { ok: true });
  assert.equal((await bridge.api.agent.requestSchedule({ name: 'Again', prompt: 'Again' }) as { errorCode?: string }).errorCode, 'RATE_LIMITED');

  assert.ok(f.windowPushes.every(push => push.document === 'doc-main'), 'nothing reaches the secondary window');
  assert.deepEqual(f.windowPushes.map(push => push.channel),
    ['ghosts:task-view-open', 'ghosts:task-view-open', 'ghosts:preview-open', 'ghosts:schedule-draft']);
  const [view, explicit, preview, draft] = f.windowPushes.map(push => push.payload);
  assert.equal(view!.instanceId, f.id);
  assert.equal(view!.sessionId, 'sess-active');
  assert.deepEqual((view!.usageActivation as Record<string, unknown>).owner, getActiveDataOwnerPushStamp());
  assert.equal((view!.usageActivation as Record<string, unknown>).kind, 'task-view');
  assert.equal(explicit!.sessionId, 'sess-worker');
  assert.deepEqual(preview, { ghostId: f.id, name: 'Pipe Plugin', sessionId: 'sess-active', url: 'https://example.test/a', reuseExisting: true });
  assert.equal(draft!.ghostId, 'pipe-plugin');
  assert.equal(draft!.name, 'Daily digest');
  assert.ok(String(draft!.prompt).startsWith('Summarize'));
  assert.ok(typeof draft!.requestId === 'string' && draft!.requestId.length > 0);
  assert.ok(Number(draft!.intervalMs) >= 60_000, 'the Host keeps the Desktop minimum interval suggestion');
});

test('a controlling computer can reach the local addresses a plugin previews until the plugin is turned off', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { windowOpens: true });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const bridge = createGhostPageBridge({ ping: () => page.send('ping') as never, send: payload => page.send('send', payload) });
  f.openWindow('doc-main', 'main');
  f.runtime.noteDocumentFocus('doc-main', 'sess-active');
  const linkedOrigins = ['http://127.0.0.1:8793'];
  const reachable = (host: 'localhost' | '127.0.0.1', port: number, sessionId = 'sess-active') => pluginPreviewAddresses.find(sessionId, { host, port });
  t.after(() => pluginPreviewAddresses.forget('sess-active'));

  assert.equal(reachable('localhost', 8792), null);
  assert.deepEqual(await bridge.api.preview({ url: 'http://localhost:8792/studio', linkedOrigins }), { ok: true });
  assert.deepEqual(reachable('localhost', 8792), { linkedOrigins });
  assert.deepEqual(reachable('127.0.0.1', 8793), { linkedOrigins: [] });
  assert.equal(reachable('localhost', 8792, 'sess-worker'), null);
  assert.deepEqual(await f.runtime.setEnabled(f.id, false), { ok: true });
  assert.equal(reachable('localhost', 8792), null);
  assert.equal(reachable('127.0.0.1', 8793), null);
});

test('a previewed address stops being reachable when the plugin no longer allows one of its linked origins', () => {
  const hosts = ['localhost', '127.0.0.1'];
  const owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const remembered: Array<{ isCurrent(): boolean }> = [];
  const opens = createHostPluginWindowOpens({
    selectMainDocument: () => null,
    readOwnerStamp: () => owner,
    rememberPreview: record => { remembered.push(record); },
  });
  const call = {
    getGhost: () => ({ enabled: true, manifest: { id: 'studio', name: 'Studio', preview: { hosts } } }),
    isLive: () => true,
    canWrite: () => true,
    focusedSessionOf: () => null,
  } as unknown as HostPluginWindowOpenCall;
  opens.handlePreviewRequest('studio', { sessionId: 'sess-1', url: 'http://localhost:8792/', linkedOrigins: ['http://127.0.0.1:8793'] }, call);
  assert.deepEqual(remembered.map(record => record.isCurrent()), [true]);
  hosts.pop();
  assert.deepEqual(remembered.map(record => record.isCurrent()), [false]);
});

test('plugin window opens fail closed without the original main window, under a hold, across accounts or after retirement', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { windowOpens: true });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const bridge = createGhostPageBridge({ ping: () => page.send('ping') as never, send: payload => page.send('send', payload) });
  const unavailable = (result: unknown) => (result as { ok?: boolean; errorCode?: string }).ok === false
    && (result as { errorCode?: string }).errorCode === 'HOST_NOT_READY';

  f.openWindow('doc-side', 'secondary');
  f.runtime.noteDocumentFocus('doc-side', 'sess-active');
  assert.ok(unavailable(await bridge.api.taskView()), 'a secondary window never stands in for the main window');
  assert.ok(unavailable(await bridge.api.taskView({ sessionId: 'sess-active' })));
  assert.ok(unavailable(await bridge.api.agent.requestSchedule({ name: 'n', prompt: 'p' })));
  f.clock.now += 20_000;
  const stamp = getActiveDataOwnerPushStamp();
  f.openWindow('doc-other-account', 'main', { dataOwnerId: 'someone-else', ownerGeneration: stamp.ownerGeneration });
  assert.ok(unavailable(await bridge.api.taskView({ sessionId: 'sess-active' })), 'another account main window is never used');
  f.clock.now += 20_000;

  const main = f.openWindow('doc-main', 'main');
  f.runtime.noteDocumentFocus('doc-main', 'sess-active');
  f.setHeld(true);
  const held = await bridge.api.agent.requestSchedule({ name: 'n', prompt: 'p' }).then(value => value, error => error);
  assert.notDeepEqual(held, { ok: true }, 'a held profile never opens an automation draft');
  f.setHeld(false);
  f.clock.now += 20_000;

  main.retire();
  assert.ok(unavailable(await bridge.api.taskView({ sessionId: 'sess-active' })), 'a retired original window is never replaced');
  f.clock.now += 20_000;
  const reopened = f.openWindow('doc-main-2', 'main');
  f.runtime.noteDocumentFocus('doc-main-2', 'sess-active');
  assert.deepEqual(await bridge.api.taskView(), { ok: true, sessionId: 'sess-active' });

  const releaseBoundary = beginAppSessionBoundary();
  try {
    const switching = await bridge.api.taskView().then(value => value, error => error);
    assert.notDeepEqual(switching, { ok: true, sessionId: 'sess-active' }, 'an account switch stops the open');
  } finally {
    releaseBoundary();
  }
  reopened.retire();

  assert.deepEqual(f.windowPushes.map(push => `${push.document}:${push.channel}`), ['doc-main-2:ghosts:task-view-open'],
    'only the request with a live original main window reached a window, exactly once');
  assertSlowFsObserved(t);
});

test('checks sent together to a provider that has not started yet all wait until it is ready', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { changeChecks: 'on-demand' });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const caller = await loaded;
  assert.equal((await caller.send('ping') as { id?: string }).id, f.id);
  const checks = createGhostPageBridge({ ping: () => caller.send('ping') as never, send: payload => caller.send('send', payload) }).api.checks;

  const entry = browser.holdEntryScripts();
  const providerStarted = browser.waitForPage(2);
  const iso = (ms: number) => new Date(ms).toISOString();
  const at = Date.now() - 600_000;
  const first = { providerId: f.providerId!, source: 'inbox', from: iso(at - 60_000), to: iso(at) };
  const second = { providerId: f.providerId!, source: 'inbox', from: iso(at), to: iso(at + 60_000) };
  const probing = checks.probe([first, second]);
  await entry.held;
  entry.release();
  const provider = await providerStarted;

  const deadline = Date.now() + 10_000;
  let pushes: Array<{ requestId: string; entryLoaded?: boolean }> = [];
  while ((pushes = browser.delivered.filter(item => item.type === 'change-check') as typeof pushes).length < 2) {
    if (Date.now() > deadline) return assert.fail('both checks must reach the started provider');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(pushes.every(push => push.entryLoaded), 'every check arrives after the provider can handle it');
  for (const push of pushes) {
    assert.deepEqual(await provider.send('send', { type: 'change-check-result', requestId: push.requestId, state: 'changed' }), { ok: true });
  }
  assert.deepEqual(await probing, { ok: true, results: [{ ...first, state: 'changed' }, { ...second, state: 'changed' }] });
});

const pngBytes = (seed: number) => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from(`plugin deposit ${seed}`),
]);
const depositRefs = (db: Database.Database) => db.prepare(
  "SELECT hash, ref_id AS refId, label FROM media_refs WHERE ref_kind = 'ghost-deposit' ORDER BY created_at",
).all() as Array<{ hash: string; refId: string; label: string | null }>;

test('plugin media deposits land once in this account library and release only the plugin copy', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { media: true });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const deposit = (seed: number, extra: Record<string, unknown> = {}) => page.send('send', {
    type: 'cindy-request', kind: 'deposit_media', data: pngBytes(seed).toString('base64'), ...extra,
  }) as Promise<Record<string, unknown>>;

  const first = await deposit(1, { label: 'cover' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.deduplicated, false);
  assert.equal(first.bytes, pngBytes(1).byteLength);
  assert.equal(first.quotaUsedBytes, pngBytes(1).byteLength);
  assert.match(String(first.url), /^cindy-media:\/\/blobs\/[a-f0-9]{64}\.png$/);
  assert.deepEqual(depositRefs(f.db), [{ hash: first.hash, refId: f.id, label: 'cover' }]);

  const again = await page.send('send', {
    type: 'model-request', kind: 'deposit_media', data: pngBytes(1).toString('base64'),
  }) as Record<string, unknown>;
  assert.equal(again.ok, true);
  assert.equal(again.hash, first.hash);
  assert.equal(again.deduplicated, true);
  assert.equal(again.quotaUsedBytes, pngBytes(1).byteLength, 'the same bytes count once against the quota');

  const text = await page.send('send', {
    type: 'cindy-request', kind: 'deposit_media', data: Buffer.from('not media').toString('base64'),
  }) as Record<string, unknown>;
  assert.equal(text.ok, false);
  assert.equal(depositRefs(f.db).length, 2, 'unrecognised bytes never reach the media library');

  f.db.prepare(`INSERT INTO media_refs (id, hash, ref_kind, ref_id, created_at) VALUES ('gallery', ?, 'ghost-gallery', ?, 1)`)
    .run(first.hash, f.id);
  const released = await page.send('send', { type: 'cindy-request', kind: 'release_media', hash: first.hash }) as Record<string, unknown>;
  assert.deepEqual([released.ok, released.released, released.quotaUsedBytes], [true, true, 0]);
  assert.deepEqual(depositRefs(f.db), []);
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM media_refs WHERE ref_kind = 'ghost-gallery'").get() as { n: number }).n, 1,
    'releasing a deposit leaves the plugin gallery copy alone');
  const twice = await page.send('send', { type: 'cindy-request', kind: 'release_media', hash: first.hash }) as Record<string, unknown>;
  assert.deepEqual([twice.ok, twice.released], [true, false]);

  for (const kind of ['oneshot_text', 'gen_image', 'embed_text', 'query_job', 'media_request']) {
    await assert.rejects(page.send('send', { type: 'cindy-request', kind, prompt: 'x' }), /UNSUPPORTED_CAPABILITY/,
      `${kind} stays with Desktop until the Host can serve it`);
  }
  assertSlowFsObserved(t);
});

test('plugin media deposits never write into another account or under a Desktop hold', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { media: true });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const deposit = (seed: number) => page.send('send', {
    type: 'cindy-request', kind: 'deposit_media', data: pngBytes(seed).toString('base64'),
  }) as Promise<Record<string, unknown>>;
  const kept = await deposit(1);
  assert.equal(kept.ok, true);

  const other = new Database(':memory:');
  other.exec(MEDIA_TABLES);
  const otherClient = createDbClientForHandle({ db: other, drizzle: drizzle(other, { schema }) });
  const original = hostMediaIngest.ingestMedia;
  t.mock.method(hostMediaIngest, 'ingestMedia', async (...args: Parameters<typeof original>) => {
    setCurrentDbClient(otherClient, 'someone-else');
    return original(...args);
  });
  const switched = await deposit(2);
  assert.equal(switched.ok, false, 'an account switch during the write discards the deposit');
  assert.equal(depositRefs(f.db).length, 1, 'the original account keeps only its earlier deposit');
  assert.equal(depositRefs(other).length, 0, 'nothing lands in the account that took over');
  other.prepare("INSERT INTO media_blobs VALUES (?, 'png', 'image/png', 8, 0, 1, 1)").run(kept.hash);
  other.prepare("INSERT INTO media_refs (id, hash, ref_kind, ref_id, created_at) VALUES ('theirs', ?, 'ghost-deposit', ?, 1)")
    .run(kept.hash, f.id);
  const release = await page.send('send', { type: 'cindy-request', kind: 'release_media', hash: kept.hash }) as Record<string, unknown>;
  assert.equal(release.ok, false, 'a release while another account is active is refused');
  assert.equal(depositRefs(f.db).length, 1);
  assert.equal(depositRefs(other).length, 1, 'the other account keeps its own deposit of the same bytes');
  t.mock.restoreAll();
  setCurrentDbClient(f.dbClient, f.ownerId);
  other.close();

  f.setHeld(true);
  await assert.rejects(deposit(3), /HOST_PROFILE_IN_USE_BY_DESKTOP|PLUGIN_PAGE_UNAVAILABLE/);
  f.setHeld(false);
  assert.equal(depositRefs(f.db).length, 1);

  t.mock.method(hostMediaIngest, 'ingestMedia', async (...args: Parameters<typeof original>) => {
    f.setHeld(true);
    return original(...args);
  });
  const heldMidway = await deposit(4);
  t.mock.restoreAll();
  f.setHeld(false);
  assert.equal(heldMidway.ok, false, 'Desktop taking the profile during the write discards the deposit');
  assert.equal(depositRefs(f.db).length, 1);
  assert.equal((await deposit(5)).ok, true, 'deposits resume once Desktop hands the profile back');
});

const journalStage = (dir: string, db: Database.Database) => {
  if (depositRefs(db).length === 0) return 'before-insert';
  const markers = fsSync.existsSync(dir) ? fsSync.readdirSync(dir) : [];
  if (markers.some(name => name.endsWith('.committed.json'))) return 'committed';
  return markers.some(name => name.endsWith('.pending.json')) ? 'inserted' : 'collected';
};
for (const [label, stage] of [
  ['right after the reference is inserted', 'inserted'],
  ['right after the journal commit', 'committed'],
  ['at the final check after the journal is collected', 'collected'],
] as const) {
  test(`a deposit is rolled back when Desktop takes the profile ${label}`, async t => {
    const browser = installSandboxSubstitute(t);
    const f = await createRuntimeFixture(t, { media: true });
    const loaded = browser.waitForPage(1);
    await f.runtime.reconcile();
    const page = await loaded;
    const capture = hostMediaJournal.captureMediaRefCompensationScope;
    let reached = false;
    t.mock.method(hostMediaJournal, 'captureMediaRefCompensationScope', (...args: Parameters<typeof capture>) => {
      const scope = capture(...args);
      return { journalDir: scope.journalDir, ownerStorageKey: scope.ownerStorageKey, assertStillValid() {
        if (!reached && journalStage(scope.journalDir, f.db) === stage) {
          reached = true;
          f.setHeld(true);
        }
        scope.assertStillValid();
      } };
    });
    const result = await page.send('send', {
      type: 'cindy-request', kind: 'deposit_media', data: pngBytes(7).toString('base64'),
    }).then(value => value as Record<string, unknown>, (error: unknown): Record<string, unknown> => ({ rejected: String(error) }));
    t.mock.restoreAll();
    f.setHeld(false);
    assert.ok(reached, `the compensation journal was checked at the ${stage} stage`);
    assert.notEqual(result.ok, true, 'a deposit that lost write rights is never reported as stored');
    assert.deepEqual(depositRefs(f.db), [], 'the reference written before Desktop took over is rolled back');
  });
}

test('a release is refused when the request can no longer write just before the delete', async () => {
  const sqlite = new Database(':memory:');
  sqlite.exec(MEDIA_TABLES);
  const db = drizzle(sqlite, { schema });
  const hash = 'a'.repeat(64);
  sqlite.prepare("INSERT INTO media_blobs VALUES (?, 'png', 'image/png', 8, 0, 1, 1)").run(hash);
  sqlite.prepare("INSERT INTO media_refs (id, hash, ref_kind, ref_id, created_at) VALUES ('kept', ?, 'ghost-deposit', 'plugin', 1)").run(hash);
  const unused = () => { throw new Error('not used by release'); };
  const requests = createHostPluginCindyRequests({
    getGhost: () => ({ enabled: true, manifest: { cindy: { media: ['deposit'] } } }) as never,
    owner: () => ({ key: 'owner:1', db }),
    ingest: unused, compensationScope: unused, sniff: () => null,
  });
  const refused = await requests.handle('plugin', { kind: 'release_media', hash }, () => false) as Record<string, unknown>;
  assert.equal(refused.ok, false);
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM media_refs').get() as { n: number }).n, 1, 'nothing is deleted once the request lost write rights');
  const released = await requests.handle('plugin', { kind: 'release_media', hash }, () => true) as Record<string, unknown>;
  assert.deepEqual([released.ok, released.released], [true, true]);
  sqlite.close();
});

async function waitFor(condition: () => boolean, label: string, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

function settleWithin<T>(value: Promise<T> | T, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`the fake model reply did not settle within ${ms}ms`)), ms);
  });
  return Promise.race([Promise.resolve(value), bound]).finally(() => clearTimeout(timer));
}

function fakeModelChain() {
  const calls: Array<{ prompt: string; options: Parameters<HostPluginOneshotAgent['requestUtilityText']>[2]; dispatched: boolean }> = [];
  type Options = Parameters<HostPluginOneshotAgent['requestUtilityText']>[2];
  let reply: (options: Options) => Promise<string> | string = () => 'answer';
  let beforeCall: (() => void) | null = null;
  const requestUtilityText: HostPluginOneshotAgent['requestUtilityText'] = async (_maker, prompt, options) => {
    const call = { prompt, options, dispatched: false };
    calls.push(call);
    beforeCall?.();
    call.dispatched = await options.beforeDispatch!({ providerId: 'xd', agentKind: 'codex', model: 'fast-model' });
    if (!call.dispatched) return { ok: false, reason: 'all_candidates_failed', attempts: [] };
    return { ok: true, text: await settleWithin(reply(options), 10_000), providerId: 'xd', model: 'fast-model', transport: 'litellm-chat-completions' };
  };
  return {
    calls, requestUtilityText,
    replyWith(next: typeof reply) { reply = next; },
    onCall(next: typeof beforeCall) { beforeCall = next; },
  };
}

test('plugin oneshot text runs once on the Host with the saved plugin model and the Desktop limits', { timeout: 30_000 }, async t => {
  const browser = installSandboxSubstitute(t);
  const chain = fakeModelChain();
  const f = await createRuntimeFixture(t, { oneshot: chain.requestUtilityText });
  await fs.writeFile(ownerScopedUserDataPath('ghost-errand-prefs.json'), JSON.stringify({
    errand: { [f.id]: { agentKind: 'codex', providerId: 'xd', model: 'fast-model' } }, sessions: {},
  }));
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const ask = (extra: Record<string, unknown> = {}, type = 'cindy-request') =>
    page.send('send', { type, kind: 'oneshot_text', prompt: 'summarise', ...extra }) as Promise<Record<string, unknown>>;

  assert.deepEqual(await ask(), { ok: true, text: 'answer', model: 'xd/fast-model' });
  assert.equal(chain.calls.length, 1, 'one request reaches the model chain once');
  const { options } = chain.calls[0]!;
  assert.deepEqual([options.source, options.providerId, options.agentKind, options.model, options.disableReasoning],
    ['plugin-text', 'xd', 'codex', 'fast-model', true], 'the plugin task model and the plugin-text usage source are used');
  assert.equal(options.sessionId, undefined);

  chain.replyWith(() => '```json\n{"tags":["a"]}\n```');
  assert.deepEqual(await ask({ expectJson: true }, 'model-request'), { ok: true, text: '{"tags":["a"]}', model: 'xd/fast-model' });
  assert.match(chain.calls[1]!.prompt, /只输出 JSON 本体/);

  const cancelled = await ask({ callId: 'no-such-call' });
  assert.equal(cancelled.errorCode, 'CANCELLED', 'a callId without a pending tool call is not run');
  assert.equal(chain.calls.length, 2);

  await fs.writeFile(ownerScopedUserDataPath('ghost-cindy-prefs.json'), JSON.stringify({ inflightLimits: { [f.id]: 1 } }));
  let release!: () => void;
  chain.replyWith(() => new Promise<string>(resolve => { release = () => resolve('slow'); }));
  const first = ask();
  await waitFor(() => chain.calls.length >= 3, 'the first slow request to reach the model');
  const second = await ask();
  assert.equal(second.errorCode, 'RATE_LIMITED', 'the per-plugin concurrency limit from Desktop preferences applies');
  release();
  assert.deepEqual(await first, { ok: true, text: 'slow', model: 'xd/fast-model' });
  assert.equal(chain.calls.length, 3);

  for (const kind of ['gen_image', 'edit_video', 'decisions', 'embed_text', 'query_job', 'media_request', 'search_web']) {
    await assert.rejects(page.send('send', { type: 'cindy-request', kind, prompt: 'x' }), /UNSUPPORTED_CAPABILITY/,
      `${kind} is not served by the oneshot package`);
  }
});

test('plugin text vectors and decisions reach the Host services through the page pipe', { timeout: 30_000 }, async t => {
  const browser = installSandboxSubstitute(t);
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const evaluated: unknown[] = [];
  const f = await createRuntimeFixture(t, { textModels: {
    fetch: async (input, init) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] } & Record<string, unknown>;
      posts.push({ url: String(input), body });
      return new Response(JSON.stringify({ object: 'list', model: body.model, usage: { total_tokens: 3 },
        data: body.input.map((_, index) => ({ object: 'embedding', index, embedding: [index, 1] })) }), { status: 200 });
    },
    evaluate: async request => { evaluated.push(request); return { ok: true, models: [] }; },
  } });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;

  const vectors = await page.send('send', { type: 'cindy-request', kind: 'embed_text', texts: ['a', 'b'] }) as Record<string, unknown>;
  assert.equal(vectors.ok, true, JSON.stringify(vectors));
  assert.deepEqual(vectors.embeddings, [[0, 1], [1, 1]]);
  assert.deepEqual(posts.map(post => post.url), ['https://gateway.fixture.invalid/v1/embeddings']);

  for (const payload of [{ kind: 'decisions', model: 'm', questions: {}, state: 'x' }, { kind: 'list_models', api: 'rerank' }]) {
    const refused = await page.send('send', { type: 'cindy-request', ...payload }) as Record<string, unknown>;
    assert.equal(refused.errorCode, 'PERMISSION_DENIED', 'the user has not approved model actions for this plugin');
  }
  assert.deepEqual(evaluated, [], 'unapproved model actions never reach the evaluation service');
  for (const kind of ['gen_image', 'edit_video', 'query_job', 'media_request', 'search_web']) {
    await assert.rejects(page.send('send', { type: 'cindy-request', kind, prompt: 'x' }), /UNSUPPORTED_CAPABILITY/,
      `${kind} is not served by the text model package`);
  }
});

function fakeSearchGateway() {
  const requests: Array<{ query: string; aborted: boolean; answer(): void }> = [];
  const receipts: unknown[] = [];
  const state = { writable: true, holds: 0 };
  const ports: Omit<HostPluginCindySearchPorts, 'claims'> = {
    gateway: () => ({ endpoint: 'https://gateway.invalid/litellm', credential: 'sk-pipe', reportRejected: () => {} }),
    fetch: (_input, init) => new Promise<Response>((resolve, reject) => {
      const query = (JSON.parse(String(init?.body)) as { messages: { content: string }[] }).messages[0]!.content;
      const request = {
        query,
        aborted: false,
        answer: () => resolve(new Response(JSON.stringify({
          id: 'msg_pipe', type: 'message', role: 'assistant', model: 'cindy/web-search',
          content: [
            { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [
              { type: 'web_search_result', url: 'https://example.com/pipe', title: 'Pipe', encrypted_content: 'p' },
            ] },
            { type: 'text', text: `https://example.com/pipe | ${query}` },
          ],
          usage: { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 1 } },
        }), { status: 200, headers: { 'content-type': 'application/json' } })),
      };
      const signal = init?.signal;
      if (signal?.aborted) return reject(new DOMException('aborted', 'AbortError'));
      signal?.addEventListener('abort', () => { request.aborted = true; reject(new DOMException('aborted', 'AbortError')); }, { once: true });
      requests.push(request);
    }),
    modelAccess: { ready: () => true, transient: () => false },
    inflightLimit: () => null,
    captureWriter: () => {
      if (!state.writable) throw new Error(HOLD_MESSAGE);
      const holds = state.holds;
      return () => { if (!state.writable || state.holds !== holds) throw new Error(HOLD_MESSAGE); };
    },
    usageRecorder: () => Object.assign(async (...receipt: unknown[]) => { receipts.push(receipt[0]); }, { close() {} }),
    livenessPollMs: 10,
  };
  return { requests, receipts, state, ports };
}

test('plugin search_web runs through the Host plugin pipe and nothing arrives late after a cancelled call or lost write access', { timeout: 30_000 }, async t => {
  const browser = installSandboxSubstitute(t);
  const gateway = fakeSearchGateway();
  const f = await createRuntimeFixture(t, {
    assertWritable: () => { if (!gateway.state.writable) throw new Error(HOLD_MESSAGE); },
    search: gateway.ports,
  });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const toolCalls = () => browser.delivered.filter(item => item.type === 'tool-call');
  const startCall = async (signal?: AbortSignal) => {
    const before = toolCalls().length;
    const done = f.runtime.callTool({ ghostId: f.id, tool: 'echo', args: {}, sessionId: 'sess-active', timeoutMs: 20_000,
      ...(signal ? { signal } : {}) } as never);
    await waitFor(() => toolCalls().length > before, 'the tool call to reach the plugin');
    return { callId: toolCalls()[before]!.callId!, done };
  };
  const search = (callId: string, query: string) => page.send('send',
    { type: 'cindy-request', kind: 'search_web', provider: 'cindy', query, callId, callerTool: 'echo' }) as Promise<Record<string, unknown>>;

  const first = await startCall();
  const found = search(first.callId, 'through the pipe');
  await waitFor(() => gateway.requests.length === 1, 'the search to reach the gateway');
  gateway.requests[0]!.answer();
  assert.deepEqual(await found, { ok: true, provider: 'cindy',
    results: [{ title: 'Pipe', url: 'https://example.com/pipe', snippet: 'through the pipe' }] });
  assert.equal(gateway.receipts.length, 1);
  await page.send('send', { type: 'tool-result', callId: first.callId, ok: true, result: 'done' });
  await first.done;

  const cancel = new AbortController();
  const second = await startCall(cancel.signal);
  const cancelled = search(second.callId, 'cancelled call');
  await waitFor(() => gateway.requests.length === 2, 'the second search to reach the gateway');
  cancel.abort();
  const dropped = await cancelled;
  assert.equal(gateway.requests[1]!.aborted, true, 'cancelling the tool call aborts the gateway request');
  assert.equal(dropped.ok, false);
  assert.match(String(dropped.message), /原工具调用已取消/);
  const settled = await second.done as { ok: boolean; errorCode?: string };
  assert.equal(settled.errorCode, 'CANCELLED');

  const third = await startCall();
  const lost = search(third.callId, 'write lost');
  await waitFor(() => gateway.requests.length === 3, 'the third search to reach the gateway');
  gateway.state.writable = false;
  const refused = await lost;
  assert.equal(gateway.requests[2]!.aborted, true, 'losing write access aborts the gateway request');
  assert.equal(refused.ok, false);
  assert.match(String(refused.message), /本机资料曾交给桌面端处理/);
  await assert.rejects(search(third.callId, 'while held'), /PLUGIN_PAGE_UNAVAILABLE/,
    'the pipe refuses a new search while the Host cannot write');
  assert.equal(gateway.requests.length, 3);
  assert.equal(gateway.receipts.length, 1, 'only the search that finished records usage');
  gateway.state.writable = true;
  await page.send('send', { type: 'tool-result', callId: third.callId, ok: true, result: 'done' });
  await third.done;
});

test('plugin oneshot text applies an unmigrated legacy model pin like Desktop without rewriting either preference file', { timeout: 30_000 }, async t => {
  const browser = installSandboxSubstitute(t);
  const chain = fakeModelChain();
  const f = await createRuntimeFixture(t, { oneshot: chain.requestUtilityText });
  const legacyFile = ownerScopedUserDataPath('ghost-cindy-prefs.json');
  const errandFile = ownerScopedUserDataPath('ghost-errand-prefs.json');
  const pin = encodeCatalogModelPin({ providerId: 'xd', agentKind: 'codex', model: 'legacy-model' });
  const legacy = JSON.stringify({ inflightLimits: {}, overrides: { [f.id]: { 'text.oneshot': pin } } });
  await fs.writeFile(legacyFile, legacy);
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const answer = await page.send('send', { type: 'cindy-request', kind: 'oneshot_text', prompt: 'p' }) as Record<string, unknown>;
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual([chain.calls[0]!.options.providerId, chain.calls[0]!.options.agentKind, chain.calls[0]!.options.model],
    ['xd', 'codex', 'legacy-model'], 'the legacy pin picks the model, as Desktop does after migrating it');
  assert.equal(await fs.readFile(legacyFile, 'utf8'), legacy, 'the Host does not migrate or clear the legacy pin');
  await assert.rejects(fs.access(errandFile), 'the Host does not write the plugin task preferences');
});

test('plugin oneshot text never reaches a model or returns its answer across a Desktop hold, maintenance or an account switch', { timeout: 30_000 }, async t => {
  const browser = installSandboxSubstitute(t);
  const chain = fakeModelChain();
  const maintenance = { closed: false, assertAccepting() {} };
  const f = await createRuntimeFixture(t, { oneshot: chain.requestUtilityText, maintenance });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const ask = () => page.send('send', { type: 'cindy-request', kind: 'oneshot_text', prompt: 'p' }) as Promise<Record<string, unknown>>;

  f.setHeld(true);
  await assert.rejects(ask(), /HOST_PROFILE_IN_USE_BY_DESKTOP|PLUGIN_PAGE_UNAVAILABLE/);
  f.setHeld(false);
  assert.equal(chain.calls.length, 0, 'nothing is sent while Desktop holds the profile');

  chain.onCall(() => f.setHeld(true));
  const atDispatch = await ask();
  chain.onCall(null);
  f.setHeld(false);
  assert.equal(atDispatch.ok, false);
  assert.equal(chain.calls.at(-1)?.dispatched, false, 'Desktop taking the profile right before dispatch stops the model call');

  chain.replyWith(() => { f.setHeld(true); return 'late answer'; });
  const late = await ask();
  f.setHeld(false);
  assert.equal(late.ok, false, 'an answer that arrives after Desktop took the profile is dropped');
  assert.ok(!JSON.stringify(late).includes('late answer'));

  chain.replyWith(() => { maintenance.closed = true; return 'maintenance answer'; });
  const closing = await ask();
  maintenance.closed = false;
  assert.equal(closing.ok, false, 'an answer that arrives after maintenance closed the plugin pipe is dropped');
  assert.ok(!JSON.stringify(closing).includes('maintenance answer'));

  const other = new Database(':memory:');
  const otherClient = createDbClientForHandle({ db: other, drizzle: drizzle(other, { schema }) });
  chain.replyWith(() => { setCurrentDbClient(otherClient, 'someone-else'); return 'other account answer'; });
  const switched = await ask();
  setCurrentDbClient(f.dbClient, f.ownerId);
  other.close();
  assert.equal(switched.ok, false, 'an answer that arrives after the account changed is dropped');
  assert.ok(!JSON.stringify(switched).includes('other account answer'));

  const reopened = new Database(':memory:');
  const reopenedClient = createDbClientForHandle({ db: reopened, drizzle: drizzle(reopened, { schema }) });
  chain.replyWith(() => { setCurrentDbClient(reopenedClient, f.ownerId); return 'reopened account answer'; });
  const relogged = await ask();
  setCurrentDbClient(f.dbClient, f.ownerId);
  reopened.close();
  assert.equal(relogged.ok, false, 'an answer that arrives after the same user signed in again is dropped');
  assert.ok(!JSON.stringify(relogged).includes('reopened account answer'));
  assert.match(JSON.stringify(relogged), /ACCOUNT_CHANGED/, 'a new sign-in of the same user counts as an account switch');

  chain.replyWith(() => 'back');
  assert.deepEqual(await ask(), { ok: true, text: 'back', model: 'xd/fast-model' }, 'requests resume after the hand-back');
  assert.equal(chain.calls.filter(call => call.dispatched).length, 5, 'each request dispatched at most once');
  assertSlowFsObserved(t);
});

test('a Desktop handover aborts an in-flight plugin oneshot so the pause cleanup drains in time', { timeout: 30_000 }, async t => {
  const browser = installSandboxSubstitute(t);
  const chain = fakeModelChain();
  const f = await createRuntimeFixture(t, { oneshot: chain.requestUtilityText });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const aborted = Promise.withResolvers<void>();
  chain.replyWith(options => new Promise<string>((_resolve, reject) => {
    options.signal!.addEventListener('abort', () => {
      aborted.resolve();
      reject(new DOMException('aborted', 'AbortError'));
    }, { once: true });
  }));
  const inFlight = page.send('send', { type: 'cindy-request', kind: 'oneshot_text', prompt: 'long' })
    .then(value => value as Record<string, unknown>, (error: unknown): Record<string, unknown> => ({ rejected: String(error) }));
  await waitFor(() => chain.calls.some(call => call.dispatched), 'the model call to start');
  assert.equal(f.runtime.isPluginBusy(f.id), true);

  const pausedAt = Date.now();
  f.setHeld(true);
  f.runtime.pauseForDesktop(HOLD_MESSAGE);
  assert.equal(chain.calls[0]!.options.signal?.aborted, true,
    'the pause aborts the model call synchronously, so no usage is recorded after Desktop takes the profile');
  await aborted.promise;
  const settled = await inFlight;
  assert.notEqual(settled.ok, true, 'the answer is never delivered once Desktop took over');
  f.setHeld(false);
  assert.equal(await f.runtime.resumeAfterDesktop(), true, 'the pause cleanup drained the pipe without PLUGIN_PIPE_DRAIN_TIMEOUT');
  assert.ok(Date.now() - pausedAt < 3_000, 'the model call did not hold the handover for its full timeout');
  assert.equal(f.runtime.isPluginBusy(f.id), false);
  assert.equal(chain.calls.filter(call => call.dispatched).length, 1);
  assertSlowFsObserved(t);
});

for (const outcome of ['success', 'failure'] as const) {
  test(`Desktop handover rejects a pending media preference before late catalog ${outcome}`, async t => {
    const browser = installSandboxSubstitute(t);
    const catalogStarted = Promise.withResolvers<void>();
    const finishCatalog = Promise.withResolvers<void>();
    const model = { id: 'fixture-image', label: 'Fixture image', providerId: 'xd', supportsEdit: false };
    let preparations = 0;
    let configReads = 0;
    const f = await createRuntimeFixture(t, {
      requiresCindyAccount: true,
      imageCatalog: {
        async prepare() {
          preparations += 1;
          if (preparations === 1) {
            catalogStarted.resolve();
            return finishCatalog.promise;
          }
          if (outcome === 'failure') throw new Error('fixture refresh unavailable');
        },
        config() {
          configReads += 1;
          return { models: [model], defaults: { standard: model.id, best: model.id, draft: model.id } };
        },
      },
    });
    const loaded = browser.waitForPage(1);
    await f.runtime.reconcile();
    const page = await loaded;
    const request = { type: 'host-request', kind: 'cindy-preference', capability: 'image.generate' };
    const inFlight = page.send('send', request);
    const reply = inFlight.then(() => 'resolved', () => 'rejected');
    try {
      await catalogStarted.promise;
      assert.equal(f.runtime.isPluginBusy(f.id), true);

      f.setHeld(true);
      f.runtime.pauseForDesktop(HOLD_MESSAGE);
      const nextTick = new Promise<string>(resolve => setImmediate(() => resolve('still waiting for catalog')));
      assert.equal(await Promise.race([reply, nextTick]), 'rejected');
      await assert.rejects(inFlight, { code: 'PERMISSION_DENIED' });

      f.setHeld(false);
      const resumedPage = browser.waitForPage(2);
      assert.equal(await f.runtime.resumeAfterDesktop(), true);
      assert.equal(f.runtime.isPluginBusy(f.id), false);
      const restarted = await resumedPage;
      await assert.rejects(page.send('send', request), /PLUGIN_PAGE_UNAVAILABLE/);
      assert.deepEqual(await restarted.send('send', request),
        { ok: true, capability: 'image.generate', modelId: model.id, providerId: model.providerId });
      assert.equal(configReads, 1);

      if (outcome === 'success') finishCatalog.resolve();
      else finishCatalog.reject(new Error('fixture old catalog read failed'));
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(configReads, 1);
      assert.equal(f.runtime.isPluginBusy(f.id), false);
    } finally {
      finishCatalog.resolve();
      f.setHeld(false);
      await reply;
    }
  });
}

test('disabling a plugin does not wait for an in-flight media preference catalog', async t => {
  const browser = installSandboxSubstitute(t);
  const catalogStarted = Promise.withResolvers<void>();
  const catalog = Promise.withResolvers<void>();
  let configReads = 0;
  const f = await createRuntimeFixture(t, {
    requiresCindyAccount: true,
    imageCatalog: {
      async prepare() {
        catalogStarted.resolve();
        return catalog.promise;
      },
      config() {
        configReads += 1;
        return { models: [], defaults: null };
      },
    },
  });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const request = page.send('send', { type: 'host-request', kind: 'cindy-preference', capability: 'image.generate' });
  const reply = request.then(() => 'resolved', () => 'rejected');
  let disabling: ReturnType<typeof f.runtime.setEnabled> | undefined;
  try {
    await catalogStarted.promise;
    const deadline = Promise.withResolvers<string>();
    // real-wait: bound the test without resolving the catalog required by the old path
    const timeout = setTimeout(() => deadline.resolve('still waiting for catalog'), 10_000);
    try {
      disabling = f.runtime.setEnabled(f.id, false);
      assert.deepEqual(await Promise.race([disabling, deadline.promise]), { ok: true });
    } finally {
      clearTimeout(timeout);
    }
    assert.equal(await reply, 'rejected');
    assert.equal(f.runtime.isPluginBusy(f.id), false);
  } finally {
    catalog.resolve();
    await Promise.allSettled([reply, disabling]);
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(configReads, 0);
});

test('disabling a plugin does not wait for an in-flight image generation whose media catalog is still loading', async t => {
  const browser = installSandboxSubstitute(t);
  const catalogStarted = Promise.withResolvers<void>();
  const catalog = Promise.withResolvers<void>();
  let configReads = 0;
  const f = await createRuntimeFixture(t, {
    requiresCindyAccount: true,
    imageCatalog: {
      async prepare() {
        catalogStarted.resolve();
        return catalog.promise;
      },
      config() {
        configReads += 1;
        return { models: [], defaults: null };
      },
    },
  });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const request = page.send('send', { type: 'cindy-request', kind: 'gen_image', prompt: 'fixture', callId: 'call-1' });
  const reply = request.then(() => 'resolved', () => 'rejected');
  let disabling: ReturnType<typeof f.runtime.setEnabled> | undefined;
  try {
    await catalogStarted.promise;
    const deadline = Promise.withResolvers<string>();
    // real-wait: bound the test without resolving the catalog required by the old path
    const timeout = setTimeout(() => deadline.resolve('still waiting for catalog'), 10_000);
    try {
      disabling = f.runtime.setEnabled(f.id, false);
      assert.deepEqual(await Promise.race([disabling, deadline.promise]), { ok: true });
    } finally {
      clearTimeout(timeout);
    }
    await reply;
    assert.equal(f.runtime.isPluginBusy(f.id), false);
    assert.equal(configReads, 0);
  } finally {
    catalog.resolve();
    await Promise.allSettled([reply, disabling]);
  }
});

test('retiring a plugin leaves a legacy plugin waiting for the shared media catalog and lets the first plugin restart', async t => {
  const browser = installSandboxSubstitute(t);
  const firstCatalog = Promise.withResolvers<void>();
  const restartedCatalog = Promise.withResolvers<void>();
  const bothWaiting = Promise.withResolvers<void>();
  const restartedWaiting = Promise.withResolvers<void>();
  const sharedModel = { id: 'shared-image', label: 'Shared image', providerId: 'xd', supportsEdit: false };
  const nextModel = { ...sharedModel, id: 'next-image', label: 'Next image' };
  let model = sharedModel;
  let preparations = 0;
  let configReads = 0;
  const f = await createRuntimeFixture(t, {
    requiresCindyAccount: true,
    imageCatalog: {
      prepare() {
        preparations += 1;
        if (preparations <= 2) {
          if (preparations === 2) bothWaiting.resolve();
          return firstCatalog.promise;
        }
        restartedWaiting.resolve();
        return restartedCatalog.promise;
      },
      config() {
        configReads += 1;
        return { models: [model], defaults: { standard: model.id, best: model.id, draft: model.id } };
      },
    },
  });
  const firstLoaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const first = await firstLoaded;
  const legacy = await f.manager.install(await writeTestCindyPackage(path.join(f.profile, 'legacy-media.cindy'), {
    schemaVersion: 2, slots: ['model'], model: { image: ['generate'] },
    id: 'legacy-media', name: 'Legacy Media', kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
  }, { 'main.js': '' }), { namespace: 'local', uiCapabilityApproved: true });
  assert.ok('ghost' in legacy && legacy.ghost, JSON.stringify(legacy));
  assert.equal(legacy.ghost.manifest.schemaVersion, 2);
  const legacyId = installedGhostStoragePart(legacy.ghost);
  const legacyLoaded = browser.waitForPage(2);
  await f.runtime.reconcile();
  const other = await legacyLoaded;
  const request = { type: 'host-request', kind: 'cindy-preference', capability: 'image.generate' };
  const original = assert.rejects(first.send('send', request), { code: 'PERMISSION_DENIED' });
  const shared = other.send('send', request);
  void original.catch(() => {});
  void shared.catch(() => {});
  let restarted: Promise<unknown> | undefined;
  try {
    await bothWaiting.promise;
    assert.equal(f.runtime.isPluginBusy(f.id), true);
    assert.equal(f.runtime.isPluginBusy(legacyId), true);
    assert.deepEqual(await f.runtime.setEnabled(f.id, false), { ok: true });
    await original;
    assert.equal(f.runtime.isPluginBusy(f.id), false);
    assert.equal(f.runtime.isPluginBusy(legacyId), true);
    assert.equal(configReads, 0);
    assert.deepEqual(await other.send('ping'), { ok: true, id: legacyId });

    const restartedLoaded = browser.waitForPage(3);
    assert.deepEqual(await f.runtime.setEnabled(f.id, true), { ok: true });
    const fresh = await restartedLoaded;
    await assert.rejects(first.send('send', request), /PLUGIN_PAGE_UNAVAILABLE/);
    restarted = fresh.send('send', request);
    void restarted.catch(() => {});
    await restartedWaiting.promise;

    firstCatalog.resolve();
    assert.deepEqual(await shared, {
      ok: true, capability: 'image.generate', modelId: sharedModel.id, providerId: sharedModel.providerId,
    });
    assert.equal(f.runtime.isPluginBusy(legacyId), false);
    assert.equal(f.runtime.isPluginBusy(f.id), true);
    assert.equal(configReads, 1);

    model = nextModel;
    restartedCatalog.resolve();
    assert.deepEqual(await restarted, {
      ok: true, capability: 'image.generate', modelId: nextModel.id, providerId: nextModel.providerId,
    });
    assert.equal(f.runtime.isPluginBusy(f.id), false);
    assert.equal(configReads, 2);
  } finally {
    firstCatalog.resolve();
    restartedCatalog.resolve();
    await Promise.allSettled([original, shared, restarted]);
  }
});

for (const reason of ['close', 'crash'] as const) {
  test(`sandbox page ${reason} releases its pending media preference before the plugin restarts`, async t => {
    const browser = installSandboxSubstitute(t);
    const initialRead = Promise.withResolvers<void>();
    const finishInitialRead = Promise.withResolvers<void>();
    const model = { id: 'fixture-image', label: 'Fixture image', providerId: 'xd', supportsEdit: false };
    let prepares = 0;
    let configReads = 0;
    const f = await createRuntimeFixture(t, {
      requiresCindyAccount: true,
      imageCatalog: {
        async prepare() {
          if (++prepares === 1) {
            initialRead.resolve();
            return finishInitialRead.promise;
          }
        },
        config() {
          configReads += 1;
          return { models: [model], defaults: { standard: model.id, draft: model.id, best: model.id } };
        },
      },
    });
    const loaded = browser.waitForPage(1);
    await f.runtime.reconcile();
    const first = await loaded;
    const request = { type: 'host-request', kind: 'cindy-preference', capability: 'image.generate' };
    const oldReply = first.send('send', request).then(() => 'resolved', () => 'rejected');
    try {
      await initialRead.promise;
      assert.equal(f.runtime.isPluginBusy(f.id), true);
      first.simulateGone(reason);
      const nextPage = browser.waitForPage(2);
      assert.deepEqual(await f.runtime.reload(f.id), { state: 'running' });
      const restarted = await nextPage;
      const nextTick = new Promise<string>(resolve => setImmediate(() => resolve('still waiting for catalog')));
      assert.equal(await Promise.race([oldReply, nextTick]), 'rejected');
      assert.equal(f.runtime.isPluginBusy(f.id), false);
      assert.deepEqual(await restarted.send('send', request),
        { ok: true, capability: 'image.generate', modelId: model.id, providerId: model.providerId });
      finishInitialRead.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(configReads, 1);
      assert.equal(f.runtime.isPluginBusy(f.id), false);
    } finally {
      finishInitialRead.resolve();
      await oldReply;
    }
  });
}

function pickPlatformFake(target: string | (() => string)) {
  const requests: Array<Parameters<HostPluginPickPlatform['requestPluginPickDialog']>[0]> = [];
  const signals: AbortSignal[] = [];
  const desktop = { supports: true, hang: false, gate: null as null | { entered(): void; release: Promise<void> } };
  const platform: HostPluginPickPlatform = {
    canPickPluginDirectory: () => desktop.supports,
    async requestPluginPickDialog(request, signal) {
      requests.push(request);
      signals.push(signal);
      if (desktop.hang) return new Promise<never>(() => {});
      if (desktop.gate) {
        desktop.gate.entered();
        await desktop.gate.release;
      }
      signal.throwIfAborted();
      const directory = typeof target === 'function' ? target() : target;
      return { cancelled: false, directory, assertCurrent() { signal.throwIfAborted(); } };
    },
  };
  return { platform, requests, signals, desktop };
}

async function pickRuntime(t: TestContext) {
  const browser = installSandboxSubstitute(t);
  const target = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pick-target-')));
  t.after(() => fs.rm(target, { recursive: true, force: true }));
  await fs.writeFile(path.join(target, 'README.md'), 'project\n');
  let selectedTarget = target;
  const fake = pickPlatformFake(() => selectedTarget);
  const f = await createRuntimeFixture(t, { windowOpens: true, pickPlatform: fake.platform });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const pickSurface = async () =>
    ((await page.send('send', { type: 'host-request', kind: 'capabilities' })) as { surfaces?: { pick?: unknown } }).surfaces?.pick;
  const pick = (extra: Record<string, unknown> = {}) => {
    f.clock.now += 10_000;
    return page.send('send', { type: 'pick-request', mode: 'directory', deposit: true, ...extra })
      .then(value => value as { ok?: boolean; errorCode?: string; name?: string; path?: string; dir_deposit?: { token: string } },
        error => ({ ok: false, error: String(error) }) as { ok?: boolean; errorCode?: string; name?: string; path?: string; dir_deposit?: { token: string } });
  };
  const setSelectedTarget = (dir: string) => { selectedTarget = dir; };
  return { f, target, ...fake, pickSurface, pick, setSelectedTarget };
}

test('a plugin pick-request on the Host opens one folder dialog in the original main window and hands over a deposit ticket', async t => {
  const { f, target, requests, desktop, pickSurface, pick } = await pickRuntime(t);
  const unavailable = { ok: false, errorCode: 'UNSUPPORTED', message: 'The original Cindy window is unavailable' };

  assert.equal(await pickSurface(), false, 'without an original main window the Host offers no picker');
  f.openWindow('doc-side', 'secondary');
  const stamp = getActiveDataOwnerPushStamp();
  f.openWindow('doc-other-account', 'main', { dataOwnerId: 'someone-else', ownerGeneration: stamp.ownerGeneration });
  assert.equal(await pickSurface(), false, 'a secondary window or another account main window never stands in');
  assert.deepEqual(await pick(), unavailable);
  f.openWindow('doc-main', 'main');
  assert.equal(await pickSurface(), true);

  const picked = await pick({ title: 'Repo' });
  assert.equal(picked.ok, true);
  assert.equal(picked.name, path.basename(target));
  assert.equal(picked.path, undefined, 'a plugin without node only gets the deposit ticket');
  assert.ok(picked.dir_deposit && getDirDepositVault().take(f.id, picked.dir_deposit.token));
  assert.equal(isGhostPickedDir(f.id, target), true, 'the picked folder is recorded for this plugin in the owner store');
  assert.deepEqual(requests, [{ documentId: 'doc-main', ownerGeneration: stamp.ownerGeneration, ghostName: 'Pipe Plugin',
    purpose: 'Repo', fileAccess: false }]);

  f.setHeld(true);
  assert.notEqual((await pick()).ok, true, 'a held profile never opens the picker');
  f.setHeld(false);
  desktop.supports = false;
  assert.equal(await pickSurface(), false);
  assert.deepEqual(await pick(), unavailable);
  assert.equal(requests.length, 1, 'every refused request stopped before the Desktop');

  await assert.rejects(issueHostPickedDirectory(f.profile, f.id, f.profile, () => {}), /HOST_STORAGE_PROTECTED/);
  const ref = await issueHostPickedDirectory(f.profile, f.id, target, () => {});
  assert.equal(getGhostPickedDirectory(f.id, ref)?.path, target);
});

test('a plugin workspace-request on the Host asks the original main window and stops at cancel, hold, a missing bridge or disable', async t => {
  const browser = installSandboxSubstitute(t);
  const requests: Array<Parameters<HostPluginWorkspacePlatform['requestPluginPickDialog']>[0]> = [];
  const signals: AbortSignal[] = [];
  const desktop = { workspace: true, hang: false };
  const platform: HostPluginPickPlatform & HostPluginWorkspacePlatform = {
    canPickPluginDirectory: () => true,
    canOpenPluginWorkspace: () => desktop.workspace,
    async requestPluginPickDialog(request, signal) {
      requests.push(request);
      signals.push(signal);
      if (desktop.hang) return new Promise<never>(() => {});
      return { cancelled: true, directory: null, assertCurrent() { signal.throwIfAborted(); } };
    },
    async focusPluginTask() { throw new Error('focus is not expected'); },
  };
  const f = await createRuntimeFixture(t, { windowOpens: true, pickPlatform: platform, workspace: true });
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const ask = (extra: Record<string, unknown> = {}) => {
    f.clock.now += 10_000;
    return page.send('send', { type: 'workspace-request', kind: 'ensure-session', mode: 'pick', ...extra })
      .then(value => value as { ok?: boolean; errorCode?: string; message?: string },
        error => ({ ok: false, error: String(error) }) as { ok?: boolean; errorCode?: string; message?: string });
  };
  const unavailable = { ok: false, errorCode: 'HOST_NOT_READY', message: 'The original Cindy window is unavailable' };

  assert.deepEqual(await ask(), unavailable, 'without an original main window nothing is asked');
  f.openWindow('doc-main', 'main');
  assert.deepEqual(await ask({ title: 'Repo' }), { ok: false, errorCode: 'CANCELLED', message: '用户取消了选择' });
  assert.deepEqual(requests, [{ documentId: 'doc-main', ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration,
    ghostName: 'Pipe Plugin', purpose: 'Repo', fileAccess: false, lane: 'workspace' }]);
  assert.deepEqual(await ask({ mode: 'dir' }), { ok: false, errorCode: 'INVALID_REQUEST',
    message: 'mode:"dir" 必须携带 1–1024 字符的 dir 绝对路径' });

  f.setHeld(true);
  assert.notEqual((await ask()).ok, true, 'a held profile never asks the user');
  f.setHeld(false);
  desktop.workspace = false;
  assert.deepEqual(await ask(), unavailable, 'a Desktop without the workspace bridge is never asked');
  desktop.workspace = true;
  assert.equal(requests.length, 1, 'every refused request stopped before the Desktop');

  desktop.hang = true;
  const abandoned = ask();
  while (signals.length < 2) await new Promise(resolve => setImmediate(resolve));
  const timer = Promise.withResolvers<'timeout'>();
  // real-wait: bound the disable so a hang fails the test instead of the run
  const handle = setTimeout(() => timer.resolve('timeout'), 10_000);
  const disabled = await Promise.race([f.runtime.setEnabled(f.id, false).then(() => 'done' as const), timer.promise]);
  clearTimeout(handle);
  assert.equal(disabled, 'done', 'disabling the plugin finishes while the native dialog is still open');
  assert.equal(signals[1]!.aborted, true, 'the Desktop request is cancelled when the plugin is retired');
  assert.notEqual((await abandoned).ok, true);
  assert.deepEqual(f.workspaceCreated, []);
});

test('a hold during the pick dialog records nothing, and disabling the plugin never waits for a dialog the Desktop leaves open', async t => {
  const { f, target, signals, desktop, pick } = await pickRuntime(t);
  f.openWindow('doc-main', 'main');

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  desktop.gate = { entered: entered.resolve, release: release.promise };
  const held = pick();
  await entered.promise;
  f.setHeld(true);
  release.resolve();
  const heldResult = await held;
  assert.equal(heldResult.ok, false, 'a hold that starts while the dialog is open delivers nothing');
  assert.equal(isGhostPickedDir(f.id, target), false);
  f.setHeld(false);
  desktop.gate = null;

  desktop.hang = true;
  const abandoned = pick();
  while (signals.length < 2) await new Promise(resolve => setImmediate(resolve));
  const timer = Promise.withResolvers<'timeout'>();
  // real-wait: bound the disable so a hang fails the test instead of the run
  const handle = setTimeout(() => timer.resolve('timeout'), 10_000);
  const disabled = await Promise.race([f.runtime.setEnabled(f.id, false).then(() => 'done' as const), timer.promise]);
  clearTimeout(handle);
  assert.equal(disabled, 'done', 'disabling the plugin finishes while the native dialog is still open');
  assert.equal(signals[1]!.aborted, true, 'the Desktop request is cancelled when the plugin is retired');
  assert.equal((await abandoned).ok, false);
  assert.equal(isGhostPickedDir(f.id, target), false);
});

test('plugin routine events go through the page pipe to the shared event intake and stop while the profile is held', { timeout: 30_000 }, async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { routineEvents: true, onDemand: true });
  await f.runtime.reconcile();
  assert.equal(browser.pages.length, 0, 'an on-demand plugin is not started before a routine needs it');
  const loaded = browser.waitForPage(1);
  setPluginEventSubscriptions(new Map([[f.id, [{ events: ['ticket.created'] }]]]));
  t.after(() => setPluginEventSubscriptions(new Map()));
  const page = await loaded;
  const send = (payload: Record<string, unknown>) =>
    page.send('send', { type: 'routine-request', ...payload }) as Promise<Record<string, unknown>>;
  const publish = (id: string) => send({ action: 'publish', event: { id, type: 'ticket.created', occurredAt: 1, data: { queue: 'billing' } } });

  assert.deepEqual(await send({ action: 'subscriptions' }), { ok: true, subscriptions: [{ events: ['ticket.created'] }] });
  assert.deepEqual(await publish('evt-0'), { ok: false, message: HOST_ROUTINE_EVENTS_NOT_READY });
  const seen: Array<[string, unknown]> = [];
  const release = setPluginEventSink(async (plugin, event) => {
    seen.push([plugin, event]);
    return { accepted: 1, duplicate: false };
  });
  t.after(release);
  assert.deepEqual(await publish('evt-1'), { ok: true, accepted: 1, duplicate: false });
  assert.deepEqual(seen, [[f.id, { id: 'evt-1', type: 'ticket.created', occurredAt: 1, data: { queue: 'billing' } }]]);

  const narrowed = [{ events: ['ticket.created'], filters: [{ field: 'queue', operator: 'equals' as const, value: 'billing' }] }];
  setPluginEventSubscriptions(new Map([[f.id, narrowed]]));
  await waitFor(() => browser.delivered.some(message => message.type === 'routine-subscriptions'), 'subscriptions pushed to the plugin');
  assert.deepEqual(await send({ action: 'subscriptions' }), { ok: true, subscriptions: narrowed });

  f.setHeld(true);
  const held = await publish('evt-2');
  assert.equal(held.ok, false);
  assert.equal(seen.length, 1, 'a held profile takes no plugin event');
  f.setHeld(false);
  assert.deepEqual(await publish('evt-2'), { ok: true, accepted: 1, duplicate: false });
  assert.equal(seen.length, 2);
});

test('a Host pick-request blocks protected profile directories, ancestors, subdirectories and symlinks even with deposit: true', async t => {
  const { f, target, pick, setSelectedTarget } = await pickRuntime(t);
  f.openWindow('doc-main', 'main');
  const nested = path.join(f.profile, 'owners', 'secret-dir');
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(nested, 'token.txt'), 'secret\n');
  const symlinkRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pick-symlink-')));
  t.after(() => fs.rm(symlinkRoot, { recursive: true, force: true }));
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const linkToProfile = path.join(symlinkRoot, 'profile-link');
  await fs.symlink(f.profile, linkToProfile, linkType);

  for (const blocked of [f.profile, path.dirname(f.profile), nested, linkToProfile]) {
    setSelectedTarget(blocked);
    const result = await pick({ deposit: true });
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'PERMISSION_DENIED');
    assert.equal(result.dir_deposit, undefined);
    assert.equal(isGhostPickedDir(f.id, blocked), false);
  }
  assert.equal(isGhostPickedDir(f.id, f.profile), false);

  setSelectedTarget(target);
  const allowed = await pick({ deposit: true });
  assert.equal(allowed.ok, true);
  assert.ok(allowed.dir_deposit && getDirDepositVault().take(f.id, allowed.dir_deposit.token));
  assert.equal(isGhostPickedDir(f.id, target), true);
});

test('host records authenticated plugin ack before result without treating transport as receipt', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t);
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const sessionId = 'sess-active';
  const callId = 'recorded-call';
  const result = f.runtime.dispatcher.callGhostTool({
    ghostId:f.id, sessionId,callId,tool:'echo',args:{text:'PRIVATE_ARGS_21364'},record:{logicalGhostId:f.id},
  });
  await waitFor(()=>browser.delivered.some(item=>item.callId===callId),'recorded call delivery');
  const store = currentCallStore();
  const read = async () => (await store.list(sessionId,0)).records[0];
  assert.equal((await read()).acceptedAt,null);
  assert.equal((await store.stop({sessionId,callId})).changed,false);
  await page.send('send',{type:'tool-ack',callId,executionId:'test-1'});
  assert.equal((await read()).status,'accepted');
  await page.send('send',{type:'tool-result',callId,ok:true,result:'PRIVATE_RESULT_21364'});
  assert.deepEqual(await result,{ok:true,result:'PRIVATE_RESULT_21364'});
  const row = await read();
  assert.equal(row.executionId,'test-1');
  assert.equal(row.status,'succeeded');
  assert.equal(browser.delivered.filter(item=>item.callId===callId).length,1);
  assert.equal(JSON.stringify(row).includes('PRIVATE_'),false);
});

test('Host recovers abandoned Desktop receipts on resume with the same database snapshot', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t);
  const sessionId = 'sess-active';
  await f.runtime.reconcile();
  await currentCallStore().list(sessionId, 0);
  f.setHeld(true);
  f.runtime.pauseForDesktop(HOLD_MESSAGE);
  const desktop = new PluginCallRecords(f.dbClient, () => {});
  const task = { sessionId, ghostId: f.id, logicalGhostId: f.id, pluginName: 'Example', toolName: 'echo' };
  const waiting = await desktop.register({ ...task, callId: 'desktop-waiting' });
  const dispatching = await desktop.register({ ...task, callId: 'desktop-started' });
  await dispatching.update('dispatch');
  waiting.release();
  dispatching.release();
  f.setHeld(false);
  assert.equal(await f.runtime.resumeAfterDesktop(), true);
  const store = currentCallStore();
  const read = async () => (await store.list(sessionId, 0)).records;
  const rows = await read();
  assert.equal(rows.find(row => row.callId === 'desktop-waiting')?.status, 'delivery_failed');
  assert.equal(rows.find(row => row.callId === 'desktop-waiting')?.errorCode, 'HOST_RESTARTED');
  assert.equal(rows.find(row => row.callId === 'desktop-started')?.status, 'sent_receipt_unknown');
  const fresh = await store.register({ ...task, callId: 'new-host-call' });
  assert.equal((await store.stop({ sessionId, callId: 'new-host-call' })).changed, true);
  fresh.release();
  assert.equal(browser.delivered.some(row => row.type === 'tool-call'), false);
});

test('receipt writes stop at Desktop takeover and fresh calls work after resume', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t);
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const sessionId = 'sess-active';
  const invoke = (callId: string) => f.runtime.dispatcher.callGhostTool({
    ghostId: f.id, sessionId, callId, tool: 'echo', args: {}, record: { logicalGhostId: f.id },
  });
  const old = invoke('before-hold');
  await waitFor(() => browser.delivered.some(item => item.callId === 'before-hold'), 'first delivery');
  await page.send('send', { type: 'tool-ack', callId: 'before-hold', executionId: 'original' });
  const store = currentCallStore();
  const read = async () => (await store.list(sessionId, 0)).records;
  const before = await read();
  assert.equal(before[0].status, 'accepted');
  f.setHeld(true);
  f.runtime.pauseForDesktop(HOLD_MESSAGE);
  const interrupted = await settleWithin(old, 5000);
  assert.equal(interrupted.ok, false);
  assert.deepEqual(await read(), before);
  f.setHeld(false);
  const nextPage = browser.waitForPage(2);
  assert.equal(await f.runtime.resumeAfterDesktop(), true);
  const fresh = invoke('after-hold');
  await waitFor(() => browser.delivered.some(item => item.callId === 'after-hold'), 'second delivery');
  await (await nextPage).send('send', { type: 'tool-result', callId: 'after-hold', ok: true, result: 'done' });
  assert.deepEqual(await fresh, { ok: true, result: 'done' });
  const rows = await read();
  assert.deepEqual(rows.find(row => row.callId === 'before-hold'), before[0]);
  assert.equal(rows.find(row => row.callId === 'after-hold')?.status, 'succeeded');
});

test('receipt storage failures preserve legacy replies and allow later evidence', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t);
  const loaded = browser.waitForPage(1);
  await f.runtime.reconcile();
  const page = await loaded;
  const sessionId = 'sess-active';
  const callId = 'receipt-failure';
  const result = f.runtime.dispatcher.callGhostTool({
    ghostId: f.id, sessionId, callId, tool: 'echo', args: {}, record: { logicalGhostId: f.id },
  });
  await waitFor(() => browser.delivered.some(item => item.callId === callId), 'recorded call delivery');
  const read = async () => (await currentCallStore().list(sessionId, 0)).records[0];
  f.db.exec(`CREATE TEMP TRIGGER reject_receipt BEFORE UPDATE ON plugin_call_records
    WHEN NEW.status IN ('accepted','succeeded') BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END;`);
  const progress = () => page.send('send', { type: 'tool-progress', callId, progress: 1 });
  assert.deepEqual(await progress(), { ok: true });
  assert.equal((await read()).acceptedAt, null);
  assert.deepEqual(await page.send('send', { type: 'tool-ack', callId }), { ok: false });
  f.db.exec('DROP TRIGGER reject_receipt');
  assert.deepEqual(await progress(), { ok: true });
  assert.equal((await read()).status, 'accepted');
  f.db.exec(`CREATE TEMP TRIGGER reject_result BEFORE UPDATE ON plugin_call_records
    WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END;`);
  assert.deepEqual(await page.send('send', { type: 'tool-result', callId, ok: true, result: 'done' }), { ok: true });
  assert.deepEqual(await result, { ok: true, result: 'done' });
  assert.equal((await read()).status, 'accepted');
  assert.equal(browser.delivered.filter(item => item.callId === callId).length, 1);
});

test('host stop wins before sandbox entry without aborting a sibling call', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t);
  const entry = browser.holdEntryScripts();
  const loaded = browser.waitForPage(1);
  const starting = f.runtime.reconcile();
  const sessionId = 'sess-active';
  const { dispatcher } = f.runtime;
  const run = (callId: string) => dispatcher.callGhostTool({
    callId, sessionId, ghostId: f.id, tool: 'echo', args: {}, record: { logicalGhostId: f.id },
  });
  await settleWithin(entry.held, 5000);
  const first = run('cancel-me');
  const second = run('sibling');
  try {
    const store = currentCallStore();
    await waitFor(() => f.db.prepare("SELECT COUNT(*) AS n FROM plugin_call_records WHERE status='waiting_delivery'")
      .pluck().get() === 2, 'both calls must register');
    dispatcher.cancelSessionCalls(sessionId);
    const instanceId = 'call-records-fixture';
    const owner = getActiveDataOwnerPushStamp();
    const readOwnerStamp = () => ({ ...owner, canEnterApp: true });
    const assertWritable = t.mock.fn(() => {});
    const route = createHostIpcRoute({
      instanceId, entries: HOST_IPC_FAMILIES.ghosts, readOwnerStamp, assertWritable,
      bindings: ghostsIpcBindings({
        getGhostsIpcService: () => null,
        localDbAdmission: { readOwnerStamp, assertWritable, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0 },
      }),
      unsupported: ['ghosts:task-archive-status'],
      captureReplyScope: () => () => true,
    });
    const invoke = (channel: string, input: object, trustedNativeClient = true) => route.handle({
      channel, caller: 'local-api:desktop', body: { args: [input], owner }, trustedNativeClient,
      headers: { [HOST_INSTANCE_HEADER]: instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(findHostIpcEntry(channel)!) },
    });
    const list = 'ghosts:call-records:list';
    const stop = 'ghosts:call-records:stop';
    const target = { sessionId, callId: 'cancel-me' };
    assert.equal((await invoke(list, { sessionId }, false)).status, 403);
    assert.equal((await invoke(stop, target, false)).status, 403);
    const history = await invoke(list, { sessionId });
    assert.equal(history.status, 200);
    assert.deepEqual(history.body, { ok: true, result: await store.list(sessionId, 0) });
    assert.equal(assertWritable.mock.callCount(), 0);
    const decision = await invoke(stop, target);
    assert.equal(decision.status, 200);
    assert.deepEqual(decision.body, { ok: true, result: { status: 'delivery_stopped' } });
    assert.ok(assertWritable.mock.callCount() > 0);
    const stopped = await settleWithin(first, 5000);
    assert.equal(stopped.ok, false);
    if (!stopped.ok) assert.equal(stopped.errorCode,'CANCELLED');
    assert.equal(browser.delivered.some(item => item.type === 'tool-call'), false);
  } finally {
    entry.release();
  }
  await starting;
  const page = await loaded;
  await waitFor(() => browser.delivered.some(item => item.callId === 'sibling'), 'sibling delivery');
  await page.send('send', { type: 'tool-result', callId: 'sibling', ok: true, result: 'done' });
  assert.deepEqual(await second, { ok: true, result: 'done' });
  assert.deepEqual(browser.delivered.filter(item => item.type === 'tool-call').map(item => item.callId), ['sibling']);
});

test('disabling a plugin ends its pending change check without waiting for the provider', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { changeChecks: true });
  const { provider, checks, nextPush } = await changeCheckPages(t, f, browser);
  const now = Date.now();
  const inbox = { providerId: f.providerId!, source: 'inbox', from: new Date(now - 120_000).toISOString(), to: new Date(now - 60_000).toISOString() };
  const probing = checks.probe([inbox]).then(value => value, error => error);
  const push = await nextPush(0) as { requestId: string };
  let disabling: ReturnType<typeof f.runtime.setEnabled> | undefined;
  try {
    const deadline = Promise.withResolvers<string>();
    // real-wait: bound the test without a provider answer that the fixed path must not need
    const timeout = setTimeout(() => deadline.resolve('still waiting for the provider'), 10_000);
    try {
      disabling = f.runtime.setEnabled(f.id, false);
      assert.deepEqual(await Promise.race([disabling, deadline.promise]), { ok: true });
    } finally {
      clearTimeout(timeout);
    }
    const settled = await Promise.race([probing, new Promise<string>(resolve => setImmediate(() => resolve('pending')))]);
    assert.notEqual(settled, 'pending');
  } finally {
    await provider.send('send', { type: 'change-check-result', requestId: push.requestId, state: 'unchanged' }).catch(() => undefined);
    await disabling?.catch(() => undefined);
    await probing;
  }
});

test('disabling a change check provider ends pending probes as unknown', async t => {
  const browser = installSandboxSubstitute(t);
  const f = await createRuntimeFixture(t, { changeChecks: true });
  const { checks, nextPush } = await changeCheckPages(t, f, browser);
  const now = Date.now();
  const inbox = { providerId: f.providerId!, source: 'inbox', from: new Date(now - 120_000).toISOString(), to: new Date(now - 60_000).toISOString() };
  const probing = checks.probe([inbox]).then(value => value, error => error);
  await nextPush(0);
  let disabling: ReturnType<typeof f.runtime.setEnabled> | undefined;
  try {
    disabling = f.runtime.setEnabled(f.providerId!, false);
    assert.deepEqual(await disabling, { ok: true });
    const settled = await Promise.race([probing, new Promise<string>(resolve => setImmediate(() => resolve('pending')))]);
    assert.deepEqual(settled, { ok: true, results: [{ ...inbox, state: 'unknown' }] });
  } finally {
    await disabling?.catch(() => undefined);
  }
});
