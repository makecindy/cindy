import { test } from 'node:test';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import {
  confirmRemoteSessionDeletion, DeviceLinkClient, DeviceLinkError, PROTOCOL_VERSION, SESSION_DELETE_STATUS_CHANNEL,
  unwrapSessionDeletionInvoke,
} from '@cindy/device-link';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { eq } from 'drizzle-orm';
import { INDEFINITE_SNOOZE_UNTIL } from '@cindy/maker-shared/live-task-priority';
import { randomUUID } from 'node:crypto';
import { createContextOverflowRollover } from '../../../desktop/src/main/maker-ipc/contextOverflowRollover.ts';
import { commitContextRebuildWithPorts } from '../../../desktop/src/main/localDb/contextRebuildPersistence.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { getCurrentDbClientSnapshot, setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { sessions, messages } from '../../../desktop/src/main/localDb/schema.ts';
import { estimateHandoffTokens } from '../../../desktop/src/main/maker-ipc/agentHandoff.ts';
import { setSessionProvider, getSessionProvider, clearSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { createHostSessionUpdate } from './session-update.ts';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '../../../desktop/src/main/localDb/archiveBusyGuard.ts';
import { createHostService } from '../service.mjs';
import { HOST_CONTRACT_CHANNELS } from '@cindy/maker-shared/host-channel-contract';
import { createInputQueue } from './input-queue.mjs';
import { runHostRequest } from './profile-hold.ts';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createEventHub } from '../events.mjs';
import { createHostDeviceLink } from '../device-link.ts';
import { createHostWorktreeLifecycle } from './worktree-lifecycle.ts';
import { readHostSession } from '../session-reads.ts';
import { loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { lockSessionRoute } from './session-route-lock.mjs';
import { createHostSessionMovePorts, createRecentWorkdirsChangedPush } from './session-move.ts';
import { createHostTouchUserSend } from './touch-user-send.ts';
import { setLiveCcSessionBridge } from '../../../desktop/src/main/maker-host/claude-transcript-relocation.ts';
import { listRecentWorkdirs, upsertRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.ts';
import { readSessionContextWindowBudget } from '../../../desktop/src/main/maker-host/session-context-budget-store.js';
import { createSessionContextBudget } from '../../../desktop/src/main/maker-host/sessionContextBudgetCore.ts';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.ts';
import { appliedContextWindowBudgets, pendingSessionContextWindowBudgetReconciles } from '../../../desktop/src/main/maker-ipc/sessionContextWindowBudgetState.js';
import { setModelWithWindowConfirmation } from '../../../desktop/src/renderer/features/cc-agent/lib/modelWindowConfirmation.ts';
import { bindTaskRestoreRetention, createHostTaskRestore } from './task-restore.ts';
import { taskManagementStore } from '../../../desktop/src/main/task-management/store.ts';
import { ARCHIVE_CANDIDATE_SELECT, IDLE_ARCHIVE_GUARD_SQL, taskArchiveKeepReason } from '../../../desktop/src/main/task-management/eligibility.ts';
import { setSessionRouteLockImplementation } from '../../../desktop/src/main/localDb/sessionRouteLock.ts';
import { withSendToSessionLock, withSessionRestartLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { botProfiles, botSessionLinks } from '../../../desktop/src/main/localDb/schema.ts';
import { bindModelGroupSession } from '../../../desktop/src/main/model-groups/sessionBindings.ts';
import { createHostRuntimeSelection } from './runtime-selection.ts';
import { readAcpSessionRuntimeProfiles } from '../../../desktop/src/main/maker-ipc/sessionRuntimeSelectionLanding.ts';
import { Maker, PiByomModelAbsentError, PiByomRouteAbsentError } from '@cindy/maker-core';
import { createMainI18n } from '../../../desktop/src/main/i18n.ts';
import { ColdPiRehydrationError } from '../../../desktop/src/main/maker-ipc/coldPiRehydrationFailure.ts';
import { createCustomProvider, deleteCustomProvider, updateCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.ts';
import { getSessionLastLiveUsage, _resetSessionLastLiveUsageForTests } from '../../../desktop/src/main/maker-ipc/sessionLastLiveUsage.ts';

const WINDOWS = { big: 200_000, small: 100_000, huge: 300_000 };
const model = id => ({ id, efforts: ['low', 'high'], defaultEffort: 'high', supportsFastMode: false });
const VIEWS = ['prov-a', 'prov-b'].map(id => ({ id, connected: true, agents: ['claude-code'], source: 'user',
  routing: { 'claude-code': {} }, models: { 'claude-code': Object.keys(WINDOWS).map(model) } }));
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

async function fixture(t, opts = {}) {
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  t.after(() => { if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile; });
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-session-update-'));
  const profile = path.join(root, 'profile');
  mkdirSync(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-session-update' });
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'owner-session-update',
    isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(database, 'owner-session-update');
  t.after(async () => {
    clearCurrentDbClient(); await database.dispose();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    rmSync(root, { recursive: true, force: true });
  });
  const storage = new OwnerSessionStorage({ db: () => database });
  const live = new Map();
  const events = [];
  const budgets = new Map();
  const taskRestore = createHostTaskRestore({ getOwner: () => database, publish: event => events.push(event) });
  const restoreCalls = [];
  const restoreTaskToActive = (id, options) => { restoreCalls.push(['task list', id]); return taskRestore.restoreTaskToActive(id, options); };
  const maker = {
    getSession: id => live.get(id) ?? null,
    getCapabilities: opts.getCapabilities,
    getSessionMeta: id => live.get(id) ? { id, agentKind: live.get(id).agentKind } : null,
    closeSession: async id => { live.delete(id); },
    listActiveSessions: () => [...live.values()],
  };
  const selection = createHostRuntimeSelection({
    getMaker: () => maker, getMakerIfReady: () => maker,
    modelGroups: opts.modelGroups?.(async id => (await database.drizzle.select().from(sessions).where(eq(sessions.id, id)))[0]),
    publish: event => events.push(event),
    createDbMessage: opts.createDbMessage ?? (async () => {}),
    pendingHandoff: { set() {}, readGeneration: () => 0 },
    listProviderViews: async () => opts.providerViews ?? VIEWS,
    resolveConfiguredContextWindow: (_catalog, _agentKind, _providerId, modelId, budget) => {
      const window = WINDOWS[modelId] ?? null;
      return window !== null && budget ? Math.min(window, budget) : window;
    },
    readStoredSessionContextWindowBudget: async id => budgets.has(id) ? budgets.get(id) : readSessionContextWindowBudget(id),
    contextWindowBudgetChangesEffectiveWindow: ({ modelId, previous, next }) => {
      const window = budget => (WINDOWS[modelId] ?? null) !== null && budget ? Math.min(WINDOWS[modelId], budget) : WINDOWS[modelId] ?? null;
      return window(previous) !== window(next);
    },
    codexProxyAuthInjectionState: () => null,
    inputQueue: { contextRecoveryRollover: () => null, accountSelectionReplay: () => undefined, scheduledQuotaOrigin: opts.scheduledQuotaOrigin ?? (() => undefined),
      sessionDbAgentKind: () => opts.dbAgentKind ?? 'cc', isTurnRunning: () => false,
      isHeldForDesktop: () => false, profileRouteStartupSignal: () => new AbortController().signal, wakeSession() {}, refreshQueuedRoute() {}, cancelUsageLimitWait() {} },
    log: quiet,
  });
  const settling = new Set();
  const closedByExecutor = [];
  const closeGate = { current: null };
  const sessionMove = createHostSessionMovePorts({
    profileDir: profile,
    getMakerIfReady: () => maker,
    isTurnRunning: id => settling.has(id),
    closeRuntime: async id => { closedByExecutor.push(id); await closeGate.current; live.delete(id); },
    publish: event => events.push(event),
  });
  setLiveCcSessionBridge(sessionMove.liveCcSessionBridge);
  t.after(() => setLiveCcSessionBridge(null));
  const update = createHostSessionUpdate({
    isBusyForArchive: opts.isBusyForArchive ?? (id => settling.has(id) || Boolean(live.get(id)?.isTurnRunning())),
    restoreTaskToActive,
    persistSessionFields: (...args) => selection.persistSessionFields(...args),
    publish: event => events.push(event),
    onPinned: opts.onPinned ?? (() => {}),
    setModel: (...args) => selection.setModel(...args),
    move: sessionMove.move,
    ...(opts.onSoftDelete ? { onSoftDelete: opts.onSoftDelete } : {}),
  });
  const task = async (id, { agentKind = 'claude-code', model = 'big', contextTokens = 0, workDir = root } = {}) => {
    await storage.create({ id, title: 'Window fixture', agentKind, model, workDir, providerId: 'prov-a' });
    await database.drizzle.update(sessions).set({ contextTokens }).where(eq(sessions.id, id));
    setSessionProvider(id, 'prov-a');
    t.after(() => clearSessionProvider(id));
  };
  const runtime = (id, { model = 'big', inTurn = false, usage, agentKind = 'claude-code', finalPiWindow } = {}) => {
    const session = { id, agentKind, model, setModelCalls: [],
      isTurnRunning: () => inTurn,
      getUsageSnapshot: () => usage,
      ...(agentKind === 'pi' ? { previewModelSwitch: async () => ({ action: 'hot', windowVerified: false }) } : {}),
      async setModel(next, options) {
        session.setModelCalls.push([next, options]); session.model = next;
        if (finalPiWindow !== undefined) usage = { ...usage, contextWindow: finalPiWindow };
      },
      async setEffort() {} };
    live.set(id, session);
    return session;
  };
  const row = async id => (await database.drizzle.select().from(sessions).where(eq(sessions.id, id)))[0];
  const liveSession = id => live.get(id);
  const closeRuntime = async id => { live.delete(id); };
  return { update, task, runtime, row, events, budgets, database, taskRestore, restoreCalls, selection, liveSession, closeRuntime,
    root, profile, settling, closedByExecutor, closeGate };
}

const intentOf = f => f.events.filter(event => event.type === 'session_changed'
  && Object.hasOwn(event.patch ?? {}, 'agentSwitchIntent')).at(-1)?.patch.agentSwitchIntent;

for (const inTurn of [false, true]) {
  test(`model change ${inTurn ? 'during a turn' : 'while idle'}: a user's pick is an intent until the next send`, { timeout: 30_000 }, async t => {
    const f = await fixture(t);
    const id = `intent-${inTurn ? 'turn' : 'idle'}`;
    await f.task(id, { contextTokens: 95_000 });
    const session = f.runtime(id, { inTurn });
    const answer = await f.update(id, { model: 'small' });
    assert.deepEqual(answer.runtimeSelection, { deferred: true, superseded: false, pendingUntilSend: true });
    assert.equal((await f.row(id)).model, 'big', 'the task row keeps its model');
    assert.deepEqual(session.setModelCalls, [], 'the running Agent keeps its model');
    assert.equal(getSessionProvider(id), 'prov-a', 'the provider registration is unchanged');
    assert.equal(intentOf(f)?.model, 'small', 'the intent is published');
    assert.equal(f.selection.projectIntent(id)?.model, 'small', 'and shown to a reconnecting client');
  });
}

test('model change: picking the current model again replaces the intent with the current route', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('intent-back');
  f.runtime('intent-back');
  await f.update('intent-back', { model: 'small' });
  const back = await f.update('intent-back', { model: 'big' });
  assert.equal(back.runtimeSelection.pendingUntilSend, true);
  assert.equal(intentOf(f)?.model, 'big');
  assert.equal(f.selection.projectIntent('intent-back')?.model, 'big');
  assert.equal((await f.row('intent-back')).model, 'big');
});

test('model change: other fields are written at once, and a provider-only pick is an intent too', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('intent-other');
  f.runtime('intent-other');
  await f.update('intent-other', { title: 'Renamed' });
  assert.equal((await f.row('intent-other')).title, 'Renamed');
  const answer = await f.update('intent-other', { providerId: 'prov-b' });
  assert.equal(answer.runtimeSelection.pendingUntilSend, true);
  assert.equal((await f.row('intent-other')).providerId, 'prov-a', 'the row keeps its provider until the send');
  assert.equal(intentOf(f)?.providerId, 'prov-b');
});

const notFound = { code: 'NOT_FOUND', message: '[NOT_FOUND] Session 不存在' };
test('model change: a task that does not exist is NOT_FOUND, and a runtime left without its row is not changed', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await assert.rejects(f.update('window-missing', { model: 'small' }), notFound);
  await assert.rejects(f.update('window-missing', { title: 'Renamed' }), notFound);
  const orphan = f.runtime('window-orphan');
  await assert.rejects(f.update('window-orphan', { model: 'small' }), notFound);
  assert.deepEqual(orphan.setModelCalls, []);
});

const DEDICATED = [['effort', 'low', /set-effort/], ['fastMode', true, /set-fast-mode/],
  ['permissionMode', 'bypassPermissions', /set-permission-mode/], ['planModeEnabled', true, /set-plan-mode/]];
const sessionPatchEvents = (f, id) => f.events.filter(event => event.type === 'session_changed' && event.sessionId === id);
function recordingRuntime(f, id) {
  const session = f.runtime(id);
  session.calls = [];
  for (const name of ['setEffort', 'setFastMode', 'setPermissionMode', 'setPlanMode']) {
    session[name] = async value => { session.calls.push([name, value]); };
  }
  return session;
}

for (const during of [true, false]) {
  test(`task changes that waited for the task lock ${during ? 'into' : 'across'} a hold are refused, and new ones are saved`, { timeout: 30_000 }, async t => {
    const f = await fixture(t, { providerViews: [...VIEWS, { ...VIEWS[0], id: 'prov-codex', agents: ['codex'],
      routing: { codex: {} }, models: { codex: [model('gpt-x')] } }] });
    const queue = createInputQueue({ getMaker: () => null, hub: { publish() {} } });
    t.after(() => queue.dispose());
    const deleted = [];
    const changes = {
      title: id => f.update(id, { title: 'waited' }),
      pin: id => f.update(id, { pinnedAt: new Date().toISOString() }),
      archive: id => f.update(id, { status: 'archived' }),
      fast: id => f.selection.setFastMode(id, true),
      scheduled: id => f.selection.setEffort(id, 'low'),
      agent: id => f.selection.switchAgent({ sessionId: id, targetAgentKind: 'codex', model: 'gpt-x', providerId: 'prov-codex' }),
      delete: lockSessionRoute(async id => { deleted.push(id); }),
    };
    for (const id of Object.keys(changes)) await f.task(id);
    await f.database.drizzle.update(sessions).set({ scheduledModelBaseline: JSON.stringify({ scopeId: 'schedule', agentKind: 'claude-code',
      model: 'big', providerId: 'prov-a', effort: 'high', fastMode: false }) }).where(eq(sessions.id, 'scheduled'));
    const before = Object.fromEntries(await Promise.all(Object.keys(changes).map(async id => [id, await f.row(id)])));
    const unlock = Promise.withResolvers();
    const locks = Object.keys(changes).map(id => withSendToSessionLock(id, () => unlock.promise));
    const waiting = Promise.allSettled(Object.entries(changes).map(([id, change]) => runHostRequest(() => change(id))));
    queue.holdForDesktop('desktop owns the profile');
    if (!during) assert.equal(await queue.releaseDesktopHold(), true);
    unlock.resolve();
    await Promise.all(locks);
    assert.deepEqual((await waiting).map(result => result.reason?.reason), Object.keys(changes).map(() => 'HOST_REQUEST_INTERRUPTED'));
    for (const id of Object.keys(changes)) assert.deepEqual(await f.row(id), before[id], id);
    assert.deepEqual([deleted, f.selection.projectIntent('agent') ?? null], [[], null]);

    if (during) assert.equal(await queue.releaseDesktopHold(), true);
    for (const [id, change] of Object.entries(changes)) await runHostRequest(() => change(id));
    const after = Object.fromEntries(await Promise.all(Object.keys(changes).map(async id => [id, await f.row(id)])));
    assert.deepEqual([after.title.title, after.archive.status, after.fast.fastMode, after.pin.pinnedAt !== null, deleted],
      ['waited', 'archived', true, true, ['delete']]);
    assert.deepEqual([JSON.parse(after.scheduled.scheduledModelBaseline).effort, f.selection.projectIntent('agent')?.model], ['low', 'gpt-x']);
  });
}

test('runtime settings: /sessions/update refuses each one, naming its entry, and changes nothing', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('old-path');
  const session = recordingRuntime(f, 'old-path');
  const before = await f.row('old-path');
  for (const [field, value, entry] of DEDICATED) {
    await assert.rejects(f.update('old-path', { [field]: value }), error =>
      error.code === 'UNSUPPORTED_CAPABILITY' && entry.test(error.message) && error.message.includes(field), field);
  }
  assert.deepEqual(session.calls, [], 'the running Agent is not touched');
  assert.deepEqual(await f.row('old-path'), before, 'the task row is not written');
  assert.deepEqual(sessionPatchEvents(f, 'old-path'), []);
});

test('runtime settings: with a user\'s pick pending, an effort through /sessions/update is refused and the pick keeps its effort', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('old-path-pending');
  const session = recordingRuntime(f, 'old-path-pending');
  await f.update('old-path-pending', { model: 'small' });
  const intent = f.selection.projectIntent('old-path-pending');
  await assert.rejects(f.update('old-path-pending', { effort: 'low' }), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(f.selection.projectIntent('old-path-pending'), intent);
  assert.equal(intent.model, 'small');
  assert.deepEqual(session.calls, []);
  assert.equal((await f.row('old-path-pending')).effort, 'high');
});

test('/sessions/update: an engine switch or an unknown field is INVALID_PARAMS naming the fields', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('old-path-unknown');
  const before = await f.row('old-path-unknown');
  await assert.rejects(f.update('old-path-unknown', { agentKind: 'codex' }), error =>
    error.code === 'INVALID_PARAMS' && /agentKind/.test(error.message));
  await assert.rejects(f.update('old-path-unknown', { title: 'Renamed', workingDir: '/tmp', colour: 'red' }), error =>
    error.code === 'INVALID_PARAMS' && /: colour$/.test(error.message));
  assert.deepEqual(await f.row('old-path-unknown'), before);
  assert.deepEqual(sessionPatchEvents(f, 'old-path-unknown'), []);
});

