import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { buildRegistry, type Catalog, type CatalogModel, type Provider } from '@cindy/model-providers';
import { acquireHostAdmission } from '../../../../packages/maker-core/src/handover-gate.js';
import { activeOwnerScopeKey, commitVolatileAppSession, LOCAL_DATA_OWNER_ID, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { GhostCardActionDispatcher } from '../../../desktop/src/main/cindy-brain/cardActionDispatch.js';
import { CardActionPendingTracker } from '../../../desktop/src/main/cindy-brain/cardActionPending.js';
import { getGhostCard, upsertGhostCard } from '../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { isPluginHostToolSharedGuestCaller } from '../../../desktop/src/main/cindy-brain/hostToolSlot.js';
import { isSharedGuestTurnActive } from '../../../desktop/src/main/maker-host/sharedGuestTurnRegistry.js';
import { readGhostErrandSessionId, writeGhostErrandSessionId, writePluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import {
  getPersistedInputClientIds, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createPluginTaskSession } from '../../../desktop/src/main/localDb/ipc/pluginWorkspaceSessions.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { getActiveCatalog, setActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { setNewMakerDraftCache } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { ghostInstallApprovalToken, type GhostPipeEventPush } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostSessionReader } from '../agent/companion-assembly.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostSessionHandoff } from '../agent/session-handoff.js';
import { getHostNewMakerDefaultsByVendor } from '../agent/remote-draft-preferences.js';
import type { CardDeliveryPorts } from '../agent/wave4/plugin43/cardDelivery.js';
import { bindPluginTaskCreation } from '../assembly/plugin-task-creation.js';
import { createHostAttachments } from '../attachments.js';
import { createHostMessageStore } from '../message-store.js';
import { createHostGhostManager } from '../plugins-installed.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHeadlessPluginSandbox } from './chromium-sandbox.js';
import { createHostPluginRuntime } from './runtime.js';

const call = 'agent-card';
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };
const HOLD_MESSAGE = 'HOST_PROFILE_IN_USE_BY_DESKTOP: agent hold';
const route = { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'medium', fastMode: false } as const;
const OWN_PROVIDER = 'own-anthropic';
type CardAction = Extract<GhostPipeEventPush, { name: 'card-action' }>;
type FakeMaker = ReturnType<typeof createFakeMaker>;
type LiveSession = NonNullable<ReturnType<FakeMaker['getSession']>> & {
  sent: string[];
  instanceId: string;
  generation: number;
  emit(event: unknown): void;
  getCurrentTurnOrigin(): unknown;
};

function catalog() {
  const model = (id: string, extra: Partial<CatalogModel> = {}): CatalogModel => ({
    id, name: id, contextWindow: 200_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', ...extra,
  });
  const provider: Provider = {
    id: 'xd', name: 'Cindy AI', source: 'builtin', agents: ['claude-code'], auth: { method: 'apiKey' },
    routing: { 'claude-code': { wireProtocol: 'anthropic-messages', authStrategy: 'api_key' } as never },
    models: { 'claude-code': [model(route.model, { supportsFastMode: true })] },
  };
  const own: Provider = { ...provider, id: OWN_PROVIDER, name: 'Own Anthropic' };
  const value = { providers: [provider, own] } as Catalog;
  return { value, views: buildRegistry(value, { xd: true, [OWN_PROVIDER]: true }, {}, { disabledModels: {}, disabledProviders: {} }) };
}

async function migratedDb(file: string) {
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const db = new Database(file);
  loadSqliteVec(db);
  await runMigrations(db, file);
  return db;
}

