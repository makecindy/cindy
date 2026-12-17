import assert from 'node:assert/strict';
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
  LOCAL_DATA_OWNER_ID,
} from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { getGhostCard, upsertGhostCard } from '../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { readGhostRecommendationEntries } from '../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostPluginPipeCore } from './pluginPipeCore.js';
import { createHostPluginRuntime } from './runtime.js';

const HOLD_MESSAGE = 'HOST_PROFILE_IN_USE_BY_DESKTOP: pipe fixture hold';
const silentLog = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
  child() { return silentLog; },
};

interface SubstitutePage {
  isClosed(): boolean;
  send(kind: 'ping' | 'send', payload?: unknown): Promise<unknown>;
}

function installSandboxSubstitute(t: TestContext) {
  const pages: SubstitutePage[] = [];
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
            const frame = { url: () => loadUrl };
            const page = {
              on() {},
              isClosed: () => closed,
              mainFrame: () => frame,
              route() {},
              async close() { closed = true; pagesClosed += 1; },
              async exposeBinding(_name: string, fn: NonNullable<typeof binding>) { binding = fn; },
              async goto(url: string) { loadUrl = url; },
              async addScriptTag() {
                scriptCalls += 1;
                if (scriptCalls === 2) notifyLoaded(page);
              },
              async evaluateHandle() {
                return { async evaluate() { return true; } };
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
    sessionContext?: { routeGeneration: string; sample: { usedTokens: number; sampledAt: number; contextWindow: number } };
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
      orca_role TEXT
    );
    INSERT INTO sessions (id, status, source, orca_role)
      VALUES ('sess-active', 'active', 'desktop', NULL),
             ('sess-archived', 'archived', 'desktop', NULL),
             ('sess-worker', 'active', 'desktop', 'worker');
  `);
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
    launch: 'resident',
    card: {},
    mail: true,
    notify: true,
    badge: true,
    panel: { html: 'panel.html' },
    subscribe: { topics: ['session', 'turn'] },
    tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object' } }],
    ...(opts.requiresCindyAccount ? { network: { hosts: ['example.invalid'], secrets: [{ key: 'tok', label: 'Tok', source: 'login-email', inject: { header: 'X-Email', format: '{value}' } }] } } : {}),
  }, { 'main.js': '', 'panel.html': '<!doctype html><html><body></body></html>' });
  const installed = await manager.install(archive, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok('ghost' in installed && installed.ghost, JSON.stringify(installed));
  const id = installedGhostStoragePart(installed.ghost);

  let desktopHeld = false;
  const pushes: Array<{ channel: string; payload: unknown }> = [];
  const runtime = await createHostPluginRuntime({
    profileDir: profile,
    ownerId,
    manager,
    log: silentLog,
    maintenance: opts.maintenance,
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
  });
  cleanup.after(() => runtime.close());

  return {
    profile,
    ownerId,
    db,
    dbClient,
    manager,
    runtime,
    id,
    ghost: installed.ghost,
    pushes,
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