test('/sessions/update: a mixed patch is refused whole, before any read or model pick', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('old-path-mixed');
  const session = recordingRuntime(f, 'old-path-mixed');
  const before = await f.row('old-path-mixed');
  await assert.rejects(f.update('old-path-mixed', { title: 'Renamed', permissionMode: 'bypassPermissions' }),
    { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(f.update('old-path-mixed', { model: 'small', effort: 'low' }), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(await f.row('old-path-mixed'), before, 'the title is not written');
  assert.equal(f.selection.projectIntent('old-path-mixed'), null, 'no model pick is registered');
  assert.equal(intentOf(f), undefined);
  assert.deepEqual(session.calls, []);
  assert.deepEqual(sessionPatchEvents(f, 'old-path-mixed'), []);
  await assert.rejects(f.update('old-path-missing', { model: 'small', effort: 'low' }), { code: 'UNSUPPORTED_CAPABILITY' });
});

for (const inTurn of [false, true]) {
  test(`model change: the Claude subscription switch answers 'pending' on the Host ${inTurn ? 'during a turn' : 'while idle'}, so the renderer writes no route`, { timeout: 30_000 }, async t => {
    const f = await fixture(t);
    await f.task('subscription-switch');
    f.runtime('subscription-switch', { inTurn });
    const answer = await setModelWithWindowConfirmation({
      invoke: () => f.selection.setModel('subscription-switch', 'big', 'prov-b', undefined, undefined),
      confirm: async () => { throw new Error('no window confirmation for a pick'); },
    });
    assert.equal(answer, 'pending');
    assert.equal(f.selection.projectIntent('subscription-switch')?.providerId, 'prov-b');
    assert.equal((await f.row('subscription-switch')).providerId, 'prov-a', 'the row keeps its route until the send');
  });
}

const budgetEvents = (f, id) => f.events.filter(event => event.type === 'session_changed' && event.sessionId === id);

test('window budget: /sessions/update keeps it in the preference file and broadcasts it, writing no row', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('budget-set');
  const before = await f.row('budget-set');
  const answer = await f.update('budget-set', { contextWindowBudget: 100_000 });
  assert.equal(answer.id, 'budget-set');
  assert.equal(readSessionContextWindowBudget('budget-set'), 100_000);
  assert.deepEqual(await f.row('budget-set'), before, 'the row is not written (no updatedAt bump)');
  assert.deepEqual(budgetEvents(f, 'budget-set').map(event => event.patch), [{ contextWindowBudget: 100_000 }]);
  await f.update('budget-set', { contextWindowBudget: null });
  assert.equal(readSessionContextWindowBudget('budget-set'), null);
  assert.deepEqual(budgetEvents(f, 'budget-set').map(event => event.patch).at(-1), { contextWindowBudget: null });
});

test('window budget: an idle live runtime is rebuilt for a budget that changes its window', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('budget-live');
  const live = f.runtime('budget-live');
  t.after(() => { appliedContextWindowBudgets.delete('budget-live'); pendingSessionContextWindowBudgetReconciles.delete('budget-live'); });
  await withSendToSessionLock('budget-live', () => f.update('budget-live', { contextWindowBudget: 100_000 }));
  assert.equal(f.selection.pendingSwitches.get('budget-live'), undefined);
  assert.notEqual(f.liveSession('budget-live'), live, 'the runtime is closed for its rebuild');
  assert.equal(appliedContextWindowBudgets.get('budget-live'), 100_000);
});

test('window budget: an out-of-range value is INVALID_PARAMS with the desktop\'s text, and nothing changes', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('budget-range');
  const before = await f.row('budget-range');
  for (const value of [999, 100_000_001, 300_000.5, '300000']) {
    await assert.rejects(f.update('budget-range', { contextWindowBudget: value }), error =>
      error.code === 'INVALID_PARAMS' && error.message ===
        '[INVALID_PARAMS] contextWindowBudget must be null or an integer within [1000, 100000000]', String(value));
  }
  assert.equal(readSessionContextWindowBudget('budget-range'), null);
  assert.deepEqual(await f.row('budget-range'), before);
  assert.deepEqual(budgetEvents(f, 'budget-range'), []);
});

test('window budget: a task that does not exist is NOT_FOUND and its preference is not written', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await assert.rejects(f.update('budget-missing', { contextWindowBudget: 300_000 }), notFound);
  assert.equal(readSessionContextWindowBudget('budget-missing'), null);
  assert.deepEqual(budgetEvents(f, 'budget-missing'), []);
});

test('window budget: an unreadable preference file fails a budget-only update and spares the title of a mixed one', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('budget-unreadable');
  const prefs = ownerScopedPath('session-context-budget-prefs.json');
  mkdirSync(path.dirname(prefs), { recursive: true });
  writeFileSync(prefs, '{ not json');
  await assert.rejects(f.update('budget-unreadable', { contextWindowBudget: 300_000 }), /unreadable|parse|JSON/i);
  assert.deepEqual(budgetEvents(f, 'budget-unreadable'), [], 'nothing is broadcast for a budget that was not saved');
  await f.update('budget-unreadable', { title: 'Renamed', contextWindowBudget: 300_000 });
  assert.equal((await f.row('budget-unreadable')).title, 'Renamed');
  assert.deepEqual(budgetEvents(f, 'budget-unreadable').map(event => event.patch), [{ title: 'Renamed' }],
    'the title is broadcast, the unsaved budget is not');
});

test('window budget: with a restart waiting on the task, the budget is saved without an error and the next start reads it', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('budget-restart');
  f.runtime('budget-restart');
  t.after(() => { appliedContextWindowBudgets.delete('budget-restart'); pendingSessionContextWindowBudgetReconciles.delete('budget-restart'); });
  let restart;
  await f.update('budget-restart', { contextWindowBudget: 100_000 }, undefined, () => {
    restart = withSessionRestartLock('budget-restart', async () => { await f.closeRuntime('budget-restart'); });
  });
  await restart;
  assert.equal(readSessionContextWindowBudget('budget-restart'), 100_000, 'the budget is saved');
  assert.equal(appliedContextWindowBudgets.has('budget-restart'), false, 'not recorded as applied to the old runtime');
  const budget = createSessionContextBudget({ resolveContextProviderId: () => null, readSessionContextWindowBudget, logger: quiet });
  assert.equal(await budget.readStoredSessionContextWindowBudget('budget-restart'), 100_000);
});

async function archivedTask(f, id, { status = 'archived', source, lane } = {}) {
  await f.task(id);
  await f.database.drizzle.update(sessions).set({ status, ...(source ? { source } : {}), updatedAt: 1 })
    .where(eq(sessions.id, id));
  if (lane) {
    await f.database.drizzle.insert(botProfiles).values({ id: `bot-${id}`, displayName: 'Teammate', createdAt: 1, updatedAt: 1 });
    await f.database.drizzle.insert(botSessionLinks).values({ id: `link-${id}`, botId: `bot-${id}`, sessionId: id, role: lane, createdAt: 1 });
  }
}
const linkOf = async (f, id) => (await f.database.drizzle.select().from(botSessionLinks).where(eq(botSessionLinks.sessionId, id)))[0];

test('restore: the task list and a send make an archived task active through the same transaction', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await archivedTask(f, 'restore-list');
  await archivedTask(f, 'restore-send');
  const updated = await f.update('restore-list', { status: 'active', title: 'Back' });
  assert.equal(updated.status, 'active');
  assert.equal(updated.title, 'Back');
  await f.taskRestore.restoreArchivedSessionForSend('restore-send');
  for (const id of ['restore-list', 'restore-send']) {
    const row = await f.row(id);
    assert.equal(row.status, 'active');
    assert.ok(row.updatedAt > 1, 'the transaction stamps updated_at');
  }
  assert.deepEqual(f.events.map(e => [e.sessionId, e.patch]), [
    ['restore-list', { status: 'active', title: 'Back', archivedAt: null, snoozedUntil: null, snoozedAt: null, lastTurnInboxPolicy: null }],
    ['restore-send', { status: 'active', archivedAt: null, snoozedUntil: null, snoozedAt: null, lastTurnInboxPolicy: null }],
  ]);
  assert.deepEqual(f.restoreCalls, [['task list', 'restore-list']]);
  await f.taskRestore.restoreArchivedSessionForSend('restore-send');
  assert.equal(f.events.length, 2);
});

test('restore: clearing a silent turn policy is announced to clients', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await archivedTask(f, 'restore-silent');
  await f.database.drizzle.update(sessions).set({ lastTurnInboxPolicy: 'silent' }).where(eq(sessions.id, 'restore-silent'));
  await f.update('restore-silent', { status: 'active' });
  assert.equal((await f.row('restore-silent')).lastTurnInboxPolicy, null);
  assert.deepEqual(f.events.filter(e => e.type === 'session_changed' && e.sessionId === 'restore-silent').map(e => e.patch),
    [{ status: 'active', archivedAt: null, snoozedUntil: null, snoozedAt: null, lastTurnInboxPolicy: null }]);

  await archivedTask(f, 'restore-send-silent');
  await f.database.drizzle.update(sessions).set({ lastTurnInboxPolicy: 'silent' }).where(eq(sessions.id, 'restore-send-silent'));
  f.events.length = 0;
  await f.taskRestore.restoreArchivedSessionForSend('restore-send-silent');
  assert.equal((await f.row('restore-send-silent')).lastTurnInboxPolicy, null);
  assert.deepEqual(f.events.filter(e => e.type === 'session_changed' && e.sessionId === 'restore-send-silent').map(e => e.patch),
    [{ status: 'active', snoozedUntil: null, snoozedAt: null, archivedAt: null, lastTurnInboxPolicy: null }]);
});

test('restore: both routes record the restore, so later idle archiving keeps the task', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  t.after(bindTaskRestoreRetention());
  await archivedTask(f, 'restore-kept-list');
  await archivedTask(f, 'restore-kept-send');
  await f.update('restore-kept-list', { status: 'active' });
  await f.taskRestore.restoreArchivedSessionForSend('restore-kept-send');
  const restoredAt = taskManagementStore.restoredAt();
  const idle = { ready: true, viewed: new Set(), drafts: new Set(), remoteUnknown: false };
  for (const id of ['restore-kept-list', 'restore-kept-send']) {
    assert.ok(restoredAt[id] > Date.now() - 60_000, `${id} has its restore time`);
    await f.database.drizzle.update(sessions).set({ lastActivityAt: 1, userSendAt: null, updatedAt: 1 })
      .where(eq(sessions.id, id));
    const row = await f.database.queryOne(`${ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`, [id]);
    const decide = at => taskArchiveKeepReason(row, { now: Date.now(), days: 7, restoredAt: at, protection: idle, busy: false });
    assert.equal(decide(restoredAt[id]), 'restored');
    assert.equal(decide(undefined), null, 'the same row without the record is archived');
  }
});