async function setup(t: TestContext, options: { showTaskPreferences?: false } = {}) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-plugin-agent-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const db = await migratedDb(path.join(profile, 'agent.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, LOCAL_DATA_OWNER_ID);
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });
  const models = catalog();
  const previous = getActiveCatalog();
  setActiveCatalog(models.value);
  t.after(() => setActiveCatalog(previous));
  setSessionOpeningModelAdmission(async body => body);

  const manager = createHostGhostManager({ userDataDir: profile, ownerId: LOCAL_DATA_OWNER_ID });
  cleanup.after(() => manager.disposeNotificationIndex());
  const install = async (version: string, expectedInstalledApproval?: string) => {
    const file = await writeTestCindyPackage(path.join(profile, version + '.cindy'), {
      schemaVersion: 3, minCindyVersion: '0.1.61', id: 'agent-cards', name: 'Agent Cards', kind: 'chip', version,
      entry: 'main.js', card: {}, agent: { background: true, errand: true },
      ...(options.showTaskPreferences === false ? { showTaskPreferences: false } : {}),
      tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
    }, { 'main.js': '' });
    const result = expectedInstalledApproval
      ? await manager.update(file, { namespace: 'local', uiCapabilityApproved: true, expectedInstalledApproval })
      : await manager.install(file, { namespace: 'local', uiCapabilityApproved: true });
    assert.ok('ghost' in result && result.ghost, JSON.stringify(result));
    return result.ghost;
  };
  const ghost = await install('1.0.0');
  const id = installedGhostStoragePart(ghost);

  const state = {
    held: false, writable: true, generation: 1, ownerId: LOCAL_DATA_OWNER_ID as string, handoffWired: true,
    duringRoute: undefined as (() => void) | undefined,
    duringLookup: undefined as (() => void) | undefined,
    duringProviders: undefined as (() => void | Promise<void>) | undefined,
    replyOnLookup: undefined as string | undefined,
  };
  const maker = createFakeMaker();
  const storage = new OwnerSessionStorage({ db: () => client });
  Object.assign(maker, { getSessionMeta: (sessionId: string) => storage.get(sessionId) });
  const hub = { publish() {} };
  const getOwner = getCurrentDbClientSnapshot;
  const newQueue = () => createInputQueue({
    createAttachments: ({ assertCurrent }: { assertCurrent(): void }) => createHostAttachments({ getOwner, assertCurrent }),
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    getPersistedClientIds: getPersistedInputClientIds,
    async admitLocalRoute(opts: { providerId?: string; model?: string }) {
      assert.ok(opts.providerId === route.providerId || opts.providerId === OWN_PROVIDER, opts.providerId);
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
  const queue = newQueue();
  cleanup.after(() => queue.dispose());
  const broadcasts: string[] = [];
  const handoff = createHostSessionHandoff({
    input: queue,
    worktree: {} as never,
    async readProviders() {
      const during = state.duringProviders;
      state.duringProviders = undefined;
      await during?.();
      return models.views;
    },
    agents: () => ['claude-code'],
    hasCindyAiApiKey: () => true,
    isSelfDeviceId: () => false,
    assertProviderExecutionSupported() {},
    broadcastCreated: sessionId => { broadcasts.push(sessionId); },
  });
  const sends: string[] = [];
  const sendWaiters = new Set<() => void>();
  cleanup.after(maker.onSent((sessionId: string) => {
    sends.push(sessionId);
    for (const wake of [...sendWaiters]) wake();
  }));
  const occupancy = await acquireHostAdmission(profile, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  cleanup.after(occupancy.release);

  const pages: { send(message: unknown): Promise<unknown>; crash(): void }[] = [];
  const sent: CardAction[] = [];
  const deliveredTools: Array<{ callId: string; tool: string }> = [];
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: LOCAL_DATA_OWNER_ID, manager, log: log as never, isProfileHeld: () => state.held,
    agentTaskHandoff: () => (state.handoffWired ? handoff : null),
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write() {}, remove: () => true },
    getLoginEmail: () => null,
    getSession(sessionId) {
      const lookup = state.duringLookup;
      state.duringLookup = undefined;
      lookup?.();
      const session = maker.getSession(sessionId) as LiveSession | null;
      const reply = state.replyOnLookup;
      if (session && reply !== undefined) {
        state.replyOnLookup = undefined;
        queueMicrotask(() => finish(session, reply));
      }
      return (session ?? undefined) as never;
    },
    invalidateFileConfirmations() {}, requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({
      localAgents: () => ['claude-code'],
      localViews: async () => { state.duringRoute?.(); return models.views; },
    }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish() {},
    createSandbox(ports) {
      const base = createHeadlessPluginSandbox(ports);
      return {
        ...base,
        adapter: { create(source) {
          let onGone: ((details: { reason: string }) => void) | null = null;
          pages.push({
            send: message => ports.send(source, message),
            crash: () => onGone?.({ reason: 'crashed' }),
          });
          return {
            load: async () => {},
            destroy() {},
            crashForTest() {},
            onGone(listener) { onGone = listener; },
          };
        } },
        deliver(key, message) {
          if (message && typeof message === 'object' && (message as { type?: unknown }).type === 'tool-call') {
            deliveredTools.push({
              callId: String((message as { callId?: unknown }).callId ?? ''),
              tool: String((message as { tool?: unknown }).tool ?? ''),
            });
            return Promise.resolve(true);
          }
          return base.deliver(key, message);
        },
        acceptGatewayDelivery(key, message) {
          assert.equal(key, id);
          sent.push(message as CardAction);
          return true;
        },
      };
    },
  });
  cleanup.after(() => runtime.close());
  const created: string[] = [];
  bindPluginTaskCreation({
    profileDir: profile, admission: occupancy.admission, inputQueue: queue,
    taskWriteAdmission: {
      readOwnerStamp: () => ({ dataOwnerId: state.ownerId, ownerGeneration: state.generation }),
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => queue.profileHoldGeneration(),
      assertWritable() { if (queue.isHeldForDesktop() || !state.writable) throw new Error('held'); },
    },
  }, { current: () => true, plugins: () => runtime, sessionCreated: sessionId => { created.push(sessionId); } });

  const card = runtime.mountCardDelivery((ports: CardDeliveryPorts) => {
    const pending = new CardActionPendingTracker({
      now: Date.now, newClickId: () => randomUUID().replaceAll('-', ''),
      setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: timer => clearTimeout(timer as NodeJS.Timeout),
      onChange: change => ports.publish(change),
    });
    const dispatcher = new GhostCardActionDispatcher({
      resolveLiveInfo: key => ports.cards.callInfoOf(key),
      resolvePersistedCard: key => getGhostCard(key),
      reopenForAction: (key, info) => ports.cards.reopenForAction(key, info),
      getGhost: ports.getGhostReadOnly, pending,
      isRunning: key => !!ports.generation(key), wake: target => ports.wake(target, runtime.assertCurrent),
      issueUserActionToken: ports.issueUserActionToken,
      onActivityStart: (...args) => { ports.activity(...args)(); },
      sendToGhost(key, event) { assert.ok(ports.send(key, ports.generation(key)!, event)); },
    });
    return {
      ports, pending, dispatcher,
      acknowledge: (_key: string, _generation: object, payload: unknown) => pending.acknowledge(_key, payload),
      updated() {}, retire() { pending.clear(); }, close() { pending.clear(); },
    };
  }).receiver;
  cleanup.after(() => card.pending.clear());

  async function task(title = 'Card task', providerId: string = route.providerId) {
    return createPluginTaskSession({
      ghostId: id, title, agentKind: route.agentKind, model: route.model, providerId,
      effort: route.effort, fastMode: route.fastMode, permissionMode: 'plan',
    });
  }
  async function click(sessionId: string, page = 0) {
    await upsertGhostCard({ callId: call, ghostId: id, sessionId, height: 100, v: sent.length + 1, updatedAt: Date.now(),
      html: '<button data-ghost-action="go" data-ghost-pending-label="Working">Go</button>' });
    card.pending.clear();
    assert.deepEqual(await card.dispatcher.dispatch(call, 'go'), { ok: true });
    const action = sent.at(-1)!;
    assert.ok(action.userActionToken && pages[page]);
    return action.userActionToken;
  }
  const send = (payload: Record<string, unknown>, page = 0) => pages[page]!.send(payload);
  const agent = (overrides: Record<string, unknown>) => send({
    type: 'agent-request', mode: 'continue', promptTemplate: 'Card says: {{user_message}}', userMessage: 'go', ...overrides,
  });
  const live = (sessionId: string) => maker.getSession(sessionId) as LiveSession | null;
  const userMessages = (sessionId: string) => db.prepare(
    "SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY created_at",
  ).all(sessionId) as { content: string }[];
  return {
    db, id, ghost, runtime, queue, maker, state, pages, sent, deliveredTools, created, install, task, click, send, agent, live, userMessages,
    sends, broadcasts,
    sessionIds: () => (db.prepare('SELECT id FROM sessions').all() as { id: string }[]).map(row => row.id).sort(),
    async idle(sessionId: string) {
      const deadline = Date.now() + 8_000;
      while (queue.isTurnRunning(sessionId) !== false || queue.isTurnRecovering(sessionId) !== false
        || queue.hasPendingQueuedWork(sessionId) !== false) {
        assert.ok(Date.now() < deadline, 'task did not settle');
        // real-wait: the executor settles a finished turn asynchronously after the done event.
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    },
    async started(count: number) {
      const deadline = Date.now() + 8_000;
      while (sends.length < count) {
        assert.ok(Date.now() < deadline, `expected ${count} model sends, saw ${sends.length}`);
        await new Promise<void>(resolve => {
          const wake = () => { sendWaiters.delete(wake); clearTimeout(timer); resolve(); };
          // real-wait: the input queue starts the accepted turn asynchronously after the receipt returns.
          const timer = setTimeout(wake, 100);
          sendWaiters.add(wake);
        });
      }
      return sends[count - 1]!;
    },
  };
}

function assertFromPlugin(id: string, actual: string[], texts: string[]) {
  assert.equal(actual.length, texts.length);
  actual.forEach((sent, index) => {
    assert.ok(sent.startsWith('[消息来源]') && sent.includes(`「Agent Cards」(plugin_id: ${id})`), sent);
    assert.ok(sent.endsWith('\n\n' + texts[index]), sent);
  });
}

function finish(session: LiveSession, text: string) {
  const identity = { sessionInstanceId: session.instanceId, sessionTurnGeneration: session.generation,
    turnOrigin: session.getCurrentTurnOrigin(), turnScope: 'foreground' };
  session.emit({ type: 'text', data: { text }, ...identity });
  session.emit({ type: 'done', data: {}, ...identity });
}

test('a card click lets the plugin continue its task once through the Host queue', async t => {
  const f = await setup(t);
  const target = await f.task();
  const token = await f.click(target);

  assert.deepEqual(await f.agent({ userActionToken: token }),
    { ok: true, sessionId: target, mode: 'continue', disposition: 'resumed' });
  assert.equal(await f.started(1), target);
  const session = f.live(target)!;
  assertFromPlugin(f.id, session.sent, ['Card says: go']);
  const [stored] = f.userMessages(target);
  const persisted = JSON.parse(stored!.content);
  assert.equal(persisted.text, 'Card says: go');
  assert.deepEqual({ ...persisted.ghostAgent, ghostVersion: undefined }, {
    schemaVersion: 1, ghostId: f.id, ghostVersion: undefined, mode: 'continue', trigger: 'user-action',
    promptTemplate: 'Card says: {{user_message}}', userMessage: 'go', eventJson: 'null',
  });

  assert.deepEqual(await f.agent({ userActionToken: token }),
    { ok: false, errorCode: 'TOKEN_EXPIRED', message: 'The user action token is missing, used or expired.' });
  assert.equal(session.sent.length, 1);

  const second = await f.click(target);
  const fork = await f.agent({ userActionToken: second, mode: 'fork', title: 'Elsewhere' }) as { ok: boolean; errorCode?: string };
  assert.deepEqual([fork.ok, fork.errorCode], [false, 'FORK_FAILED']);
  assert.deepEqual(await f.agent({ userActionToken: second, userMessage: 'again' }),
    { ok: true, sessionId: target, mode: 'continue', disposition: 'queued' });
  assert.equal(f.queue.hasPendingQueuedWork(target), true);
  finish(session, 'first reply');
  assert.equal(await f.started(2), target);
  assertFromPlugin(f.id, session.sent, ['Card says: go', 'Card says: again']);

  const other = await f.task('Unrelated');
  const unrelated = await f.agent({ trigger: 'background', sessionId: other }) as { ok: boolean; errorCode?: string };
  assert.deepEqual([unrelated.ok, unrelated.errorCode], [false, 'PERMISSION_DENIED']);
  finish(session, 'second reply');
  await f.idle(target);
  assert.deepEqual(await f.agent({ trigger: 'background', sessionId: target, userMessage: 'later' }),
    { ok: true, sessionId: target, mode: 'continue', disposition: 'active' });
  assert.equal(await f.started(3), target);
  const rapid = await f.agent({ trigger: 'background', sessionId: target }) as { ok: boolean; errorCode?: string };
  assert.deepEqual([rapid.ok, rapid.errorCode], [false, 'RATE_LIMITED']);
  assert.equal(JSON.parse(f.userMessages(target).at(-1)!.content).ghostAgent.trigger, 'background');
  assert.equal(f.userMessages(other).length, 0);
  assert.equal(f.live(other), null);
});

test('hold, owner change and plugin replacement stop an agent turn before it writes', async t => {
  const f = await setup(t);
  const target = await f.task();
  const token = await f.click(target);
  f.state.held = true;
  await assert.rejects(f.agent({ userActionToken: token }));
  f.state.held = false;

  const retirements: [string, () => void][] = [
    ['writable', () => { f.state.writable = false; }],
    ['generation', () => { f.state.generation++; }],
    ['account', () => { f.state.ownerId = 'other-account'; }],
    ['queue hold', () => { f.queue.holdForDesktop(HOLD_MESSAGE); }],
    ['profile hold', () => { f.state.held = true; }],
  ];
  for (const [name, retire] of retirements) {
    const fresh = await f.click(target);
    let fired = false;
    f.state.duringLookup = () => { fired = true; retire(); };
    const result = await f.agent({ userActionToken: fresh }) as { ok: boolean; errorCode?: string };
    assert.equal(fired, true, name);
    assert.deepEqual([result.ok, result.errorCode], [false, 'HOST_NOT_READY'], name);
    assert.equal(f.userMessages(target).length, 0, name);
    assert.equal(f.live(target), null, name);
    Object.assign(f.state, { writable: true, generation: 1, ownerId: LOCAL_DATA_OWNER_ID, held: false });
    if (f.queue.isHeldForDesktop()) assert.equal(await f.queue.releaseDesktopHold(), true);
  }

  const stale = await f.click(target);
  const next = await f.install('2.0.0', ghostInstallApprovalToken(f.ghost.approval));
  assert.equal(installedGhostStoragePart(next), f.id);
  await assert.rejects(f.agent({ userActionToken: stale }));
  await f.runtime.builtinChanges.stop(f.id);
  f.runtime.builtinChanges.resume(next);
  const current = await f.click(target, 1);
  const replayed = await f.send({ type: 'agent-request', mode: 'continue', promptTemplate: '{{user_message}}',
    userMessage: 'stale', userActionToken: stale }, 1) as { ok: boolean; errorCode?: string };
  assert.deepEqual([replayed.ok, replayed.errorCode], [false, 'TOKEN_EXPIRED']);
  assert.equal(f.userMessages(target).length, 0);
  assert.deepEqual(await f.send({ type: 'agent-request', mode: 'continue', promptTemplate: '{{user_message}}',
    userMessage: 'fresh', userActionToken: current }, 1), { ok: true, sessionId: target, mode: 'continue', disposition: 'resumed' });
  assert.equal(await f.started(1), target);
  assertFromPlugin(f.id, f.live(target)!.sent, ['fresh']);
  assert.equal(f.userMessages(target).length, 1);
});

test('a card click starts one new task with the card task settings through the Host task service', async t => {
  const f = await setup(t);
  const source = await f.task();
  const token = await f.click(source);

  const result = await f.agent({ userActionToken: token, mode: 'new', title: 'Follow-up' }) as {
    ok: boolean; sessionId: string; mode?: string; disposition?: string };
  assert.deepEqual({ ...result, sessionId: typeof result.sessionId }, {
    ok: true, sessionId: 'string', mode: 'new', disposition: 'created' });
  const fresh = result.sessionId;
  assert.notEqual(fresh, source);
  assert.equal(await f.started(1), fresh);
  assert.deepEqual([...f.queue.listSessionsPreparingHandoffFirstInput()], [fresh]);
  assert.deepEqual(f.broadcasts, [fresh]);
  assert.deepEqual(f.db.prepare(`SELECT title, agent_kind AS agent, model, provider_id AS provider,
    permission_mode AS mode, workspace_kind AS workspace FROM sessions WHERE id = ?`).get(fresh),
  { title: 'Follow-up', agent: 'cc', model: route.model, provider: 'xd', mode: 'plan', workspace: 'dialogue' });
  assertFromPlugin(f.id, f.live(fresh)!.sent, ['Card says: go']);
  const persisted = JSON.parse(f.userMessages(fresh)[0]!.content);
  assert.equal(persisted.ghostAgent.mode, 'new');
  assert.equal(f.userMessages(source).length, 0);

  const replay = await f.agent({ userActionToken: token, mode: 'new' }) as { ok: boolean; errorCode?: string };
  assert.deepEqual([replay.ok, replay.errorCode], [false, 'TOKEN_EXPIRED']);
  assert.deepEqual(f.sessionIds(), [source, fresh].sort());
});

for (const provider of [OWN_PROVIDER, route.providerId]) {
  test(`a new task keeps the card task provider ${provider}`, async t => {
    const f = await setup(t);
    const source = await f.task('Card task', provider);
    const result = await f.agent({ userActionToken: await f.click(source), mode: 'new' }) as { ok: boolean; sessionId: string };
    assert.equal(result.ok, true);
    assert.deepEqual(f.db.prepare('SELECT provider_id AS provider FROM sessions WHERE id = ?').get(result.sessionId), { provider });
  });
}

test('a new task whose card task provider is gone is refused instead of moved to another provider', async t => {
  const f = await setup(t);
  const source = await f.task('Retired provider', 'retired-provider');
  const refused = await f.agent({ userActionToken: await f.click(source), mode: 'new' }) as {
    ok: boolean; errorCode?: string; message?: string };
  assert.deepEqual([refused.ok, refused.errorCode], [false, 'SESSION_UNAVAILABLE']);
  assert.match(refused.message!, /retired-provider/);
  assert.deepEqual(f.sessionIds(), [source]);
  assert.deepEqual([f.broadcasts, f.sends], [[], []]);
});

test('a new task request waits for the Host task service without spending the card token', async t => {
  const f = await setup(t);
  const source = await f.task();
  const token = await f.click(source);
  f.state.handoffWired = false;
  const early = await f.agent({ userActionToken: token, mode: 'new' }) as { ok: boolean; errorCode?: string };
  assert.deepEqual([early.ok, early.errorCode], [false, 'HOST_NOT_READY']);
  assert.deepEqual(f.sessionIds(), [source]);
  f.state.handoffWired = true;
  const later = await f.agent({ userActionToken: token, mode: 'new' }) as { ok: boolean; disposition?: string };
  assert.deepEqual([later.ok, later.disposition], [true, 'created']);
});

test('hold, owner change, write handover and plugin replacement never create a new task', async t => {
  const f = await setup(t);
  const source = await f.task();
  const retirements: [string, () => void][] = [
    ['writable', () => { f.state.writable = false; }],
    ['generation', () => { f.state.generation++; }],
    ['account', () => { f.state.ownerId = 'other-account'; }],
    ['queue hold', () => { f.queue.holdForDesktop(HOLD_MESSAGE); }],
    ['profile hold', () => { f.state.held = true; }],
  ];
  for (const [name, retire] of retirements) {
    const token = await f.click(source);
    let fired = false;
    f.state.duringProviders = () => { fired = true; retire(); };
    const result = await f.agent({ userActionToken: token, mode: 'new' }) as { ok: boolean; errorCode?: string };
    assert.equal(fired, true, name);
    assert.deepEqual([result.ok, result.errorCode], [false, 'HOST_NOT_READY'], name);
    assert.deepEqual(f.sessionIds(), [source], name);
    Object.assign(f.state, { writable: true, generation: 1, ownerId: LOCAL_DATA_OWNER_ID, held: false });
    if (f.queue.isHeldForDesktop()) assert.equal(await f.queue.releaseDesktopHold(), true);
    const spent = await f.agent({ userActionToken: token, mode: 'new' }) as { ok: boolean; errorCode?: string };
    assert.deepEqual([spent.ok, spent.errorCode], [false, 'TOKEN_EXPIRED'], name);
  }
  const before = await f.click(source);
  f.state.held = true;
  await assert.rejects(f.agent({ userActionToken: before, mode: 'new' }));
  f.state.held = false;

  const stale = await f.click(source);
  await f.install('2.0.0', ghostInstallApprovalToken(f.ghost.approval));
  await assert.rejects(f.agent({ userActionToken: stale, mode: 'new' }));
  assert.deepEqual(f.sessionIds(), [source]);
  assert.deepEqual([f.broadcasts, f.sends], [[], []]);
});

test('a new task is never started from a task that runs on another device', async t => {
  const f = await setup(t);
  for (const column of ['agent_device_id', 'remote_host_id']) {
    const source = await f.task(column);
    f.db.prepare(`UPDATE sessions SET ${column} = ? WHERE id = ?`).run('desk-1', source);
    const result = await f.agent({ userActionToken: await f.click(source), mode: 'new' }) as {
      ok: boolean; errorCode?: string; message?: string };
    assert.deepEqual([result.ok, result.errorCode], [false, 'SESSION_UNAVAILABLE'], column);
    assert.match(result.message!, /another device/);
  }
  assert.equal(f.sessionIds().length, 2);
  assert.deepEqual([f.broadcasts, f.sends], [[], []]);
});

test('a submitted errand keeps the plugin busy until its turn ends', async t => {
  const f = await setup(t);
  writePluginTaskConfig(f.id, route);
  await f.click(await f.task());
  const accepted = await f.send({ type: 'agent-errand-request', kind: 'run', task: 'In the background' }) as {
    ok: boolean; jobId: string; status: string };
  assert.deepEqual([accepted.ok, accepted.status], [true, 'running']);
  const errand = await f.started(1);
  assert.equal(f.runtime.isPluginBusy(f.id), true);
  finish(f.live(errand)!, 'Background reply');
  const deadline = Date.now() + 8_000;
  let done = await f.send({ type: 'agent-errand-request', kind: 'query', jobId: accepted.jobId }) as { status?: string };
  while (done.status === 'running') {
    assert.ok(Date.now() < deadline, 'errand did not finish');
    // real-wait: the errand runner settles after the executor reports the finished turn.
    await new Promise(resolve => setTimeout(resolve, 10));
    done = await f.send({ type: 'agent-errand-request', kind: 'query', jobId: accepted.jobId }) as { status?: string };
  }
  assert.equal(done.status, 'done');
  assert.equal(f.runtime.isPluginBusy(f.id), false);
});

test('an errand runs in its own plugin task and hands back the reply', async t => {
  const f = await setup(t);
  writePluginTaskConfig(f.id, route);
  const source = await f.task();
  await f.click(source);
  const run = f.send({ type: 'agent-errand-request', kind: 'run', task: 'Summarize the card', title: 'Card errand', mode: 'wait' });
  const errandSession = await f.started(1);
  assert.equal(readGhostErrandSessionId(f.id), errandSession);
  assert.notEqual(errandSession, source);
  finish(f.live(errandSession)!, 'Errand reply');
  const result = await run as { ok: true; jobId: string; status: string; sessionId: string; text: string };
  assert.deepEqual({ ...result, jobId: typeof result.jobId }, {
    ok: true, jobId: 'string', status: 'done', sessionId: errandSession, text: 'Errand reply',
    agentKind: 'cc', model: route.model,
  });
  assert.deepEqual(f.created, [errandSession]);
  const row = f.db.prepare('SELECT source, title, permission_mode AS mode, provider_id AS provider FROM sessions WHERE id = ?')
    .get(errandSession);
  assert.deepEqual(row, { source: 'plugin', title: 'Card errand', mode: 'plan', provider: 'xd' });
  assert.deepEqual(f.userMessages(errandSession).map(message => message.content), ['Summarize the card']);
  assertFromPlugin(f.id, f.live(errandSession)!.sent, ['Summarize the card']);
  assert.deepEqual(await f.send({ type: 'agent-errand-request', kind: 'query', jobId: result.jobId }), result);
  const again = await f.send({ type: 'agent-errand-request', kind: 'run', task: 'Again' }) as { ok: boolean; errorCode?: string };
  assert.deepEqual([again.ok, again.errorCode], [false, 'RATE_LIMITED']);
});

test('an errand whose reply lands before the runner starts watching still hands it back once', async t => {
  const f = await setup(t);
  writePluginTaskConfig(f.id, route);
  await f.click(await f.task());
  f.state.replyOnLookup = 'Instant reply';
  const result = await f.send({ type: 'agent-errand-request', kind: 'run', task: 'Be quick', mode: 'wait' }) as {
    ok: boolean; status?: string; text?: string; sessionId?: string };
  assert.deepEqual([result.ok, result.status, result.text], [true, 'done', 'Instant reply']);
  assert.equal(result.sessionId, await f.started(1));
  assert.equal(f.state.replyOnLookup, undefined);
});

test('an errand never creates a task or writes its mapping once the Host is held', async t => {
  const f = await setup(t);
  writePluginTaskConfig(f.id, route);
  const source = await f.task();
  await f.click(source);
  f.state.held = true;
  await assert.rejects(f.send({ type: 'agent-errand-request', kind: 'run', task: 'Blocked', mode: 'wait' }));
  f.state.held = false;

  let fired = false;
  f.state.duringRoute = () => { fired = true; f.state.held = true; };
  const result = await f.send({ type: 'agent-errand-request', kind: 'run', task: 'Held', mode: 'wait' }) as {
    ok: boolean; errorCode?: string; message?: string;
  };
  assert.equal(fired, true);
  assert.deepEqual([result.ok, result.errorCode], [false, 'SESSION_UNAVAILABLE']);
  assert.match(result.message!, /paused or handing writes/);
  assert.equal(readGhostErrandSessionId(f.id), null);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.db.prepare('SELECT id FROM sessions').all(), [{ id: source }]);
});

test('an errand whose saved route needs the desktop app is refused without creating a task', async t => {
  const f = await setup(t);
  const source = await f.task();
  await f.click(source);
  writePluginTaskConfig(f.id, { ...route, agentDeviceId: 'desk-1' });
  const remote = await f.send({ type: 'agent-errand-request', kind: 'run', task: 'Remote', mode: 'wait' }) as {
    ok: boolean; errorCode?: string; message?: string;
  };
  assert.deepEqual([remote.ok, remote.errorCode], [false, 'SESSION_UNAVAILABLE']);
  assert.match(remote.message!, /desktop app/);
  assert.equal(readGhostErrandSessionId(f.id), null);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.db.prepare('SELECT id FROM sessions').all(), [{ id: source }]);
});