test('restore: an update whose write authority ends before the status write leaves the task archived', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('restore-revoked');
  await f.database.drizzle.update(sessions).set({ status: 'archived' }).where(eq(sessions.id, 'restore-revoked'));
  let checks = 0;
  const revoked = Object.assign(new Error('revoked'), { code: 'PERMISSION_DENIED' });
  const assertAllowed = limit => () => { if (++checks > limit) throw revoked; };
  await f.update('restore-revoked', { status: 'active' }, undefined, assertAllowed(Infinity));
  const full = checks;
  for (let limit = 0; limit < full; limit += 1) {
    await f.database.drizzle.update(sessions).set({ status: 'archived' }).where(eq(sessions.id, 'restore-revoked'));
    checks = 0;
    await assert.rejects(f.update('restore-revoked', { status: 'active' }, undefined, assertAllowed(limit)), { code: 'PERMISSION_DENIED' });
    assert.equal((await f.row('restore-revoked')).status, 'archived', `after ${limit} of ${full} checks`);
  }
  const before = f.restoreCalls.length;
  await assert.rejects(f.update('restore-revoked', { status: 'active' }, undefined, () => {
    if (f.restoreCalls.length > before) throw revoked;
  }), { code: 'PERMISSION_DENIED' });
  assert.equal((await f.row('restore-revoked')).status, 'archived', 'authority lost once the restore itself has begun');
});

test('restore: a deleted task stays deleted on both routes', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await archivedTask(f, 'restore-deleted', { status: 'deleted' });
  await assert.rejects(f.update('restore-deleted', { status: 'active' }), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(f.taskRestore.restoreArchivedSessionForSend('restore-deleted'), { code: 'NOT_FOUND' });
  assert.equal((await f.row('restore-deleted')).status, 'deleted');
});

test('restore: a teammate\'s own task is refused, a group lane is restored and detached', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await archivedTask(f, 'restore-teammate', { source: 'bot', lane: 'canonical' });
  await assert.rejects(f.update('restore-teammate', { status: 'active' }), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(f.taskRestore.restoreArchivedSessionForSend('restore-teammate'), { code: 'PRECONDITION_FAILED' });
  assert.equal((await f.row('restore-teammate')).status, 'archived');

  for (const [id, route] of [['restore-group-list', 'list'], ['restore-group-send', 'send']]) {
    await archivedTask(f, id, { source: 'bot', lane: 'group' });
    if (route === 'list') await f.update(id, { status: 'active' });
    else await f.taskRestore.restoreArchivedSessionForSend(id);
    assert.equal((await f.row(id)).status, 'active');
    assert.ok((await linkOf(f, id)).archivedAt > 0, 'restored history is never the live group receiver again');
  }
});

test('restore: a send holding the task lock restores re-entrantly, and a restore outside it waits for the lock', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  setSessionRouteLockImplementation(withSendToSessionLock);
  t.after(() => setSessionRouteLockImplementation(null));
  await archivedTask(f, 'restore-locked');
  await withSendToSessionLock('restore-locked', () => f.taskRestore.restoreArchivedSessionForSend('restore-locked'));
  assert.equal((await f.row('restore-locked')).status, 'active');

  await f.database.drizzle.update(sessions).set({ status: 'archived' }).where(eq(sessions.id, 'restore-locked'));
  let release;
  const held = withSendToSessionLock('restore-locked', () => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  let restored = false;
  const restoring = f.taskRestore.restoreArchivedSessionForSend('restore-locked').then(() => { restored = true; });
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(restored, false, 'waits while another holder has the task lock');
  assert.equal((await f.row('restore-locked')).status, 'archived');
  release();
  await held;
  await restoring;
  assert.equal((await f.row('restore-locked')).status, 'active');
});

const closeAgent = handles => ({
  capabilities: Object.fromEntries(['switchModel', 'effort', 'setPermissionModeMidSession', 'rewind', 'memory']
    .map(key => [key, { supported: false, reason: 'not-implemented' }]).concat([['permissionModes', []]])),
  startSession: async opts => {
    let usage = { tokenUsage: 0, contextTokens: 80_000, contextWindow: 200_000, costUsd: 0 };
    let closing = false;
    const handle = { id: `native-${handles.length}`, agentKind: 'claude-code', model: opts.model, closedReads: 0,
      send: async () => {}, steer: async () => {}, abort: async () => {},
      close: async () => { closing = true; setImmediate(() => { usage = undefined; }); },
      events: async function* () { await new Promise(() => {}); },
      getUsageSnapshot: () => { if (closing) handle.closedReads += 1; return usage; },
      setInteractionResolver: () => {} };
    handles.push(handle);
    return handle;
  },
  dispose: async () => {},
});
function closeFixture(t) {
  _resetSessionLastLiveUsageForTests();
  const rows = new Map();
  const storage = {
    create: async meta => { const row = { ...meta, createdAt: Date.now(), updatedAt: Date.now() }; rows.set(row.id, row); return row; },
    get: async id => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id, patch) => { const next = { ...rows.get(id), ...patch, updatedAt: Date.now() }; rows.set(id, next); return next; },
    compareAndClearSdkSessionId: async () => false,
    delete: async id => { rows.delete(id); },
  };
  const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silent; } };
  const handles = [];
  const maker = new Maker({ agents: { 'claude-code': closeAgent(handles) }, storage, logger: silent });
  const selection = createHostRuntimeSelection({
    getMaker: () => maker, getMakerIfReady: () => maker, publish: () => {}, createDbMessage: async () => {},
    pendingHandoff: { set() {}, readGeneration: () => 0 }, listProviderViews: async () => VIEWS,
    resolveConfiguredContextWindow: () => null, readStoredSessionContextWindowBudget: () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    inputQueue: { contextRecoveryRollover: () => null, accountSelectionReplay: () => undefined, scheduledQuotaOrigin: () => undefined, sessionDbAgentKind: () => 'cc', isTurnRunning: () => false,
      isHeldForDesktop: () => false, profileRouteStartupSignal: () => new AbortController().signal, wakeSession() {}, refreshQueuedRoute() {}, cancelUsageLimitWait() {} },
    log: quiet,
  });
  const { attachMaker } = selection;
  const off = attachMaker(maker);
  t.after(async () => { off(); await maker.shutdown(); _resetSessionLastLiveUsageForTests(); });
  const runtimes = [];
  const start = async id => {
    const session = await maker.createSession({ id, agentKind: 'claude-code', model: 'big', providerId: 'prov-a', workingDir: os.tmpdir() });
    runtimes.push([id, handles.at(-1)]);
    return session;
  };
  const seen = () => runtimes.flatMap(([id, handle]) => Array(handle.closedReads).fill(id));
  const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  const remembered = id => {
    const usage = getSessionLastLiveUsage(id);
    return usage && { contextTokens: usage.contextTokens, contextWindow: usage.contextWindow };
  };
  return { maker, start, seen, settle, remembered, off };
}

const CLOSE_PATHS = [
  ['idle release', (maker, id) => maker.closeSession(id)],
  ['idle release of the current runtime', (maker, id, session) => maker.closeSessionIfCurrent(session, 'runtime-refresh')],
  ['engine switch', (maker, id) => maker.closeSession(id, 'agent-switch')],
  ['rebuild', (maker, id) => maker.closeSession(id, 'runtime-refresh')],
  ['delete', (maker, id) => maker.closeSession(id)],
  ['shutdown', (maker, id) => maker.shutdown()],
];
for (const [name, close] of CLOSE_PATHS) {
  test(`close convergence: ${name} is seen once, with the usage the runtime had at its close`, { timeout: 30_000 }, async t => {
    const f = closeFixture(t);
    const session = await f.start(`close-${name}`);
    await close(f.maker, session.id, session);
    await f.settle();
    assert.deepEqual(f.seen(), [session.id]);
    assert.deepEqual(f.remembered(session.id), { contextTokens: 80_000, contextWindow: 200_000 });
    assert.equal(session.getUsageSnapshot(), undefined, 'the fixture runtime has dropped its usage since');
  });
}

test('close convergence: a runtime closed twice, or closed and then shut down, is seen once; the task\'s next runtime once more', { timeout: 30_000 }, async t => {
  const f = closeFixture(t);
  const first = await f.start('close-twice');
  await Promise.all([f.maker.closeSession(first.id), f.maker.closeSession(first.id)]);
  await f.settle();
  assert.deepEqual(f.seen(), ['close-twice']);
  const next = await f.start('close-twice');
  assert.notEqual(next, first);
  const other = await f.start('close-then-shutdown');
  await f.maker.closeSession(other.id);
  await f.maker.shutdown();
  await f.settle();
  assert.deepEqual(f.seen().sort(), ['close-then-shutdown', 'close-twice', 'close-twice']);
});

test('close convergence: after the owner runtime unsubscribes, a close is not seen', { timeout: 30_000 }, async t => {
  const f = closeFixture(t);
  const session = await f.start('close-after-off');
  f.off();
  await f.maker.closeSession(session.id);
  await f.settle();
  assert.deepEqual(f.seen(), []);
  assert.equal(f.remembered(session.id), undefined);
});

test('model change: a non-scheduled task on another computer is refused as remote execution, with nothing changed', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('on-device');
  await f.database.drizzle.update(sessions).set({ agentDeviceId: 'other-computer' }).where(eq(sessions.id, 'on-device'));
  await assert.rejects(f.update('on-device', { model: 'small' }), error =>
    error.code === 'UNSUPPORTED_CAPABILITY' && /remote execution/.test(error.message));
  assert.equal((await f.row('on-device')).model, 'big');
  assert.equal(intentOf(f), undefined);
});

test('deleted custom provider: Node Host recovers explicit user switch on cold Pi with real SQLite customProviders table', { timeout: 30_000 }, async t => {
  const oldProviderId = 'host-deleted-conn';
  const nextProviderId = 'host-healthy-conn';
  const providerViews = [{
    id: nextProviderId,
    name: 'Healthy Host Provider',
    source: 'user',
    connected: true,
    agents: ['pi'],
    routing: { pi: {} },
    models: {
      pi: [{
        id: 'small',
        name: 'Small Pi',
        contextWindow: 100_000,
        contextWindowVerified: true,
        efforts: [],
        defaultEffort: null,
        piApi: 'openai-responses',
      }],
    },
  }];
  const f = await fixture(t, { providerViews });
  await createCustomProvider({
    id: oldProviderId,
    name: 'Old Host Provider',
    runtimes: { pi: { baseUrl: 'https://old.example.invalid/v1', models: [{ id: 'big', name: 'Big' }] } },
  });
  await createCustomProvider({
    id: nextProviderId,
    name: 'Healthy Host Provider',
    runtimes: { pi: { baseUrl: 'https://new.example.invalid/v1', models: [{ id: 'small', name: 'Small', contextWindow: 100_000 }] } },
  });
  await deleteCustomProvider(oldProviderId);

  const id = 'host-pi-deleted-conn';
  await f.task(id, { agentKind: 'pi', model: 'big', contextTokens: 0 });
  await f.database.drizzle.update(sessions).set({
    providerId: oldProviderId,
    sdkSessionId: 'pi-native-1',
    contextTokens: 0,
    contextWindow: 200_000,
    lastTurnEndedAt: Date.now(),
  }).where(eq(sessions.id, id));
  setSessionProvider(id, oldProviderId);

  const handoffs = [];
  let rehydrateCalls = 0;
  const rollover = createContextOverflowRollover({
    getSessionRow: async sid => f.row(sid),
    listMessages: async () => [{ role: 'user', content: 'Resume task on host', clientId: 'u1', createdAt: 1 }],
    findLatestRebuildMeta: async () => null,
    getLiveSession: () => undefined,
    rehydrateColdPiRuntimeForWindowVerification: async sid => {
      rehydrateCalls += 1;
      throw new ColdPiRehydrationError('bootstrap-failed', `session ${sid} bootstrap failed`, {
        cause: new PiByomRouteAbsentError(oldProviderId, 'route absent'),
      });
    },
    closeSession: async () => {},
    drainPersistQueue: async () => {},
    commitRebuild: async (sid, handoff) => {
      handoffs.push(handoff);
      await f.database.drizzle.update(sessions).set({ sdkSessionId: null, contextTokens: 0 }).where(eq(sessions.id, sid));
    },
    setPendingHandoff: () => {},
    replayUserMessage: async () => ({ accepted: true }),
    withCloseSuppressed: async (_sid, fn) => fn(),
    log: quiet,
  });

  const published = [];
  const selection = createHostRuntimeSelection({
    getMaker: () => ({
      getSession: () => undefined,
      getSessionMeta: async () => ({ id, agentKind: 'pi', model: 'big' }),
      closeSession: async () => {},
      listActiveSessions: () => [],
    }),
    getMakerIfReady: () => ({ getSession: () => undefined }),
    publish: event => published.push(event),
    createDbMessage: async () => {},
    pendingHandoff: { set() {}, readGeneration: () => 0 },
    listProviderViews: async () => providerViews,
    resolveConfiguredContextWindow: (_catalog, _agentKind, pid, modelId) =>
      pid === nextProviderId && modelId === 'small' ? 100_000 : null,
    readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    inputQueue: {
      contextRecoveryRollover: () => rollover,
      accountSelectionReplay: () => undefined, scheduledQuotaOrigin: () => undefined,
      sessionDbAgentKind: () => 'pi',
      isTurnRunning: () => false,
      isHeldForDesktop: () => false,
      profileRouteStartupSignal: () => new AbortController().signal,
      wakeSession() {},
      refreshQueuedRoute() {},
      cancelUsageLimitWait() {},
      startPorts: () => ({
        buildCreateOptsWithStderr: opts => opts,
        checkWorkDirExists: async () => true,
        synthesizeOrcaVendorOptionsFromDb: async () => {},
        readSessionExtraDirsFromDb: async () => [],
        bootstrapSession: async () => {
          rehydrateCalls += 1;
          throw new PiByomRouteAbsentError(oldProviderId, 'route absent');
        },
      }),
    },
    log: quiet,
  });

  const staged = await selection.setModel(id, 'small', nextProviderId, undefined, undefined);
  assert.equal(staged.pendingUntilSend, true);
  await selection.applyPendingAgentSwitch(id, { bootstrapAfterSwitch: false });
  assert.equal(rehydrateCalls, 1);
  assert.equal(handoffs.length, 1);
  assert.match(handoffs[0], /Resume task on host/);
  const updated = await f.row(id);
  assert.equal(updated.providerId, nextProviderId);
  assert.equal(updated.model, 'small');
  assert.equal(updated.sdkSessionId, null);
  assert.ok(published.some(event =>
    event.type === 'session_changed' && event.sessionId === id &&
    event.patch?.contextTokens === 0 && event.patch?.contextWindow === 100_000));

  const storedId = 'host-still-stored-conn';
  await createCustomProvider({
    id: storedId,
    name: 'Still Stored Provider',
    runtimes: { pi: { baseUrl: 'https://stored.example.invalid/v1', models: [{ id: 'big', name: 'Big' }] } },
  });
  const blockedId = 'host-pi-stored-conn';
  await f.task(blockedId, { agentKind: 'pi', model: 'big', contextTokens: 0 });
  await f.database.drizzle.update(sessions).set({
    providerId: storedId,
    sdkSessionId: 'pi-native-2',
    contextTokens: 0,
    contextWindow: 200_000,
    lastTurnEndedAt: Date.now(),
  }).where(eq(sessions.id, blockedId));
  setSessionProvider(blockedId, storedId);
  await selection.setModel(blockedId, 'small', nextProviderId, undefined, undefined);
  await assert.rejects(
    selection.applyPendingAgentSwitch(blockedId, { bootstrapAfterSwitch: false }),
    error => error.code === 'MODEL_CONTEXT_USAGE_UNKNOWN',
  );
  assert.equal((await f.row(blockedId)).providerId, storedId);
});

test('renamed model on active custom provider: Node Host recovers explicit same-provider switch on cold Pi with real SQLite customProviders table', { timeout: 30_000 }, async t => {
  const providerId = 'host-renamed-model-conn';
  const oldModel = 'deepseek-v4.1-flash-1214';
  const newModel = '百炼-deepseek-v4.1-flash-1214';
  const providerViews = [{
    id: providerId,
    name: 'Host Renamed Model Provider',
    source: 'user',
    connected: true,
    agents: ['pi'],
    routing: { pi: {} },
    models: {
      pi: [{
        id: newModel,
        name: newModel,
        contextWindow: 128_000,
        contextWindowVerified: true,
        efforts: [],
        defaultEffort: null,
        piApi: 'openai-completions',
      }],
    },
  }];
  const f = await fixture(t, { providerViews });
  await createCustomProvider({
    id: providerId,
    name: 'Host Renamed Model Provider',
    runtimes: {
      pi: {
        baseUrl: 'https://renamed.example.invalid/v1',
        models: [{ id: oldModel, name: oldModel, contextWindow: 200_000 }],
      },
    },
  });
  await updateCustomProvider(providerId, {
    id: providerId,
    name: 'Host Renamed Model Provider',
    runtimes: {
      pi: {
        baseUrl: 'https://renamed.example.invalid/v1',
        models: [{ id: newModel, name: newModel, contextWindow: 128_000 }],
      },
    },
  });

  const id = 'host-pi-renamed-model';
  await f.task(id, { agentKind: 'pi', model: oldModel, contextTokens: 0 });
  await f.database.drizzle.update(sessions).set({
    providerId,
    sdkSessionId: 'pi-native-renamed-1',
    contextTokens: 0,
    contextWindow: 200_000,
    lastTurnEndedAt: Date.now(),
  }).where(eq(sessions.id, id));
  setSessionProvider(id, providerId);

  const handoffs = [];
  let rehydrateCalls = 0;
  const rollover = createContextOverflowRollover({
    getSessionRow: async sid => f.row(sid),
    listMessages: async () => [{ role: 'user', content: 'Resume renamed model task on host', clientId: 'u1', createdAt: 1 }],
    findLatestRebuildMeta: async () => null,
    getLiveSession: () => undefined,
    rehydrateColdPiRuntimeForWindowVerification: async sid => {
      rehydrateCalls += 1;
      throw new ColdPiRehydrationError('bootstrap-failed', `session ${sid} bootstrap failed`, {
        cause: new PiByomModelAbsentError(providerId, oldModel, 'model absent'),
      });
    },
    closeSession: async () => {},
    drainPersistQueue: async () => {},
    commitRebuild: async (sid, handoff) => {
      handoffs.push(handoff);
      await f.database.drizzle.update(sessions).set({ sdkSessionId: null, contextTokens: 0 }).where(eq(sessions.id, sid));
    },
    setPendingHandoff: () => {},
    replayUserMessage: async () => ({ accepted: true }),
    withCloseSuppressed: async (_sid, fn) => fn(),
    log: quiet,
  });

  const published = [];
  const selection = createHostRuntimeSelection({
    getMaker: () => ({
      getSession: () => undefined,
      getSessionMeta: async () => ({ id, agentKind: 'pi', model: oldModel }),
      closeSession: async () => {},
      listActiveSessions: () => [],
    }),
    getMakerIfReady: () => ({ getSession: () => undefined }),
    publish: event => published.push(event),
    createDbMessage: async () => {},
    pendingHandoff: { set() {}, readGeneration: () => 0 },
    listProviderViews: async () => providerViews,
    resolveConfiguredContextWindow: (_catalog, _agentKind, pid, modelId) =>
      pid === providerId && modelId === newModel ? 128_000 : null,
    readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    inputQueue: {
      contextRecoveryRollover: () => rollover,
      accountSelectionReplay: () => undefined, scheduledQuotaOrigin: () => undefined,
      sessionDbAgentKind: () => 'pi',
      isTurnRunning: () => false,
      isHeldForDesktop: () => false,
      profileRouteStartupSignal: () => new AbortController().signal,
      wakeSession() {},
      refreshQueuedRoute() {},
      cancelUsageLimitWait() {},
      startPorts: () => ({
        buildCreateOptsWithStderr: opts => opts,
        checkWorkDirExists: async () => true,
        synthesizeOrcaVendorOptionsFromDb: async () => {},
        readSessionExtraDirsFromDb: async () => [],
        bootstrapSession: async () => {
          rehydrateCalls += 1;
          throw new PiByomModelAbsentError(providerId, oldModel, 'model absent');
        },
      }),
    },
    log: quiet,
  });

  const staged = await selection.setModel(id, newModel, providerId, undefined, undefined);
  assert.equal(staged.pendingUntilSend, true);
  await selection.applyPendingAgentSwitch(id, { bootstrapAfterSwitch: false });
  assert.equal(rehydrateCalls, 1);
  assert.equal(handoffs.length, 1);
  assert.match(handoffs[0], /Resume renamed model task on host/);
  const updated = await f.row(id);
  assert.equal(updated.providerId, providerId);
  assert.equal(updated.model, newModel);
  assert.equal(updated.sdkSessionId, null);
  assert.ok(published.some(event =>
    event.type === 'session_changed' && event.sessionId === id &&
    event.patch?.contextTokens === 0 && event.patch?.contextWindow === 128_000));

  await updateCustomProvider(providerId, {
    id: providerId,
    name: 'Host Renamed Model Provider',
    runtimes: {
      pi: {
        baseUrl: 'https://renamed.example.invalid/v1',
        models: [
          { id: oldModel, name: oldModel, contextWindow: 200_000 },
          { id: newModel, name: newModel, contextWindow: 128_000 },
        ],
      },
    },
  });
  const blockedId = 'host-pi-renamed-model-still-stored';
  await f.task(blockedId, { agentKind: 'pi', model: oldModel, contextTokens: 0 });
  await f.database.drizzle.update(sessions).set({
    providerId,
    sdkSessionId: 'pi-native-renamed-2',
    contextTokens: 0,
    contextWindow: 200_000,
    lastTurnEndedAt: Date.now(),
  }).where(eq(sessions.id, blockedId));
  setSessionProvider(blockedId, providerId);
  await selection.setModel(blockedId, newModel, providerId, undefined, undefined);
  await assert.rejects(
    selection.applyPendingAgentSwitch(blockedId, { bootstrapAfterSwitch: false }),
    error => error.code === 'MODEL_CONTEXT_USAGE_UNKNOWN',
  );
  assert.equal((await f.row(blockedId)).model, oldModel);
});

test('model change: a control caller lands the pending pick at once, but not after its authority ended', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('control-pick');
  f.runtime('control-pick', { usage: { contextTokens: 0, contextWindow: 200_000 } });
  await f.update('control-pick', { model: 'small' });
  await assert.rejects(f.selection.applyPendingAgentSwitchForControl('control-pick', () => { throw new Error('revoked'); }), /revoked/);
  assert.deepEqual([(await f.row('control-pick')).model, f.selection.projectIntent('control-pick')?.model], ['big', 'small']);
  await f.selection.applyPendingAgentSwitchForControl('control-pick', () => {});
  assert.deepEqual([(await f.row('control-pick')).model, f.selection.projectIntent('control-pick')], ['small', null]);
});

test('effort: with no pick pending, the change applies to the task\'s runtime and row at once', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('effort-live');
  const live = f.runtime('effort-live');
  const applied = [];
  live.setEffort = async effort => { applied.push(effort); };
  await f.selection.setEffort('effort-live', 'low');
  assert.deepEqual(applied, ['low']);
  assert.equal((await f.row('effort-live')).effort, 'low');
});

test('effort: with a user\'s pick pending, the change goes into the pick and the running model is left alone', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('effort-pending');
  const live = f.runtime('effort-pending');
  const applied = [];
  live.setEffort = async effort => { applied.push(effort); };
  await f.update('effort-pending', { model: 'small' });
  const answer = await f.selection.setEffort('effort-pending', 'low');
  assert.deepEqual(answer, { deferred: true, superseded: false, pendingUntilSend: true });
  assert.deepEqual(applied, [], 'the running model keeps its effort');
  assert.equal((await f.row('effort-pending')).effort, 'high', 'the task row keeps its effort until the pick lands');
  assert.equal(f.selection.projectIntent('effort-pending')?.effort, 'low', 'the pick carries the new effort');
  assert.equal(f.selection.projectIntent('effort-pending')?.model, 'small');
});

test('thinking: a change applies to the runtime, and a Review task is refused before it', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('thinking-live');
  const live = f.runtime('thinking-live');
  const changes = [];
  live.setThinkingEnabled = async enabled => { changes.push(enabled); };
  await f.selection.setThinkingEnabled('thinking-live', false);
  assert.deepEqual(changes, [false]);
  await f.database.drizzle.update(sessions).set({ source: 'review' }).where(eq(sessions.id, 'thinking-live'));
  await assert.rejects(f.selection.setThinkingEnabled('thinking-live', true),
    error => error.code === 'UNSUPPORTED_CAPABILITY' && /Review task settings/.test(error.message));
  assert.deepEqual(changes, [false], 'the Review task\'s runtime is not touched');
});

const moveDir = (f, name) => { const dir = path.join(f.root, name); mkdirSync(dir, { recursive: true }); return dir; };
const storedDir = dir => dir.split(path.sep).join('/');
const movedEvents = (f, id) => f.events.filter(event => event.type === 'session_changed' && event.sessionId === id);
const recentPushes = f => f.events.filter(event => event.type === 'plugin_push' && event.channel === 'local-db:recent-workdirs:changed');

test('move: an idle Codex task moves to a project; its runtime is closed, and the row, the event and the recent projects follow', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const from = moveDir(f, 'from');
  const to = moveDir(f, 'to');
  await upsertRecentWorkdir(to, 1_000);
  await f.task('move-codex', { agentKind: 'codex', workDir: from });
  await f.database.drizzle.update(sessions).set({ projectDir: from }).where(eq(sessions.id, 'move-codex'));
  f.runtime('move-codex', { agentKind: 'codex' });
  const moved = await f.update('move-codex', { workingDir: `${to}/`, workspaceKind: 'project' });
  assert.equal(moved.workingDir, storedDir(to));
  const row = await f.row('move-codex');
  assert.deepEqual([row.workingDir, row.workspaceKind, row.projectDir], [storedDir(to), 'project', null]);
  assert.deepEqual(f.closedByExecutor, ['move-codex'], 'the idle runtime is closed before the new directory is written');
  assert.equal(f.liveSession('move-codex'), undefined);
  assert.deepEqual(movedEvents(f, 'move-codex').at(-1).patch, { workingDir: storedDir(to), workspaceKind: 'project', projectDir: null });
  assert.deepEqual(recentPushes(f), [{ type: 'plugin_push', channel: 'local-db:recent-workdirs:changed', payload: { path: storedDir(to) } }]);
  assert.ok((await listRecentWorkdirs()).find(entry => entry.path === storedDir(to))?.lastUsedAt > new Date(1_000).toISOString());
});

test('move: a legacy SSH project cannot mint a saved directory through the generic update', async t => {
  const f = await fixture(t);
  const id = 'legacy-ssh-project';
  await f.task(id, { agentKind: 'codex', workDir: '/project' });
  await f.database.drizzle.update(sessions).set({
    remoteHostId: 'fixture', workspaceKind: 'project', projectDir: null,
  }).where(eq(sessions.id, id));
  const service = createHostService({ updateSession: f.update });
  await assert.rejects(service('/api/sessions/update', {
    sessionId: id, patch: { workingDir: '/project/.worktrees/topic', workspaceKind: 'project' },
  }), { code: 'PERMISSION_DENIED' });
  const row = await f.row(id);
  assert.deepEqual([row.remoteHostId, row.workingDir, row.projectDir], ['fixture', '/project', null]);
  assert.equal(movedEvents(f, id).length, 0);
  await f.update(id, { title: 'Still editable' });
  assert.equal((await f.row(id)).title, 'Still editable');
  await f.update(id, { workingDir: '/project', workspaceKind: 'project' });
  assert.equal((await f.row(id)).projectDir, null);
  assert.deepEqual(movedEvents(f, id).at(-1).patch, { workingDir: '/project', workspaceKind: 'project', projectDir: null });
});

test('move: saving the same SSH project preserves its confirmed directory', async t => {
  const project = await fixture(t);
  const id = 'confirmed-ssh-project';
  await project.task(id, { agentKind: 'codex', workDir: '/project' });
  await project.database.drizzle.update(sessions).set({
    remoteHostId: 'fixture', workspaceKind: 'project', projectDir: '/project',
  }).where(eq(sessions.id, id));
  const updated = await project.update(id, { workingDir: '/project', workspaceKind: 'project' });
  assert.equal(updated.projectDir, '/project');
  const row = await project.row(id);
  assert.deepEqual([row.remoteHostId, row.workingDir, row.projectDir], ['fixture', '/project', '/project']);
  assert.deepEqual(movedEvents(project, id).at(-1).patch, { workingDir: '/project', workspaceKind: 'project', projectDir: '/project' });
});

test('move: cold Pi and Codex tasks still release their executor state', async t => {
  const f = await fixture(t);
  for (const agentKind of ['pi', 'codex']) {
    const id = 'cold-' + agentKind;
    const from = moveDir(f, id + '-from');
    const to = moveDir(f, id + '-to');
    await f.task(id, { agentKind, workDir: from });
    assert.equal(f.liveSession(id), undefined);
    await f.update(id, { workingDir: to });
    assert.equal((await f.row(id)).workingDir, storedDir(to));
    assert.equal(f.closedByExecutor.filter(closed => closed === id).length, 1);
  }
});