test('an errand whose saved model left the catalog is refused instead of using another model', async t => {
  const f = await setup(t);
  const source = await f.task();
  await f.click(source);
  writePluginTaskConfig(f.id, { ...route, model: 'claude-retired' });
  const gone = await f.send({ type: 'agent-errand-request', kind: 'run', task: 'Gone', mode: 'wait' }) as {
    ok: boolean; errorCode?: string;
  };
  assert.deepEqual([gone.ok, gone.errorCode], [false, 'SESSION_UNAVAILABLE']);
  assert.equal(readGhostErrandSessionId(f.id), null);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.sends, []);
});

test('an errand ignores an unmigrated legacy pin when showTaskPreferences is false', async t => {
  const f = await setup(t, { showTaskPreferences: false });
  await getHostNewMakerDefaultsByVendor();
  t.after(() => setNewMakerDraftCache({ lastByVendor: {}, fastModeByModel: {}, effortByModel: {} }, activeOwnerScopeKey()));
  setNewMakerDraftCache({
    lastByVendor: {}, fastModeByModel: {}, effortByModel: {},
    selectedRoute: { harness: 'claude', model: route.model, providerId: route.providerId, effort: route.effort, fastMode: false },
  }, activeOwnerScopeKey());
  const cindyPath = ownerScopedUserDataPath('ghost-cindy-prefs.json');
  const legacyJson = JSON.stringify({ overrides: { [f.id]: { 'text.oneshot': 'cat:xd:claude-code:claude-retired' } } });
  await fs.mkdir(path.dirname(cindyPath), { recursive: true });
  await fs.writeFile(cindyPath, legacyJson);
  await f.click(await f.task());
  const run = f.send({ type: 'agent-errand-request', kind: 'run', task: 'Use default model', mode: 'wait' });
  const errandSession = await f.started(1);
  finish(f.live(errandSession)!, 'Opted out reply');
  const result = await run as { ok: boolean; status?: string; model?: string; text?: string };
  assert.deepEqual([result.ok, result.status, result.model, result.text], [true, 'done', route.model, 'Opted out reply']);
  assert.equal(await fs.readFile(cindyPath, 'utf8'), legacyJson);
});