test('move: a Claude task\'s transcripts follow it, and the resume id the move persisted is in the row and the published patch', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const claudeConfig = path.join(f.root, 'claude-config');
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeConfig;
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; });
  const from = moveDir(f, 'claude-from');
  const to = moveDir(f, 'claude-to');
  const storedId = '11111111-1111-4111-8111-111111111111';
  const liveId = '22222222-2222-4222-8222-222222222222';
  await f.task('move-claude', { workDir: from });
  await f.database.drizzle.update(sessions).set({ sdkSessionId: storedId }).where(eq(sessions.id, 'move-claude'));
  const coldId = 'cold-claude';
  await f.task(coldId, { workDir: from });
  await f.update(coldId, { workingDir: to });
  assert.equal((await f.row(coldId)).workingDir, storedDir(to));
  assert.deepEqual(f.closedByExecutor, [], 'no idle runtime close is needed for a cold task');
  const session = f.runtime('move-claude');
  session.sdkSessionId = liveId;
  const source = path.join(claudeConfig, 'projects', 'old-key');
  mkdirSync(source, { recursive: true });
  writeFileSync(path.join(source, `${liveId}.jsonl`), '{"type":"user"}\n');
  const patch = { workingDir: `${to}/`, workspaceKind: 'project' };
  let running = true;
  session.isTurnRunning = () => running;
  const before = await f.row('move-claude');
  await assert.rejects(f.update('move-claude', patch), error => error.code === 'PRECONDITION_FAILED');
  assert.deepEqual(await f.row('move-claude'), before);
  assert.equal(f.liveSession('move-claude'), session);
  assert.deepEqual(readdirSync(path.join(claudeConfig, 'projects')), ['old-key']);
  running = false;
  await f.update('move-claude', patch);
  const row = await f.row('move-claude');
  assert.deepEqual([row.workingDir, row.sdkSessionId], [storedDir(to), liveId]);
  assert.deepEqual(movedEvents(f, 'move-claude').at(-1).patch,
    { workingDir: storedDir(to), workspaceKind: 'project', sdkSessionId: liveId, projectDir: null });
  assert.equal(f.liveSession('move-claude'), undefined, 'the Claude runtime in the old directory is closed');
  const copies = readdirSync(path.join(claudeConfig, 'projects'))
    .filter(key => key !== 'old-key' && existsSync(path.join(claudeConfig, 'projects', key, `${liveId}.jsonl`)));
  assert.equal(copies.length, 1, 'the transcript is copied under the new directory\'s key');
});

test('move: inside the task lock the move re-enters it; another holder of the lock waits until the move is done', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  setSessionRouteLockImplementation(withSendToSessionLock);
  t.after(() => setSessionRouteLockImplementation(null));
  const to = moveDir(f, 'locked-to');
  await f.task('move-locked', { agentKind: 'codex', workDir: moveDir(f, 'locked-from') });
  await lockSessionRoute(f.update)('move-locked', { workingDir: to, workspaceKind: 'project' });
  assert.equal((await f.row('move-locked')).workingDir, storedDir(to));

  f.runtime('move-locked', { agentKind: 'codex' });
  f.closedByExecutor.length = 0;
  let open;
  f.closeGate.current = new Promise(resolve => { open = resolve; });
  const back = moveDir(f, 'locked-back');
  const moving = lockSessionRoute(f.update)('move-locked', { workingDir: back, workspaceKind: 'project' });
  for (let i = 0; i < 200 && !f.closedByExecutor.includes('move-locked'); i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.closedByExecutor, ['move-locked'], 'the move is closing the runtime');
  let ran = false;
  const other = withSendToSessionLock('move-locked', async () => { ran = true; return (await f.row('move-locked')).workingDir; });
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(ran, false, 'waits while the move holds the task lock');
  open();
  await moving;
  assert.equal(await other, storedDir(back), 'runs after the move and reads the moved directory');
});

const writeRegistry = (f, text) => writeFileSync(path.join(f.profile, 'worktrees.json'), text);

test('move: the worktree registry decides ownership; no registry is no binding, an unreadable one refuses the move', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const worktree = moveDir(f, path.join('repo', '.cindy-worktrees', 'feature'));
  const elsewhere = moveDir(f, 'elsewhere');
  const unchanged = async (id, patch, check) => {
    const before = await f.row(id);
    await assert.rejects(f.update(id, patch), check);
    assert.deepEqual(await f.row(id), before, 'nothing is written');
  };
  for (const [name, registry, outcome] of [
    ['bound', JSON.stringify({ worktrees: { 'wt-bound': { path: worktree } } }), 'regrouped'],
    ['no registry', null, 'moved'],
    ['registry without the task', JSON.stringify({ worktrees: {} }), 'moved'],
    ['not JSON', '{"worktrees":', 'failed'],
    ['not the registry\'s shape', JSON.stringify({ worktrees: [] }), 'failed'],
    ['an entry without a path', JSON.stringify({ worktrees: { 'wt-entry': {} } }), 'failed'],
  ]) {
    const id = { bound: 'wt-bound', 'an entry without a path': 'wt-entry' }[name] ?? `wt-${name.replaceAll(/\W+/g, '-')}`;
    await f.task(id, { agentKind: 'codex', workDir: worktree });
    rmSync(path.join(f.profile, 'worktrees.json'), { force: true });
    if (registry !== null) writeRegistry(f, registry);
    const patch = { workingDir: elsewhere, workspaceKind: 'project' };
    if (outcome === 'moved') {
      await f.update(id, patch);
      assert.equal((await f.row(id)).workingDir, storedDir(elsewhere), name);
    } else if (outcome === 'regrouped') {
      const moved = await f.update(id, patch);
      assert.equal(moved.workingDir, storedDir(worktree));
      assert.equal(moved.projectDir, storedDir(elsewhere));
      assert.equal((await f.row(id)).projectDir, storedDir(elsewhere));
      assert.deepEqual(movedEvents(f, id).at(-1).patch, { workspaceKind: 'project', projectDir: storedDir(elsewhere) });
      assert.ok(!f.closedByExecutor.includes(id));
      await unchanged(id, { workingDir: elsewhere }, error => error.code === 'PRECONDITION_FAILED'
        && error.message.includes('A worktree session cannot be moved outside its worktree'));
    } else {
      await unchanged(id, patch, error => error instanceof Error && !error.message.includes('cannot be moved outside'));
    }
  }
  writeRegistry(f, JSON.stringify({ worktrees: { 'wt-bound': { path: worktree } } }));
  await f.update('wt-bound', { workingDir: moveDir(f, path.join('repo', '.cindy-worktrees', 'feature', 'sub')) });
  await f.update('wt-bound', { workspaceKind: 'dialogue' });
  assert.equal((await f.row('wt-bound')).workspaceKind, 'dialogue');
});

test('move: a task in a turn, or whose turn is still settling, is not moved and its runtime is not closed', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const to = moveDir(f, 'busy-to');
  for (const [id, agentKind, state] of [
    ['busy-claude', 'claude-code', 'in a turn'],
    ['busy-codex', 'codex', 'in a turn'],
    ['busy-turn', 'pi', 'in a turn'],
    ['busy-settling', 'pi', 'settling'],
  ]) {
    await f.task(id, { agentKind, workDir: moveDir(f, `${id}-from`) });
    const session = f.runtime(id, { agentKind, inTurn: state === 'in a turn' });
    if (state === 'settling') f.settling.add(id);
    const before = await f.row(id);
    await assert.rejects(f.update(id, { workingDir: to, workspaceKind: 'project' }),
      error => error.code === 'PRECONDITION_FAILED' && error.message.includes('运行中的任务不能移动'), state);
    assert.deepEqual(await f.row(id), before, state);
    assert.equal(f.liveSession(id), session, `${state}: the same runtime is kept`);
    assert.deepEqual(movedEvents(f, id), []);
  }
  assert.deepEqual(f.closedByExecutor, []);
});

test('move and window budget: a Review task refuses both, before anything is written', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('review-move', { workDir: moveDir(f, 'review-from') });
  await f.database.drizzle.update(sessions).set({ source: 'review' }).where(eq(sessions.id, 'review-move'));
  const before = await f.row('review-move');
  for (const patch of [{ workingDir: moveDir(f, 'review-to'), workspaceKind: 'project' }, { contextWindowBudget: 100_000 }]) {
    await assert.rejects(f.update('review-move', patch),
      error => error.code === 'UNSUPPORTED_CAPABILITY' && /Review task settings/.test(error.message), Object.keys(patch).join());
  }
  assert.deepEqual(await f.row('review-move'), before);
  assert.equal(readSessionContextWindowBudget('review-move'), null, 'the budget preference is not written');
  assert.deepEqual(movedEvents(f, 'review-move'), []);
});

test('updatedAt: settings-only patches leave it, a status change moves it', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const to = moveDir(f, 'stamp-to');
  for (const [name, patch, moves] of [
    ['a title', { title: 'Renamed' }, false],
    ['a pin', { pinnedAt: new Date().toISOString() }, false],
    ['a mute', { notificationsMuted: true }, false],
    ['a move', { workingDir: to, workspaceKind: 'project' }, false],
    ['an archive', { status: 'archived' }, true],
  ]) {
    const id = `stamp-${name.replaceAll(' ', '-')}`;
    await f.task(id, { agentKind: 'codex', workDir: moveDir(f, `${id}-from`) });
    await f.database.drizzle.update(sessions).set({ updatedAt: 1 }).where(eq(sessions.id, id));
    await f.update(id, patch);
    const row = await f.row(id);
    if (moves) assert.ok(row.updatedAt > 1, name);
    else assert.equal(row.updatedAt, 1, name);
    assert.ok(movedEvents(f, id).length > 0, `${name}: still published`);
  }
});

test('task snooze: the Host update saves, rejects and clears the date like the desktop', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'snoozed-task';
  await f.task(id);
  await f.database.drizzle.update(sessions).set({ updatedAt: 1 }).where(eq(sessions.id, id));
  const invoke = createHostService({ updateSession: lockSessionRoute(f.update) });
  const update = patch => invoke('/api/sessions/update', { sessionId: id, patch });
  const snoozedUntil = new Date(Date.now() + 3_600_000).toISOString();
  const { status, body: saved } = await update({ snoozedUntil });
  assert.equal(status, 200);
  assert.equal(saved.status, 'active');
  assert.equal(saved.snoozedUntil, snoozedUntil);
  const row = await f.row(id);
  assert.equal(row.updatedAt, 1);
  assert.equal(row.snoozedUntil, Date.parse(snoozedUntil));
  assert.equal(row.snoozedAt, Date.parse(saved.snoozedAt));
  assert.ok(row.snoozedAt > 0);
  assert.deepEqual(movedEvents(f, id).at(-1).patch, { snoozedUntil, snoozedAt: saved.snoozedAt });

  const pushes = f.events.length;
  for (const invalid of [123, 'not-a-date', '2000-01-01T00:00:00.000Z', new Date(Date.now() + 367 * 86_400_000).toISOString()]) {
    await assert.rejects(update({ title: 'Do not apply', snoozedUntil: invalid }), {
      code: 'INVALID_PARAMS',
      message: '[INVALID_PARAMS] snoozedUntil must be a future ISO timestamp within one year',
    });
  }
  assert.deepEqual(await f.row(id), row);
  assert.equal(f.events.length, pushes);

  const { status: indefiniteStatus, body: indefinite } = await update({ snoozedUntil: INDEFINITE_SNOOZE_UNTIL });
  assert.equal(indefiniteStatus, 200);
  assert.equal(indefinite.snoozedUntil, INDEFINITE_SNOOZE_UNTIL);
  const indefiniteRow = await f.row(id);
  assert.equal(indefiniteRow.snoozedUntil, Date.parse(INDEFINITE_SNOOZE_UNTIL));
  assert.equal(indefiniteRow.updatedAt, 1);
  assert.deepEqual(movedEvents(f, id).at(-1).patch,
    { snoozedUntil: INDEFINITE_SNOOZE_UNTIL, snoozedAt: indefinite.snoozedAt });

  const { body: cancelled } = await update({ snoozedUntil: null });
  assert.deepEqual([cancelled.snoozedUntil, cancelled.snoozedAt], [null, null]);
  assert.deepEqual(movedEvents(f, id).at(-1).patch, { snoozedUntil: null, snoozedAt: null });
  await update({ snoozedUntil });
  const { body: archived } = await update({ status: 'archived' });
  assert.deepEqual([archived.status, archived.snoozedUntil, archived.snoozedAt], ['archived', null, null]);
  assert.equal(typeof archived.archivedAt, 'string');
  const archivedRow = await f.row(id);
  assert.deepEqual([archivedRow.snoozedUntil, archivedRow.snoozedAt], [null, null]);
  assert.ok(archivedRow.archivedAt > 0, 'manual archive stamps archived_at');
  assert.equal(archived.archivedAt, new Date(archivedRow.archivedAt).toISOString());
  assert.deepEqual(movedEvents(f, id).at(-1).patch, {
    status: 'archived',
    archivedAt: archived.archivedAt,
    snoozedUntil: null,
    snoozedAt: null,
  });
});

test('inbox Done: the Host update stamps its own time and publishes it instead of the flag', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'handled-task';
  await f.task(id);
  await f.database.drizzle.update(sessions).set({ updatedAt: 1, lastActivityAt: 2 }).where(eq(sessions.id, id));
  const invoke = createHostService({ updateSession: lockSessionRoute(f.update) });
  const update = patch => invoke('/api/sessions/update', { sessionId: id, patch });
  const before = Date.now();
  const inboxHandled = new Date(2).toISOString();
  const { status, body: saved } = await update({ inboxHandled });
  assert.equal(status, 200);
  const row = await f.row(id);
  assert.ok(row.inboxHandledAt >= before && row.inboxHandledAt <= Date.now());
  assert.equal(saved.inboxHandledAt, new Date(row.inboxHandledAt).toISOString());
  assert.equal(row.updatedAt, 1);
  assert.deepEqual(movedEvents(f, id).at(-1).patch, { inboxHandledAt: saved.inboxHandledAt });

  const pushes = f.events.length;
  await f.database.drizzle.update(sessions).set({ lastActivityAt: 3 }).where(eq(sessions.id, id));
  await assert.rejects(update({ inboxHandled }), { code: 'PRECONDITION_FAILED' });
  for (const invalid of [false, 1, 'yes']) {
    await assert.rejects(update({ title: 'Do not apply', inboxHandled: invalid }), {
      code: 'INVALID_PARAMS',
      message: '[INVALID_PARAMS] inboxHandled requires a standalone activity timestamp or null',
    });
  }
  assert.deepEqual(await f.row(id), { ...row, lastActivityAt: 3 });
  assert.equal(f.events.length, pushes);
});