for (const column of ['agent_device_id', 'remote_host_id']) {
  test(`an errand task bound by ${column} is never replaced on the Host`, async t => {
    const f = await setup(t);
    writePluginTaskConfig(f.id, route);
    const source = await f.task();
    await f.click(source);
    const bound = await f.task('Elsewhere errand');
    f.db.prepare(`UPDATE sessions SET ${column} = ? WHERE id = ?`).run('desk-1', bound);
    writeGhostErrandSessionId(f.id, bound);
    const elsewhere = await f.send({ type: 'agent-errand-request', kind: 'run', task: 'Elsewhere', mode: 'wait' }) as {
      ok: boolean; errorCode?: string; message?: string;
    };
    assert.deepEqual([elsewhere.ok, elsewhere.errorCode], [false, 'SESSION_UNAVAILABLE']);
    assert.match(elsewhere.message!, /another device or SSH host/);
    assert.equal(readGhostErrandSessionId(f.id), bound);
    assert.equal(f.userMessages(bound).length, 0);
    assert.deepEqual(f.created, []);
    assert.deepEqual(f.sends, []);
    assert.deepEqual(f.sessionIds(), [source, bound].sort());
  });
}

test('Node Host preserves shared-guest provenance across async errands and background agent turns after parent call settles', async t => {
  const f = await setup(t);
  writePluginTaskConfig(f.id, route);
  const source = await f.task();
  await f.click(source);

  const guestErrandCall = f.runtime.dispatcher.callGhostTool({
    ghostId: f.id,
    tool: 'echo',
    args: {},
    sessionId: 'guest-errand-session',
    sharedGuest: true,
  });
  while (f.deliveredTools.length < 1) await new Promise<void>(resolve => setImmediate(resolve));
  const accepted = await f.send({
    type: 'agent-errand-request',
    kind: 'run',
    task: 'Guest async errand',
    callId: f.deliveredTools[0]!.callId,
  }) as { ok: boolean; jobId: string; status: string };
  assert.deepEqual([accepted.ok, accepted.status], [true, 'running']);
  f.runtime.dispatcher.handleToolResult(f.id, {
    callId: f.deliveredTools[0]!.callId,
    ok: true,
    result: { jobId: accepted.jobId },
  });
  await guestErrandCall;
  const errandSession = await f.started(1);
  assert.equal(f.runtime.dispatcher.hasPendingSharedGuestCallFor(f.id, isSharedGuestTurnActive), true);
  f.pages.at(-1)!.crash();
  await f.click(source, f.pages.length);
  const replacementPage = f.pages.length - 1;
  assert.equal(f.runtime.dispatcher.hasPendingSharedGuestCallFor(f.id, isSharedGuestTurnActive), false);
  assert.equal(f.runtime.pendingCallLookup.hasPendingSharedGuestCallFor(f.id, isSharedGuestTurnActive), true);
  assert.equal(
    isPluginHostToolSharedGuestCaller(f.id, undefined, f.runtime.pendingCallLookup, isSharedGuestTurnActive),
    true,
  );
  finish(f.live(errandSession)!, 'Guest errand reply');
  const deadline = Date.now() + 8_000;
  let done = await f.send({ type: 'agent-errand-request', kind: 'query', jobId: accepted.jobId }, replacementPage) as { status?: string; text?: string };
  while (done.status === 'running') {
    assert.ok(Date.now() < deadline, 'guest errand did not finish');
    // real-wait: the errand runner settles after the executor reports the finished turn.
    await new Promise(resolve => setTimeout(resolve, 10));
    done = await f.send({ type: 'agent-errand-request', kind: 'query', jobId: accepted.jobId }, replacementPage) as { status?: string; text?: string };
  }
  assert.equal(done.status, 'done');
  assert.equal(done.text, 'Guest errand reply');
  assert.equal(f.runtime.pendingCallLookup.hasPendingSharedGuestCallFor(f.id, isSharedGuestTurnActive), true);
  assert.equal(
    isPluginHostToolSharedGuestCaller(f.id, undefined, f.runtime.pendingCallLookup, isSharedGuestTurnActive),
    true,
  );
  f.pages[replacementPage]!.crash();
  await f.click(source, f.pages.length);
  const cleanPage = f.pages.length - 1;
  assert.equal(f.runtime.pendingCallLookup.hasPendingSharedGuestCallFor(f.id, isSharedGuestTurnActive), false);
  assert.equal(
    isPluginHostToolSharedGuestCaller(f.id, undefined, f.runtime.pendingCallLookup, isSharedGuestTurnActive),
    false,
  );

  const guestAgentCall = f.runtime.dispatcher.callGhostTool({
    ghostId: f.id,
    tool: 'echo',
    args: {},
    sessionId: 'guest-agent-session',
    sharedGuest: true,
  });
  while (f.deliveredTools.length < 2) await new Promise<void>(resolve => setImmediate(resolve));
  const bg = await f.send({
    type: 'agent-request', mode: 'continue', promptTemplate: 'Card says: {{user_message}}', userMessage: 'go',
    trigger: 'background', sessionId: source,
  }, cleanPage) as { ok: boolean; sessionId?: string };
  assert.deepEqual([bg.ok, bg.sessionId], [true, source]);
  f.runtime.dispatcher.handleToolResult(f.id, {
    callId: f.deliveredTools[1]!.callId,
    ok: true,
    result: { sessionId: source },
  });
  await guestAgentCall;
  await f.started(2);
  assert.equal(f.runtime.dispatcher.hasPendingSharedGuestCallFor(f.id, isSharedGuestTurnActive), true);
  f.runtime.dispatcher.onRuntimeState(f.id, 'off');
  assert.equal(f.runtime.dispatcher.hasPendingSharedGuestCallFor(f.id, isSharedGuestTurnActive), false);
  assert.equal(f.runtime.pendingCallLookup.hasPendingSharedGuestCallFor(f.id, isSharedGuestTurnActive), true);
  finish(f.live(source)!, 'Guest background reply');
  await f.idle(source);
  assert.equal(f.runtime.pendingCallLookup.hasPendingSharedGuestCallFor(f.id, isSharedGuestTurnActive), false);
});