test('send: only a registered project becomes recent and is announced; an unchanged stamp or another owner announces nothing', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const project = moveDir(f, 'sent-project');
  await f.task('sent', { workDir: project });
  const owner = { client: f.database };
  let after = owner;
  let reads = 0;
  const touch = createHostTouchUserSend({ getOwner: () => (reads++ === 0 ? owner : after), publish: event => f.events.push(event),
    broadcastRecentWorkdirsChanged: createRecentWorkdirsChangedPush(event => f.events.push(event)) });
  await touch('sent', 4_000);
  assert.equal((await listRecentWorkdirs()).some(entry => entry.path === storedDir(project)), false);
  assert.deepEqual(recentPushes(f), []);
  await upsertRecentWorkdir(project, 1_000);

  reads = 0;
  await touch('sent', 5_000);
  assert.equal((await listRecentWorkdirs()).find(entry => entry.path === storedDir(project))?.lastUsedAt, new Date(5_000).toISOString());
  assert.deepEqual(recentPushes(f), [{ type: 'plugin_push', channel: 'local-db:recent-workdirs:changed', payload: { path: storedDir(project) } }]);
  assert.equal(movedEvents(f, 'sent').at(-1).patch.userSendAt, new Date(5_000).toISOString());
  const events = f.events.length;
  reads = 0;
  await touch('sent', 5_000);
  assert.equal(f.events.length, events, 'the same stamp again changes nothing');
  reads = 0;
  after = { client: f.database };
  await touch('sent', 6_000);
  assert.equal(f.events.length, events, 'nothing is announced once the owner changed during the send');
  assert.equal((await f.row('sent')).userSendAt, 6_000, 'the entry\'s own database is still stamped');
});

test('send: the Host publishes the latest message origin with the session patch', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.task('sent-origin');
  await f.database.drizzle.insert(messages).values({
    id: 'origin-message', clientId: 'origin-message', sessionId: 'sent-origin', role: 'user',
    content: 'continue', agentMeta: JSON.stringify({ origin: { kind: 'desktop' } }), createdAt: 1,
  });
  const owner = { client: f.database };
  const touch = createHostTouchUserSend({ getOwner: () => owner, publish: event => f.events.push(event),
    broadcastRecentWorkdirsChanged: createRecentWorkdirsChangedPush(event => f.events.push(event)) });
  await touch('sent-origin', 5_000);
  assert.equal(movedEvents(f, 'sent-origin').at(-1)?.patch.lastUserMessageOrigin, 'desktop');
});

test('archive and soft-delete use terminal transaction, guard deleteTarget, stop runtime and broadcast unpin summary', async t => {
  const softDeleted = [];
  const f = await fixture(t, { onSoftDelete: async id => { softDeleted.push(id); } });
  await f.task('arch');
  await f.database.drizzle.update(sessions).set({ pinnedAt: 1000, summary: 'pinned', snoozedUntil: Date.now() + 60_000, snoozedAt: 1000 }).where(eq(sessions.id, 'arch'));
  const archived = await f.update('arch', { status: 'archived', pinnedAt: null });
  assert.equal(archived.status, 'archived');
  assert.equal(archived.pinnedAt, null);
  assert.equal(archived.snoozedUntil, null);
  assert.equal((await f.row('arch')).summary, null);
  assert.equal(movedEvents(f, 'arch').at(-1).patch.summary, null);
  await f.task('del');
  await f.task('child');
  await f.database.drizzle.update(sessions).set({ parentSessionId: 'del', source: 'side-chat', sideChatPromoted: false }).where(eq(sessions.id, 'child'));
  await assert.rejects(f.update('del', { status: 'deleted' }, { deleteTarget: 'side-chat' }), { code: 'PRECONDITION_FAILED' });
  assert.equal((await f.row('del')).status, 'active');
  const deleted = await f.update('del', { status: 'deleted' }, { deleteTarget: 'task' });
  assert.equal(deleted.status, 'deleted');
  assert.equal((await f.row('del')).status, 'deleted');
  assert.equal((await f.row('child')).status, 'deleted');
  assert.deepEqual(softDeleted, ['del', 'child']);
  await assert.rejects(f.update('del', { status: 'archived', pinnedAt: null }), { code: 'PRECONDITION_FAILED' });
  assert.equal((await f.row('del')).status, 'deleted');
});

test('desktop contract deletes a follow-up and its independent task, and refuses the wrong target', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const invoke = createHostService({ updateSession: f.update });
  const contract = HOST_CONTRACT_CHANNELS.find(channel => channel.desktopChannel === 'local-db:sessions:update');
  const remove = (id, deleteTarget) => invoke(contract.hostPath,
    JSON.parse(JSON.stringify(contract.body([id, { status: 'deleted', deleteTarget }]))));
  for (const id of ['parent', 'follow-up', 'promoted']) await f.task(id);
  await f.database.drizzle.update(sessions).set({ parentSessionId: 'parent', source: 'side-chat', sideChatPromoted: false }).where(eq(sessions.id, 'follow-up'));
  await f.database.drizzle.update(sessions).set({ parentSessionId: 'parent', source: 'side-chat', sideChatPromoted: true }).where(eq(sessions.id, 'promoted'));

  await assert.rejects(remove('parent', 'side-chat'), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(remove('promoted', 'side-chat'), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(remove('parent', 'other'), { code: 'INVALID_PARAMS' });
  for (const id of ['parent', 'follow-up', 'promoted']) assert.equal((await f.row(id)).status, 'active');

  for (const [id, target] of [['follow-up', 'side-chat'], ['promoted', 'task']]) {
    const { status, body } = await remove(id, target);
    assert.equal(status, 200);
    assert.equal(body.status, 'deleted');
    assert.equal((await f.row(id)).status, 'deleted');
  }
  assert.equal((await f.row('parent')).status, 'active');
});

test('soft delete releases the route lock before draining and isolates parent cleanup failure', { timeout: 10_000 }, async t => {
  const cleaned = [];
  const diagnostics = [];
  const format = util.format;
  t.mock.method(util, 'format', (...args) => {
    if (args[0] === 'committed task deletion cleanup failed') diagnostics.push(args.slice(1));
    return format(...args);
  });
  let releaseSend;
  const sendReady = new Promise(resolve => { releaseSend = resolve; });
  const send = sendReady.then(() => withSendToSessionLock('parent', async () => {}));
  const f = await fixture(t, { onSoftDelete: async id => {
    cleaned.push(id);
    if (id === 'parent') {
      releaseSend();
      await send;
      const error = new Error('fixture cleanup failed at /private/fixture.db: DELETE FROM test_sessions');
      throw Object.assign(error, { code: 'EIO' });
    }
    if (id === 'unknown-cleanup') {
      throw Object.assign(new Error('fixture cleanup failed'), { code: 'untrusted /private/fixture.db' });
    }
  } });
  await f.task('parent');
  await f.task('child');
  await f.database.drizzle.update(sessions).set({ parentSessionId: 'parent', source: 'side-chat', sideChatPromoted: false }).where(eq(sessions.id, 'child'));
  const result = await f.update('parent', { status: 'deleted' });
  assert.deepEqual({ id: result.id, status: result.status }, { id: 'parent', status: 'deleted' });
  assert.deepEqual(cleaned.sort(), ['child', 'parent']);
  for (const id of cleaned) assert.equal(movedEvents(f, id).at(-1).status, 'deleted');
  await f.task('unknown-cleanup');
  assert.equal((await f.update('unknown-cleanup', { status: 'deleted' })).status, 'deleted');
  assert.deepEqual(diagnostics, [
    [{ sessionId: 'parent', code: 'EIO' }],
    [{ sessionId: 'unknown-cleanup', code: 'UNKNOWN' }],
  ]);
});

test('archive refuses busy tasks without side effects while allowing idle archive and busy delete', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const movedDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-busy-archive-move-'));
  t.after(() => rmSync(movedDir, { recursive: true, force: true }));
  await f.task('busy-turn');
  await f.task('busy-settling');
  await f.task('idle-task');
  const session = f.runtime('busy-turn', { inTurn: true });
  f.settling.add('busy-settling');

  await assert.rejects(
    f.update('busy-turn', { status: 'archived', title: 'Should Not Persist', workingDir: movedDir, model: 'small' }),
    error => error?.code === 'PRECONDITION_FAILED' && error.message.includes(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE),
  );
  await assert.rejects(
    f.update('busy-settling', { status: 'archived' }),
    error => error?.code === 'PRECONDITION_FAILED' && error.message.includes(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE),
  );

  for (const id of ['busy-turn', 'busy-settling']) {
    const row = await f.row(id);
    assert.equal(row.status, 'active');
    assert.equal(row.title, 'Window fixture');
    assert.equal(path.normalize(row.workingDir), path.normalize(f.root));
    assert.equal(row.model, 'big');
    assert.deepEqual(movedEvents(f, id), []);
  }
  assert.deepEqual(session.setModelCalls, []);
  assert.deepEqual(f.closedByExecutor, []);

  assert.equal((await f.update('idle-task', { status: 'archived' })).status, 'archived');
  assert.equal((await f.row('idle-task')).status, 'archived');
  assert.equal((await f.update('busy-turn', { status: 'deleted' })).status, 'deleted');
  assert.equal((await f.row('busy-turn')).status, 'deleted');
});

test('soft delete receipts settle through the Host and Device Link without replay', { timeout: 15_000 }, async t => {
  const hub = createEventHub();
  let input;
  let maker;
  let enteringUpdate;
  const f = await fixture(t, {
    onSoftDelete: id => input.disposeSession(id, { deleted: true }),
    isBusyForArchive: id => input.isTurnRunning(id) || Boolean(maker.getSession(id)?.isTurnRunning()),
  });
  maker = createFakeMaker();
  const loaded = [];
  const saved = [];
  input = createInputQueue({
    getMaker: () => maker, getOwner: getCurrentDbClientSnapshot, readSession: f.row, hub,
    persistMessage: async () => {},
    loadQueueSnapshot(id) {
      loaded.push(id);
      return loadAgentInputQueueSnapshotState(id);
    },
    persistQueueSnapshot(id, ...args) {
      saved.push(id);
      return saveAgentInputQueueSnapshot(id, ...args);
    },
  });
  const ids = ['cold-delete', 'live-delete', 'worker-mirror', 'invalid-delete', 'lost-reply', 'revoked-delete', 'owner-delete',
    'pending-follow-up-close', 'attached-follow-up'];
  for (const id of ids) await f.task(id);
  await archivedTask(f, 'companion-main', { source: 'bot', lane: 'canonical', status: 'active' });
  await f.database.drizzle.update(sessions).set({ status: 'archived', orcaRole: 'worker',
    orcaRemoteLead: 'desktop::fixture-lead' }).where(eq(sessions.id, 'worker-mirror'));
  await f.database.drizzle.update(sessions).set({
    source: 'side-chat', parentSessionId: 'invalid-delete', status: 'archived', sideChatPromoted: true, sideChatClosePending: true,
  }).where(eq(sessions.id, 'pending-follow-up-close'));
  await f.database.drizzle.update(sessions).set({
    source: 'side-chat', parentSessionId: 'invalid-delete',
  }).where(eq(sessions.id, 'attached-follow-up'));
  const live = await maker.createSession({ id: 'live-delete', agentKind: 'claude-code', workingDir: f.root, model: 'big' });
  input.wireHostSession(live);
  await input.beginHostTurn(live.id);
  live.running = true;
  assert.equal(input.isTurnRunning(live.id), true);
  await input.enqueue(live.id, { clientId: 'pending', text: 'Queued behind active turn' });
  assert.equal(input.hasPendingQueuedWork(live.id), true);
  assert.ok((await loadAgentInputQueueSnapshotState(live.id)).items.some(item => item.clientId === 'pending'));
  loaded.length = 0;
  saved.length = 0;

  const service = createHostService({
    updateSession: (...args) => { enteringUpdate?.(); return f.update(...args); },
    getSession: id => readHostSession(f.database.drizzle, id),
  });
  const relay = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const peers = new Map();
  relay.on('connection', (socket, request) => {
    const id = /^Bearer delete-fixture-(host|desktop|ios|legacy)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!id) { socket.close(1008); return; }
    peers.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          deviceId: id, userId: 'owner-session-update', serverProtocolVersion: PROTOCOL_VERSION,
        } }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (peers.get(frame.dst)?.readyState === WebSocket.OPEN) {
        peers.get(frame.dst).send(JSON.stringify({ ...frame, src: id }));
      }
    });
  });
  let host;
  const clients = [];
  t.after(async () => {
    clients.forEach(client => client.stop());
    await host?.stop();
    for (const socket of relay.clients) socket.terminate();
    await new Promise(resolve => relay.close(resolve));
  });
  await once(relay, 'listening');
  const url = `ws://127.0.0.1:${relay.address().port}`;
  const createWebSocket = (address, headers) => new WebSocket(address, { headers });
  host = createHostDeviceLink({
    profileDir: f.profile, version: 'fixture', getWsUrl: () => url, getToken: async () => 'delete-fixture-host',
    canRegister: () => true, invoke: service, subscribe: hub.subscribe, publish: hub.publish,
    sessionInTurn: input.isTurnRunning, isBusyForProjectArchive: () => false,
    hasPendingQueuedWork: input.hasPendingQueuedWork, worktree: createHostWorktreeLifecycle(f.profile), createWebSocket,
  });
  const waitOnline = async isOnline => {
    // real-wait: the actual WebSocket handshake supplies the ready state in this integration.
    for (let remaining = 300; remaining && !isOnline(); remaining -= 1) await delay(10);
    assert.equal(isOnline(), true);
  };
  const peer = async (id, platform) => {
    const client = new DeviceLinkClient({
      getWsUrl: () => url, getToken: async () => `delete-fixture-${id}`,
      getHello: () => ({ deviceName: id, platform, appVersion: 'fixture' }), createWebSocket,
    });
    clients.push(client);
    client.start();
    await waitOnline(() => client.getStatus() === 'online');
    return client;
  };
  const open = (client, deviceId) => client.openLink(deviceId, {
    controllerName: 'fixture', protocolVersion: PROTOCOL_VERSION, appVersion: 'fixture',
  });
  await host.setEnabled(true);
  await waitOnline(() => host.state().status === 'online');
  const desktop = await peer('desktop', 'darwin');
  const ios = await peer('ios', 'ios');
  await Promise.all([open(desktop, 'host'), open(ios, 'host')]);

  const patch = 'local-db:sessions:patch-meta';
  const trace = [];
  let lostWriteReply;
  const remove = (client, id, { target = 'host', changes = {}, assertCurrent = () => {}, timeout = 3500, loseReceipt = false } = {}) => {
    const invoke = async (channel, args) => {
      trace.push({ target, channel, args });
      const result = await client.invoke(target, { channel, args }, timeout, { preSend: assertCurrent });
      if (loseReceipt && channel === patch) {
        lostWriteReply = result;
        throw Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'Fixture lost the write receipt'), { inFlight: true });
      }
      return unwrapSessionDeletionInvoke(result);
    };
    return confirmRemoteSessionDeletion(id, {
      write: () => invoke(patch, [id, { status: 'deleted', ...changes }]),
      readStatus: () => invoke(SESSION_DELETE_STATUS_CHANNEL, [id]),
      assertCurrent,
    });
  };
  await assert.rejects(remove(desktop, 'companion-main'), {
    message: '[PRECONDITION_FAILED] Bot task lifecycle is managed by teammate recovery and history controls',
  });
  assert.equal((await f.row('companion-main')).status, 'active');
  assert.deepEqual(trace, [{ target: 'host', channel: patch, args: ['companion-main', { status: 'deleted' }] }]);
  const busyArchiveReply = await desktop.invoke('host', { channel: patch, args: ['live-delete', { status: 'archived' }] }, 3500);
  assert.deepEqual(busyArchiveReply, {
    ok: false,
    error: { code: 'IPC_ERROR', message: `[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}` },
  });
  assert.equal((await f.row('live-delete')).status, 'active');
  assert.equal(maker.getSession(live.id), live);
  assert.equal(input.isTurnRunning(live.id), true);
  assert.equal(input.hasPendingQueuedWork(live.id), true);

  for (const [client, id] of [[desktop, 'cold-delete'], [ios, 'live-delete'], [desktop, 'worker-mirror']]) {
    trace.length = 0;
    const result = await remove(client, id);
    assert.equal(result.id, id);
    assert.equal(result.status, 'deleted');
    assert.equal((await f.row(id)).status, 'deleted');
    assert.deepEqual(trace, [{ target: 'host', channel: patch, args: [id, { status: 'deleted' }] }]);
  }
  assert.deepEqual(loaded, []);
  assert.deepEqual(saved, []);
  assert.equal(maker.getSession(live.id), null);
  assert.equal(input.isTurnRunning(live.id), false);
  assert.equal(input.hasPendingQueuedWork(live.id), false);
  assert.equal((await loadAgentInputQueueSnapshotState(live.id)).items.length, 0);
  const missing = await desktop.invoke('host', { channel: SESSION_DELETE_STATUS_CHANNEL, args: ['no-such-task'] }, 3500);
  assert.deepEqual(missing, { ok: true, result: null });

  trace.length = 0;
  await assert.rejects(remove(ios, 'invalid-delete', { changes: { workingDir: '/fixture-forbidden' } }), /INVALID_PARAMS/);
  assert.equal((await f.row('invalid-delete')).status, 'active');
  assert.deepEqual(trace.map(request => request.channel), [patch]);

  for (const [client, id, deleteTarget, status, reason] of [
    [ios, 'pending-follow-up-close', 'task', 'archived', /Finish closing the follow-up before deleting it/],
    [desktop, 'pending-follow-up-close', 'side-chat', 'archived', /This follow-up is now an independent task/],
    [ios, 'attached-follow-up', 'task', 'active', /The follow-up is still attached to its parent task/],
    [desktop, 'invalid-delete', 'side-chat', 'active', /The session is no longer a follow-up/],
  ]) {
    trace.length = 0;
    await assert.rejects(remove(client, id, { changes: { deleteTarget } }), reason);
    assert.equal((await f.row(id)).status, status);
    assert.deepEqual(trace.map(request => request.channel), [patch]);
  }

  trace.length = 0;
  assert.deepEqual(await remove(desktop, 'cold-delete'), { id: 'cold-delete', status: 'deleted' });
  assert.deepEqual(trace.map(request => request.channel), [patch, SESSION_DELETE_STATUS_CHANNEL]);

  trace.length = 0;
  assert.deepEqual(await remove(ios, 'lost-reply', { loseReceipt: true }), { id: 'lost-reply', status: 'deleted' });
  assert.ok(lostWriteReply?.ok);
  assert.equal(lostWriteReply.result.id, 'lost-reply');
  assert.equal(lostWriteReply.result.status, 'deleted');
  assert.deepEqual(trace, [
    { target: 'host', channel: patch, args: ['lost-reply', { status: 'deleted' }] },
    { target: 'host', channel: SESSION_DELETE_STATUS_CHANNEL, args: ['lost-reply'] },
  ]);
  assert.equal((await f.row('lost-reply')).status, 'deleted');

  const old = await peer('legacy', 'linux');
  old.onFrame(frame => {
    if (frame.kind === 'link-open') old.sendLinkAccept(frame.src, frame.id, { appVersion: 'old', allowlistHash: '' });
    if (frame.kind !== 'invoke') return;
    if (frame.payload.channel === patch) return;
    old.sendInvokeResult(frame.src, frame.id, { ok: false,
      error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unknown channel on the legacy peer' } });
  });
  await open(desktop, 'legacy');
  trace.length = 0;
  // real-wait: the old peer supplies no write receipt, then rejects the probe.
  await assert.rejects(remove(desktop, 'legacy-task', { target: 'legacy', timeout: 1000 }), /REMOTE_RESULT_UNKNOWN/);
  assert.deepEqual(trace, [
    { target: 'legacy', channel: patch, args: ['legacy-task', { status: 'deleted' }] },
    { target: 'legacy', channel: SESSION_DELETE_STATUS_CHANNEL, args: ['legacy-task'] },
  ]);

  const assertBlockedAfterBoundary = async (client, id, boundary) => {
    let entered;
    const ready = new Promise(resolve => { entered = resolve; });
    enteringUpdate = entered;
    trace.length = 0;
    let current = true;
    const removeWhileWaiting = await withSendToSessionLock(id, async () => {
      const attempt = remove(client, id, { assertCurrent: () => {
        if (!current) throw new Error('Original controller scope ended');
      } });
      const outcome = assert.rejects(attempt, /REMOTE_RESULT_UNKNOWN/);
      await ready;
      current = false;
      await boundary();
      return { outcome };
    });
    await removeWhileWaiting.outcome;
    assert.equal((await f.row(id)).status, 'active');
    assert.deepEqual(trace.map(request => request.channel), [patch]);
    enteringUpdate = undefined;
  };
  await assertBlockedAfterBoundary(ios, 'revoked-delete', () => host.revoke('ios'));
  await assertBlockedAfterBoundary(desktop, 'owner-delete', async () => {
    configureHostOwner({ userDataDir: f.profile, ownerId: 'other-owner-fixture' });
  });
});

test('Host reports a failed reset projection without exposing database details', async t => {
  const f = await fixture(t);
  const id = 'host-reset-projection';
  await f.task(id);
  assert.equal(bindModelGroupSession(id, { type: 'route', id: 'fixture-route' }, 'fixture-model'), true);
  const warn = t.mock.method(quiet, 'warn');
  t.mock.method(f.database.drizzle, 'select', () => {
    throw new Error('private database details');
  }, { times: 1 });
  f.selection.publishPendingSwitchCleared(id);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['IM lane reset runtime projection failed', { code: 'RUNTIME_PROJECTION_FAILED' }],
  ]);
});

test('scheduled baseline clear on Host forwards publishRowRoute and publishes explicit local agentDeviceId', { timeout: 30_000 }, async t => {
  const binding = { selection: { type: 'route', id: 'fixture' }, routeName: 'Fixture', autoSwitch: true };
  let projectedBinding = binding;
  const f = await fixture(t, {
    modelGroups: readTask => ({
      projectBinding: () => projectedBinding,
      readBeforeSendSessionRow: readTask,
      evaluateTurnRouting: async () => ({ action: 'keep', reason: 'no-alternative' }),
    }),
  });
  const id = 'host-sched-clear';
  await f.task(id);
  f.runtime(id, { usage: { contextWindow: 200_000 } });
  const remoteBaseline = JSON.stringify({
    scopeId: 'sched-host',
    agentKind: 'codex',
    agentDeviceId: 'remote-mac',
    model: 'gpt-5.4',
    providerId: 'openai',
    effort: 'high',
    fastMode: false,
  });
  await f.database.drizzle.update(sessions).set({ scheduledModelBaseline: remoteBaseline }).where(eq(sessions.id, id));
  assert.deepEqual(f.selection.sessionRuntimeProjector(await f.row(id)).modelGroupBinding, binding);

  await f.update(id, { model: 'small' });
  assert.equal(intentOf(f)?.agentDeviceId, null, 'staged intent overrides the projected remote device');

  projectedBinding = null;
  f.events.length = 0;
  await f.selection.applyPendingAgentSwitch(id);
  assert.equal((await f.row(id)).scheduledModelBaseline, null, 'landing clears scheduledModelBaseline');
  const routePatches = sessionPatchEvents(f, id).filter(event => Object.hasOwn(event.patch ?? {}, 'agentDeviceId'));
  assert.ok(routePatches.length > 0, 'Host broadcastSessionRuntimeProjection must forward publishRowRoute');
  const serialized = JSON.parse(JSON.stringify(routePatches.at(-1).patch));
  assert.equal(serialized.agentDeviceId, null);
  assert.equal(serialized.model, 'small');
  assert.equal(serialized.modelGroupBinding, null);
  assert.equal(serialized.modelGroupCurrentBinding, null);
  assert.equal(Object.hasOwn(f.selection.sessionRuntimeProjector(await f.row(id)), 'modelGroupBinding'), false);
});

test('a task an automation left on another model returns to its own before a person sends, unless they picked one', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { scheduledQuotaOrigin: (_id, clientId) => clientId === 'automation-resumed' ? { kind: 'scheduler' } : undefined });
  const baseline = JSON.stringify({ scopeId: 'automation', agentKind: 'claude-code', agentDeviceId: null, model: 'big',
    providerId: 'prov-a', effort: 'high', fastMode: false });
  for (const [id, inputs, pick, expected] of [
    ['automation-input', [{ scheduled: true, clientId: 'automation' }, { clientId: 'automation-resumed' }], undefined, ['small', 'prov-b', baseline]],
    ['person-input', [{ clientId: 'person' }], undefined, ['big', 'prov-a', null]],
    ['person-input-without-id', [undefined], undefined, ['big', 'prov-a', null]],
    ['person-pick', [{ clientId: 'person' }], { model: 'huge', providerId: 'prov-b' }, ['huge', 'prov-b', null]],
    ['person-pick-saved-first', [{ clientId: 'person' }], { model: 'huge', providerId: 'prov-b' }, ['huge', 'prov-b', null]],
  ]) {
    await f.task(id, { model: 'small' });
    if (id === 'person-pick-saved-first') {
      await f.update(id, pick);
      assert.ok((await f.row(id)).pendingModelChoice, 'the pick is saved to the task');
    }
    await f.database.drizzle.update(sessions).set({ providerId: 'prov-b', effort: 'high', scheduledModelBaseline: baseline }).where(eq(sessions.id, id));
    setSessionProvider(id, 'prov-b');
    f.runtime(id, { model: 'small', usage: { contextTokens: 0, contextWindow: 100_000 } });
    if (pick && id === 'person-pick') await f.update(id, pick);
    for (const input of inputs) await f.selection.applyPendingAgentSwitch(id, input);
    const row = await f.row(id);
    assert.deepEqual([row.model, row.providerId, row.scheduledModelBaseline], expected, id);
    assert.equal(getSessionProvider(id), expected[1], id);
  }
});

test('an automation cannot move a plugin-engine companion to another model', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'plugin-companion';
  await f.task(id);
  await f.database.drizzle.update(sessions).set({ source: 'bot', agentKind: 'acp', providerId: 'acp-plugin:fixture:engine' }).where(eq(sessions.id, id));
  const before = await f.row(id);
  await assert.rejects(f.selection.useScheduledModel(id, { agentKind: 'claude-code', model: 'small', providerId: 'prov-b', effort: 'low', fastMode: false },
    { check() {} }), { message: createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]).t('logic.errors.scheduleBoundModelPluginCompanion') });
  assert.deepEqual(await f.row(id), before);
});

test('Host smart-route recovery normalizes an offline scheduled baseline permission for the landed engine', { timeout: 30_000 }, async t => {
  const id = 'host-sched-permission';
  const rawBaseline = JSON.stringify({ scopeId: 'scheduled-permission', agentKind: 'claude-code',
    agentDeviceId: 'remote-mac', model: 'claude', providerId: 'anthropic', effort: null, fastMode: false,
    permissionMode: 'acceptEdits' });
  const f = await fixture(t, {
    providerViews: [{ ...VIEWS[0], agents: ['codex'], routing: { codex: {} }, models: { codex: [model('big')] } }],
    getCapabilities: kind => {
      assert.equal(kind, 'codex');
      return { availableModels: [model('big')], permissionModes: [{ id: 'ask' }, { id: 'auto' }, { id: 'bypassPermissions' }] };
    },
    modelGroups: readTask => ({
      projectBinding: () => null,
      readBeforeSendSessionRow: readTask,
      evaluateTurnRouting: async (_sessionId, current, turn) => {
        assert.equal(current.agentDeviceId, 'remote-mac');
        if (turn?.hardDisabledOnly) return { action: 'keep', reason: 'no-alternative' };
        return { action: 'switch', cause: 'preflight-unavailable', selection: { type: 'route', id: 'recover' },
          groupName: 'Recover', fromLabel: 'Claude', toLabel: 'Codex', crossEngine: true, crossLocation: true,
          target: { agentKind: 'codex', providerId: 'prov-a', model: 'big', agentDeviceId: null } };
      },
    }),
  });
  await f.task(id, { agentKind: 'codex' });
  await f.database.drizzle.update(sessions).set({ permissionMode: 'auto', scheduledModelBaseline: rawBaseline }).where(eq(sessions.id, id));
  const runtime = f.runtime(id, { agentKind: 'codex', usage: { contextWindow: WINDOWS.big } });
  runtime.setFastMode = async () => {};
  runtime.stablePermissionModeState = { mode: 'auto' };
  runtime.setPermissionMode = async mode => { runtime.stablePermissionModeState = { mode }; };

  await f.selection.applyPendingAgentSwitch(id);

  const row = await f.row(id);
  assert.equal(row.scheduledModelBaseline, null);
  assert.equal(row.permissionMode, 'ask');
  assert.equal(runtime.stablePermissionModeState.mode, 'ask');
  assert.equal(sessionPatchEvents(f, id).findLast(event => Object.hasOwn(event.patch, 'permissionMode'))?.patch.permissionMode, 'ask');
});

test('Host moves a task off a source turned off in an auto route, counts the pick, explains it, and stays quiet when nothing else can take over', { timeout: 30_000 }, async t => {
  const id = 'host-source-disabled';
  const notes = [];
  const committed = [];
  let decision = {
    action: 'switch', cause: 'source-disabled', selection: { type: 'route', id: 'src:auto' },
    groupName: 'OpenAI Auto', fromLabel: 'Big · prov-a', toLabel: 'Big · prov-b', fromSource: 'Provider A', decisionId: 'pick-1',
    crossEngine: false, crossLocation: false,
    target: { agentKind: 'cc', providerId: 'prov-b', model: 'big', agentDeviceId: null },
  };
  const f = await fixture(t, {
    createDbMessage: async (sessionId, message) => { notes.push([sessionId, message.agentMeta?.pluginModelRoute]); },
    modelGroups: readTask => ({
      projectBinding: () => null,
      readBeforeSendSessionRow: readTask,
      describeTurnSwitchCause: (cause, detail) => `${cause}:${detail?.source}`,
      commitTurnRoutePick: decisionId => { committed.push(decisionId); },
      evaluateTurnRouting: async () => decision,
    }),
  });
  await f.task(id);

  await f.selection.applyPendingAgentSwitch(id);
  assert.equal((await f.row(id)).providerId, 'prov-b');
  assert.deepEqual(committed, ['pick-1']);
  assert.deepEqual(notes.at(-1), [id, {
    pluginName: 'OpenAI Auto', outcome: 'routed', modelName: 'Big · prov-b',
    reason: 'source-disabled:Provider A', source: 'model-group',
  }]);

  const notesBeforeKeep = notes.length;
  decision = { action: 'keep', reason: 'no-alternative' };
  await f.selection.applyPendingAgentSwitch(id);
  assert.equal((await f.row(id)).providerId, 'prov-b');
  assert.deepEqual(committed, ['pick-1']);
  assert.equal(notes.length, notesBeforeKeep);
});

test('Host can recover an ACP companion task to a built-in engine without enabling ACP automation targets', { timeout: 30_000 }, async t => {
  const id = 'companion-acp-recovery';
  let target = { agentKind: 'acp', providerId: 'acp-plugin:fixture:healthy', model: 'online-model', agentDeviceId: null };
  const f = await fixture(t, {
    modelGroups: readTask => ({
      projectBinding: () => null,
      readBeforeSendSessionRow: readTask,
      describeTurnSwitchCause: () => 'Current source unavailable',
      evaluateTurnRouting: async (_sessionId, _current, turn) => ({
        action: 'switch', cause: 'preflight-unavailable', selection: turn.overrideSelection,
        groupName: 'Recover', fromLabel: 'Offline', toLabel: 'Healthy', crossEngine: true, crossLocation: false,
        target,
      }),
    }),
  });
  await f.task(id, { agentKind: 'acp', model: 'offline-model' });
  await f.database.drizzle.update(sessions).set({ source: 'bot', providerId: 'acp-plugin:fixture:offline' }).where(eq(sessions.id, id));

  const profiles = await readAcpSessionRuntimeProfiles(id, f.liveSession);
  assert.equal(profiles?.effective.agentKind, 'acp');
  assert.equal(await f.selection.recoverBoundScheduleModelGroup(id, 'recover', { assertCurrent() {} }), false);
  assert.equal((await f.row(id)).model, 'offline-model');
  target = { agentKind: 'cc', providerId: 'prov-a', model: 'big', agentDeviceId: null };
  assert.equal(await f.selection.recoverBoundScheduleModelGroup(id, 'recover', { assertCurrent() {} }), true);
  const row = await f.row(id);
  assert.equal(row.agentKind, 'cc');
  assert.equal(row.providerId, 'prov-a');
  assert.equal(row.model, 'big');
  assert.equal(row.agentDeviceId, null);
});

test('a rejected Codex tool switch reports unknown usage once and leaves the original session available', async t => {
  const id = 'codex-tool-switch';
  const f = await fixture(t, { dbAgentKind: 'codex', providerViews: VIEWS.map(view => ({
    ...view, agents: ['codex'], routing: { codex: {} }, models: { codex: [model('big'), model('small')] },
  })) });
  await f.task(id, { agentKind: 'codex' });
  const live = f.runtime(id, { agentKind: 'codex', inTurn: true, usage: { contextTokens: 0, contextWindow: WINDOWS.big } });
  await f.database.drizzle.update(sessions).set({
    sdkSessionId: 'native-history', lastTurnEndedAt: Date.now(), contextWindow: WINDOWS.big,
  }).where(eq(sessions.id, id));
  const staged = await f.selection.setSessionRuntimeForControl({
    targetSessionId: id, expectedGeneration: 0,
    patch: { harness: 'codex', model: 'small', providerId: 'prov-b' },
  }, () => {});
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(f.selection.pendingSwitches.get(id)?.runtimeSource, 'agent');
  live.isTurnRunning = () => false;
  await assert.rejects(f.selection.applyPendingAgentSwitch(id), { code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
  assert.equal(f.selection.pendingSwitches.get(id), undefined);
  assert.equal(intentOf(f), null);
  await f.selection.applyPendingAgentSwitch(id);
  const row = await f.row(id);
  assert.equal(row.model, 'big');
  assert.equal(row.providerId, 'prov-a');
  assert.equal(row.sdkSessionId, 'native-history');
  assert.equal(f.liveSession(id), live);
  assert.deepEqual(live.setModelCalls, []);
});

test('Host Worker runtime stages a local built-in switch from ACP for the next send', { timeout: 30_000 }, async t => {
  const id = 'worker-source-changed';
  const f = await fixture(t);
  await f.task(id, { agentKind: 'acp', model: 'offline-model' });
  await f.database.drizzle.update(sessions).set({
    providerId: 'acp-plugin:fixture:offline', permissionMode: 'auto', orcaRole: 'worker',
  }).where(eq(sessions.id, id));
  const originalMessage = { id: randomUUID(), clientId: 'original-dispatch', sessionId: id, role: 'user',
    content: 'Continue work in this directory', createdAt: Date.now() };
  await f.database.drizzle.insert(messages).values(originalMessage);
  const before = await f.row(id);
  const workFile = path.join(before.workingDir, 'in-progress.txt');
  writeFileSync(workFile, 'in-progress edits');
  const input = { targetSessionId: id, expectedGeneration: 0,
    patch: { harness: 'claude-code', agentDeviceId: null, model: 'big', providerId: 'prov-a' } };

  const rejected = await f.selection.setOrcaWorkerRuntime({
    ...input, patch: { ...input.patch, model: 'missing-model' },
  }, () => {});
  assert.equal(rejected.ok, false);
  assert.equal(rejected.errorCode, 'ROUTE_UNAVAILABLE', JSON.stringify(rejected));
  assert.match(rejected.message, /missing-model/);
  assert.equal(f.selection.pendingSwitches.get(id), undefined);
  assert.deepEqual(await f.row(id), before);

  const accepted = await f.selection.setOrcaWorkerRuntime(input, () => {});
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.effectiveBoundary, 'next_send');
  assert.equal(accepted.effectiveProfile.agentKind, 'acp');
  assert.equal(accepted.pendingMutation?.profile.agentKind, 'claude-code');
  assert.deepEqual(await f.row(id), before);
  await f.selection.applyPendingAgentSwitch(id);
  const after = await f.row(id);
  assert.equal(after.id, before.id);
  assert.equal(after.agentKind, 'cc');
  assert.equal(after.model, 'big');
  assert.equal(after.providerId, 'prov-a');
  assert.equal(after.workingDir, before.workingDir);
  assert.equal(after.permissionMode, before.permissionMode);
  assert.equal(after.orcaRole, before.orcaRole);
  const [stored] = await f.database.drizzle.select().from(messages).where(eq(messages.id, originalMessage.id));
  assert.equal(stored.sessionId, id);
  assert.equal(stored.content, originalMessage.content);
  assert.equal(readFileSync(workFile, 'utf8'), 'in-progress edits');
});

test('pin: /sessions/update uses owner time for private topics without touching task summaries', { timeout: 30_000 }, async t => {
  const pinned = [];
  const f = await fixture(t, { onPinned: id => pinned.push(id) });
  const db = f.database.drizzle;
  await archivedTask(f, 'root', { status: 'active', source: 'bot', lane: 'canonical' });
  await db.update(botProfiles).set({ canonicalSessionId: 'root' }).where(eq(botProfiles.id, 'bot-root'));
  await db.insert(messages).values({
    id: 'anchor', sessionId: 'root', clientId: 'anchor', role: 'user', content: JSON.stringify('原消息'), createdAt: 10,
  });
  await archivedTask(f, 'topic', { status: 'active', source: 'bot' });
  await db.insert(botSessionLinks).values({
    id: 'link-topic', botId: 'bot-root', sessionId: 'topic', role: 'thread', routeKey: 'dm-thread:root:anchor', createdAt: 11,
  });
  await db.update(sessions).set({ summary: '已有摘要' }).where(eq(sessions.id, 'topic'));
  const changes = () => f.events.filter(e => e.type === 'session_changed' && e.sessionId === 'topic').map(e => e.patch);
  const start = Date.now();
  const first = await f.update('topic', { pinnedAt: '2099-01-01T00:00:00.000Z' });
  assert.ok(Date.parse(first.pinnedAt) >= start && Date.parse(first.pinnedAt) <= Date.now());
  assert.equal(first.summary, '已有摘要');
  assert.equal((await f.update('topic', { pinnedAt: new Date(0).toISOString() })).pinnedAt, first.pinnedAt);
  await f.update('topic', { pinnedAt: null });
  await f.update('topic', { pinnedAt: null });
  await db.update(messages).set({ rewindAt: 12 }).where(eq(messages.id, 'anchor'));
  await assert.rejects(f.update('topic', { pinnedAt: new Date().toISOString() }), { code: 'PRECONDITION_FAILED' });
  const row = await f.row('topic');
  assert.equal(row.pinnedAt, null);
  assert.equal(row.updatedAt, 1);
  assert.equal(row.summary, '已有摘要');
  assert.deepEqual(changes(), [{ pinnedAt: first.pinnedAt }, { pinnedAt: null }]);
  assert.deepEqual(pinned, []);
});

test('pin: pinning through /sessions/update asks for the card summary once, unpinning does not, and a failing request leaves the update applied', { timeout: 30_000 }, async t => {
  const pinned = [];
  let failNext = false;
  const f = await fixture(t, { onPinned: id => {
    pinned.push(id);
    if (failNext) throw new Error('summary trigger failed');
  } });
  await f.task('pin-a');
  await f.update('pin-a', { pinnedAt: new Date(5000).toISOString() });
  assert.deepEqual(pinned, ['pin-a']);
  await f.update('pin-a', { title: 'Renamed while pinned' });
  await f.update('pin-a', { pinnedAt: null });
  assert.deepEqual(pinned, ['pin-a']);
  failNext = true;
  await f.update('pin-a', { pinnedAt: new Date(6000).toISOString() });
  assert.deepEqual(pinned, ['pin-a', 'pin-a']);
  assert.equal((await f.row('pin-a')).pinnedAt, 6000);
});


test('idle archive protects Slack Hook sessions with a desktop source at scan and commit', async t => {
  const f = await fixture(t);
  const id = 'idle-slack-hook';
  await archivedTask(f, id, { status: 'active' });
  await f.database.drizzle.update(sessions).set({ lastActivityAt: 1, source: 'desktop', imChannel: null })
    .where(eq(sessions.id, id));
  const guard = () => {
    const now = Date.now();
    return f.database.queryOne(IDLE_ARCHIVE_GUARD_SQL, [id, now, now]);
  };
  assert.ok(await guard());
  await f.database.drizzle.update(sessions).set({ imChannel: 'slack' }).where(eq(sessions.id, id));
  const row = await f.database.queryOne(`${ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`, [id]);
  assert.ok(row.attached);
  assert.ok(!await guard());
});

test('idle archive protects active snoozed sessions at scan and commit while allowing expired snoozes', async t => {
  const f = await fixture(t);
  const id = 'idle-snoozed';
  await archivedTask(f, id, { status: 'active' });
  const idle = { ready: true, viewed: new Set(), drafts: new Set(), remoteUnknown: false };
  const indefinite = Date.parse('9999-12-31T23:59:59.999Z');
  const guard = now => f.database.queryOne(IDLE_ARCHIVE_GUARD_SQL, [id, now, now]);

  await f.database.drizzle.update(sessions)
    .set({ lastActivityAt: 1, snoozedUntil: indefinite, snoozedAt: 100, userSendAt: 50, source: 'desktop' })
    .where(eq(sessions.id, id));
  const now = Date.now();
  const indefiniteRow = await f.database.queryOne(`${ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`, [id]);
  assert.equal(taskArchiveKeepReason(indefiniteRow, { now, days: 7, protection: idle, busy: false }), 'snoozed');
  assert.ok(!await guard(now));

  await f.database.drizzle.update(sessions)
    .set({ snoozedUntil: now + 60_000, snoozedAt: 100, userSendAt: null })
    .where(eq(sessions.id, id));
  const timedRow = await f.database.queryOne(`${ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`, [id]);
  assert.equal(taskArchiveKeepReason(timedRow, { now, days: 7, protection: idle, busy: false }), 'snoozed');
  assert.ok(!await guard(now));

  await f.database.drizzle.update(sessions)
    .set({ snoozedUntil: now - 1, snoozedAt: 100, userSendAt: null })
    .where(eq(sessions.id, id));
  const expiredRow = await f.database.queryOne(`${ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`, [id]);
  assert.equal(taskArchiveKeepReason(expiredRow, { now, days: 7, protection: idle, busy: false }), null);
  assert.ok(await guard(now));
});

test('idle archive SQL guard protects borrowed managed worktrees across POSIX and Windows paths', async t => {
  const f = await fixture(t);
  const id = 'idle-borrowed-wt';
  await archivedTask(f, id, { status: 'active' });
  const idle = { ready: true, viewed: new Set(), drafts: new Set(), remoteUnknown: false };
  const now = Date.now();
  const checkPath = async workingDir => {
    await f.database.drizzle.update(sessions)
      .set({ lastActivityAt: 1, source: 'desktop', workingDir, worktreePath: null, remoteHostId: null })
      .where(eq(sessions.id, id));
    const row = await f.database.queryOne(`${ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`, [id]);
    const keep = taskArchiveKeepReason(row, { now, days: 7, protection: idle, busy: false });
    const guardRow = await f.database.queryOne(IDLE_ARCHIVE_GUARD_SQL, [id, now, now]);
    return { keep, allowed: Boolean(guardRow) };
  };

  for (const dir of [
    '/repo/.cindy-worktrees/wt-1',
    '/repo/.cindy-worktrees/wt-1/src',
    '/repo/.xdt-worktrees/legacy',
    'C:\\Repo\\.cindy-worktrees\\wt-2\\sub',
    'C:/Repo/.CINDY-WORKTREES/wt-3',
    '\\\\?\\C:\\Repo\\.cindy-worktrees\\wt-4',
    '\\\\Server\\Share\\Repo\\.cindy-worktrees\\wt-5',
  ]) {
    assert.deepEqual(await checkPath(dir), { keep: 'worktree', allowed: false }, dir);
  }

  for (const dir of [
    '/repo/app',
    '/repo/.cindy-worktrees',
    '/repo/.cindy-worktrees/wt-1/..',
    '/repo/.cindy-worktrees-backup/wt-1',
    '/repo/.CINDY-WORKTREES/wt-1',
  ]) {
    assert.deepEqual(await checkPath(dir), { keep: null, allowed: true }, dir);
  }
});
