import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentEvent } from '@cindy/maker-core';
import { createModelRequestIdentity, MODEL_REQUEST_USAGE } from '@cindy/maker-core/tool-lifecycle';
import { eq } from 'drizzle-orm';
import { chromium } from 'playwright-core';

import { beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp, LOCAL_DATA_OWNER_ID } from '../../../desktop/src/main/appSessionState.js';
import { AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL } from '../../../desktop/src/shared/agentIsland.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { forgetProvisionalSession, markProvisionalSession } from '../../../desktop/src/main/localDb/provisionalSessions.js';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { messageToCamel } from '../../../desktop/src/main/localDb/mapper.js';
import { isFencedStaleTerminalEvent } from '../../../desktop/src/main/maker-ipc/fencedStaleTerminal.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { mountHostPluginEvents } from '../assembly/plugin-events.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createInteractionBroker } from '../agent/interactions.mjs';
import { createHostSessionUpdate } from '../agent/session-update.js';
import { createHostTaskRuntimePlugins } from '../agent/task-runtime-plugins.js';
import { createEventHub, MESSAGE_METADATA_REFRESH } from '../events.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostService } from '../service.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostPluginEvents } from './pluginEventsCore.js';
import { createHostPluginRuntime } from './runtime.js';

interface Delivery { type?: string; topic?: string; name?: string; data?: Record<string, unknown> }
interface Page { delivered: Delivery[]; ping(): Promise<{ id: string }>; onEvent: ((delivery: Delivery) => unknown) | null }
type LiveSession = { id: string; instanceId: string; generation: number; agentKind: string; sent: unknown[];
  ask(request: Record<string, unknown>): Promise<unknown>; emit(event: Record<string, unknown>): void; emitStatus(status: string): void };

const HOLD = 'HOST_PROFILE_IN_USE_BY_DESKTOP: events fixture';
const ALL_TOPICS = ['session', 'turn', 'activity', 'message', 'task-state', 'tool-execution', 'native-recovery'];
const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silent; } };

function substitutePages(t: TestContext) {
  const pages: Page[] = [];
  t.mock.method(chromium, 'launch', async () => {
    const browser = {
      once() {}, isConnected: () => true, async close() {},
      async newContext() {
        return {
          once() {}, on() {}, route() {}, routeWebSocket() {}, async close() {}, browser: () => browser,
          async newPage() {
            let binding: (source: unknown, kind: string, payload?: unknown) => Promise<unknown>;
            let url = '', closed = false;
            const frame = { url: () => url };
            const page = {
              on() {}, isClosed: () => closed, mainFrame: () => frame, route() {}, async close() { closed = true; },
              async exposeBinding(_name: string, handler: typeof binding) { binding = handler; },
              async goto(next: string) { url = next; }, async addScriptTag() {},
              async evaluateHandle() {
                return { async evaluate(_deliver: unknown, envelope: Delivery) {
                  record.delivered.push(envelope);
                  await record.onEvent?.(envelope);
                  return true;
                } };
              },
            };
            const record: Page = { delivered: [], onEvent: null, ping: () => binding({ page, frame }, 'ping') as Promise<{ id: string }> };
            pages.push(record);
            return page;
          },
        };
      },
    };
    return browser;
  });
  return pages;
}

async function fixture(context: TestContext, ownerId = LOCAL_DATA_OWNER_ID, includeOptimizer = false) {
  const t = lifoCleanup(context);
  const pages = substitutePages(context);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-plugin-events-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: root, ownerId: null });
  if (ownerId === LOCAL_DATA_OWNER_ID) commitVolatileAppSession('local', null, true);
  else commitVolatileAppSession('cloud', ownerId, true);
  configureAppDataDir(path.join(root, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, ownerId);
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });

  const manager = createHostGhostManager({ userDataDir: root, ownerId });
  t.after(() => manager.disposeNotificationIndex());
  async function install(id: string, topics: string[]) {
    const archive = await writeTestCindyPackage(path.join(root, id + '.cindy'), {
      schemaVersion: 3, minCindyVersion: '0.1.61', id, name: id, kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
      ...(topics.length ? { subscribe: { topics } } : {}),
      ...(includeOptimizer && id === 'events-bystander' && { subscribe: { hooks: ['will-model-request'], defaultOn: true } }),
      tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object' } }],
    }, { 'main.js': '' });
    const installed = await manager.install(archive, { namespace: 'local', uiCapabilityApproved: true,
      approvedRuntimeDefaultOn: includeOptimizer && id === 'events-bystander' });
    assert.ok('ghost' in installed && installed.ghost, JSON.stringify(installed));
    return installed.ghost;
  }
  const listener = await install('events-listener', ALL_TOPICS);
  const bystander = await install('events-bystander', []);
  const turnsOnly = await install('events-turns', ['turn']);

  const hub = createEventHub();
  const runtime = await createHostPluginRuntime({
    profileDir: root, ownerId, manager, log: silent, isProfileHeld: () => false,
    assets: { bridgeSource: '', executablePath: undefined, nodeWorker: '', libraryWorker: '', close: async () => {} },
    credentials: { read: () => null, write() {}, remove: () => true }, getLoginEmail: () => null, getSession: () => undefined,
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }), invalidateFileConfirmations() {},
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish: (channel, payload, ownerStamp) => { hub.publish({ type: 'plugin_push', channel, payload, ownerStamp }); },
  });
  t.after(() => runtime.close());
  let subscriptions = 0;
  const counted: Parameters<typeof mountHostPluginEvents>[1] = { subscribe(listener) {
    const off = hub.subscribe(listener);
    subscriptions += 1;
    return () => { subscriptions -= 1; return off(); };
  } };
  mountHostPluginEvents(runtime, counted);
  const mounted = mountHostPluginEvents(runtime, counted);

  const maker = createFakeMaker();
  const createSession = maker.createSession.bind(maker);
  maker.createSession = async options => {
    const session = await createSession(options);
    return Object.assign(session, { setInteractionListener(listener: LiveSession['ask']) { Object.assign(session, { ask: listener }); } });
  };
  const broker = createInteractionBroker({ hub });
  const taskPlugins = createHostTaskRuntimePlugins({ getMaker: () => maker as never, pluginHost: runtime.taskPlugins, ...mounted.task,
    selection: { readSessionRuntimeProfiles: async () => new Map(), applyPluginRoute: async () => { throw new Error('unused'); },
      getPendingSwitchIntent: () => undefined } as never,
    publish: event => { hub.publish(event); }, log: silent });
  const queue = createInputQueue({
    hub, interactions: broker, getOwner: getCurrentDbClientSnapshot, readOwnerStamp: getActiveDataOwnerPushStamp, getMaker: () => maker,
    getTaskRuntimePlugins: () => taskPlugins,
    readSession: async (id: string) => ({ id, status: 'active', agentKind: 'codex', model: 'stored-model', providerId: 'xd',
      workingDir: root, permissionMode: 'ask', planModeEnabled: false }),
    persistMessage: async () => {}, readAuthorizationHistory: async () => [], sent: () => {}, admitLocalRoute: async () => {},
  } as never);
  t.after(() => queue.dispose());

  async function addTask(id: string, fields: Partial<typeof sessions.$inferInsert> = {}) {
    await client.drizzle.insert(sessions).values({ id, title: id, workingDir: '/work/' + id, agentKind: 'codex', source: 'desktop',
      status: 'active', createdAt: 1, updatedAt: 1, ...fields }).run();
  }
  await addTask('task');
  await addTask('worker', { orcaRole: 'worker' });

  await runtime.reconcile();
  await context.waitFor(() => assert.equal(pages.length, 3), { timeout: 10_000 });
  const owners = new Map<string, Page>();
  await context.waitFor(async () => {
    for (const page of pages) owners.set((await page.ping()).id, page);
    assert.equal(owners.size, 3);
  }, { timeout: 10_000 });
  const page = (ghost: typeof listener) => owners.get(installedGhostStoragePart(ghost))!;
  const names = (ghost: typeof listener, topic?: string) => page(ghost).delivered
    .filter(item => item.type === 'event' && (!topic || item.topic === topic)).map(item => item.name);
  const events = (topic: string) => page(listener).delivered.filter(item => item.type === 'event' && item.topic === topic);

  async function send(id: string, text: string) {
    const before = (maker.getSession(id) as LiveSession | null)?.sent.length ?? 0;
    await queue.enqueue(id, { clientId: text, text });
    await context.waitFor(() => assert.equal((maker.getSession(id) as LiveSession | null)?.sent.length, before + 1), { timeout: 10_000 });
    return maker.getSession(id) as unknown as LiveSession;
  }
  const stamp = (session: LiveSession) => ({ source: session.agentKind, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
  const running = (session: LiveSession, isRunning = true) => session.emit({ type: 'status', data: { isRunning }, ...stamp(session) });
  const done = (session: LiveSession) => session.emit({ type: 'done', data: { result: 'answer' }, ...stamp(session) });
  const activity = (list: Array<Record<string, unknown>>) => hub.publish({ type: 'plugin_push', channel: AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL,
    payload: list.map(item => ({ phase: 'working', currentTurnActive: true, startedAtMs: 1, lastActivityAtMs: 1, currentActionSummary: 'secret step',
      attention: false, workflow: null, turnGeneration: 1, gracefulStopState: null, source: 'desktop', ...item })) });

  return { t, root, client, hub, mounted, subscriptions: () => subscriptions, manager, runtime, maker, queue, broker, listener, bystander, turnsOnly, page, names, events, addTask, send, running, done, stamp, activity,
    // real-wait: the absence of a plugin event has no event to await.
    settle: () => delay(150) };
}

test('a task created, renamed and archived on the Host reaches the subscribed plugin exactly once', async t => {
  const f = await fixture(t);
  f.hub.publish({ type: 'session_changed', action: 'create', sessionId: 'task' });
  f.hub.publish({ type: 'session_created', sessionId: 'task', workdir: '/work/task' });
  await t.waitFor(() => assert.deepEqual(f.names(f.listener, 'session'), ['did-session-created']));
  f.hub.publish({ type: 'session_changed', sessionId: 'task', patch: { title: 'Renamed' } });
  await t.waitFor(() => assert.equal(f.names(f.listener, 'session').length, 2));
  f.hub.publish({ type: 'session_changed', sessionId: 'task', status: 'archived', patch: { status: 'archived' } });
  f.hub.publish({ type: 'session_changed', sessionId: 'task', status: 'archived', patch: { updatedAt: 9 } });
  await t.waitFor(() => assert.equal(f.names(f.listener, 'session').length, 3));
  await f.settle();
  assert.deepEqual(f.events('session').map(item => [item.name, item.data]), [
    ['did-session-created', { sessionId: 'task', workdir: '/work/task' }],
    ['did-session-updated', { sessionId: 'task', changes: { title: 'Renamed' }, workdir: '/work/task' }],
    ['did-session-archived', { sessionId: 'task', workdir: '/work/task' }],
  ]);
  assert.deepEqual(f.events('task-state').map(item => item.data), [{ sessionId: 'task', state: { status: 'archived' } }]);
  assert.deepEqual(f.names(f.bystander), []);
  assert.deepEqual(f.names(f.turnsOnly), []);
});

test('one plugin runtime listens once and stops listening when it closes', async t => {
  const f = await fixture(t);
  assert.equal(f.subscriptions(), 1);
  await f.runtime.close();
  assert.equal(f.subscriptions(), 0);
  const late = createHostPluginEvents({ taskPlugins: f.runtime.taskPlugins, tracksActivity: false, log: silent, plugins: () => [],
    ownerStamp: getActiveDataOwnerPushStamp, ownerScope: { capture: () => 1, isCurrent: () => true, isStable: () => true } });
  late.dispose();
  late.attach(() => assert.fail('a closed runtime must not start listening'));
});

test('closing the plugin runtime waits for the plugin lookup an event started, so nothing is written afterwards', async t => {
  const f = await fixture(t);
  const scan = f.manager.listNotificationCandidatesAsync.bind(f.manager);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let scanning = 0;
  t.mock.method(f.manager, 'listNotificationCandidatesAsync', async () => {
    scanning += 1;
    await held;
    try { return await scan(); } finally { scanning -= 1; }
  });
  f.hub.publish({ type: 'session_created', sessionId: 'task', workdir: '/work/task' });
  await t.waitFor(() => assert.equal(scanning, 1));
  let closed = false;
  const closing = f.runtime.close().then(() => { closed = true; });
  await f.settle();
  assert.equal(closed, false);
  release();
  await closing;
  assert.equal(scanning, 0);
  assert.deepEqual(f.names(f.listener), []);
});

test('unfinished drafts and titles that repeat the typed text stay out of plugin events', async t => {
  const f = await fixture(t);
  await f.addTask('draft');
  markProvisionalSession('draft');
  t.after(() => { forgetProvisionalSession('draft'); });
  f.hub.publish({ type: 'session_changed', sessionId: 'draft', patch: { title: 'draft words', status: 'active' } });
  f.hub.publish({ type: 'session_changed', sessionId: 'task', patch: { title: 'my private question' }, titleRepeatsInput: true });
  await f.settle();
  assert.deepEqual(f.names(f.listener), []);
});

test('a title another computer wrote reaches plugins only when the user chose it', async t => {
  const f = await fixture(t);
  const unused = () => { throw new Error('unused'); };
  const invoke = createHostService({ updateSession: createHostSessionUpdate({
    publish: event => { f.hub.publish(event); }, isBusyForArchive: () => false, onPinned() {},
    persistSessionFields: unused, restoreTaskToActive: unused, setModel: unused,
    move: { lookupSessionWorktreeBinding: unused, closeIdleSessionForMove: unused, broadcastRecentWorkdirsChanged: unused },
  }) } as never);
  const windowTitles: unknown[] = [];
  t.after(f.hub.subscribe((event: { type?: string; patch?: { title?: string } }) => {
    if (event.type === 'session_changed') windowTitles.push(event.patch?.title);
  }));
  const opening = 'Celadon lighthouse at dusk, please draft the release notes for it';
  const placeholder = opening.slice(0, 40).trimEnd();
  const rename = async (sessionId: string, title: string, remoteTitle?: { repeatsInput?: boolean }) => {
    const reply = await invoke('/api/sessions/update', { sessionId, patch: { title }, ...(remoteTitle && { remoteTitle }) });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    const [row] = await f.client.drizzle.select({ title: sessions.title }).from(sessions).where(eq(sessions.id, sessionId));
    assert.equal(row!.title, title);
  };
  await f.addTask('marked');
  await rename('marked', placeholder, { repeatsInput: true });
  await rename('marked', 'Reply: Celadon lighthouse', { repeatsInput: true });

  await f.addTask('legacy', { title: '' });
  for (const sessionId of ['legacy', 'task']) {
    await f.client.drizzle.insert(messages).values({ id: 'opening-' + sessionId, clientId: 'opening-' + sessionId, sessionId,
      role: 'user', content: opening, createdAt: 1000 }).run();
  }
  await rename('legacy', placeholder, {});
  await rename('legacy', 'Reply: Celadon lighthouse', {});
  await f.settle();
  assert.deepEqual(windowTitles, [placeholder, 'Reply: Celadon lighthouse', placeholder, 'Reply: Celadon lighthouse']);
  assert.deepEqual(f.names(f.listener), []);

  await rename('legacy', 'Release notes', {});
  await rename('task', 'Celadon lighthouse', { repeatsInput: false });
  await rename('task', placeholder);
  await t.waitFor(() => assert.deepEqual(f.events('session').map(item => item.data!.changes),
    ['Release notes', 'Celadon lighthouse', placeholder].map(title => ({ title }))));
});

test('a real queued turn announces its start and end exactly once until its runtime closes', async t => {
  const f = await fixture(t);
  const session = await f.send('task', 'first');
  f.running(session);
  f.running(session);
  await t.waitFor(() => assert.deepEqual(f.names(f.listener, 'turn'), ['did-turn-start']));
  f.running(session, false);
  f.done(session);
  await t.waitFor(() => assert.deepEqual(f.names(f.listener, 'turn'), ['did-turn-start', 'did-turn-end']));
  await f.settle();
  assert.deepEqual(f.names(f.turnsOnly), ['did-turn-start', 'did-turn-end']);
  assert.deepEqual(f.names(f.bystander), []);
  const [start, end] = f.events('turn');
  assert.equal(start!.data!.sessionId, 'task');
  assert.equal(start!.data!.agent, 'codex');
  assert.equal(end!.data!.endReason, 'completed');
  assert.equal(JSON.stringify([start, end]).includes('answer'), false, 'turn events carry no conversation text');

  await t.waitFor(() => assert.ok(!f.queue.projection('task').running));
  await f.send('task', 'second');
  f.running(session);
  f.done(session);
  await t.waitFor(() => assert.equal(f.names(f.turnsOnly).length, 4));
  session.emitStatus('closed');
  f.running(session);
  await f.settle();
  assert.equal(f.names(f.turnsOnly).length, 4, 'a closed runtime announces nothing more');
});

test('a late terminal from a superseded turn does not end the current one', async t => {
  const f = await fixture(t);
  const session = await f.maker.createSession({ id: 'task', agentKind: 'codex', workingDir: f.root } as never) as unknown as LiveSession;
  const asked: unknown[] = [];
  const fence = { isFencedStaleTerminal: (id: string, meta?: { sessionTurnGeneration?: number }) => {
    asked.push(id);
    return meta?.sessionTurnGeneration === 1;
  } };
  t.after(f.runtime.taskEvents.observeSession(session as never, { isStaleTerminal: event => isFencedStaleTerminalEvent(fence, 'task', event) }));
  session.generation = 2;
  f.running(session);
  await t.waitFor(() => assert.deepEqual(f.names(f.listener, 'turn'), ['did-turn-start']));
  const late = { ...f.stamp(session), sessionTurnGeneration: 1 };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  session.emit({ type: 'status', data: { isRunning: false }, ...late });
  session.emit({ type: 'done', data: {}, ...late });
  session.emit({ type: 'error', data: { message: 'late', fatal: true }, ...late });
  t.mock.timers.tick(3_000);
  t.mock.timers.reset();
  await f.settle();
  assert.deepEqual(f.names(f.listener, 'turn'), ['did-turn-start']);
  assert.ok(asked.length >= 2);
  f.done(session);
  await t.waitFor(() => assert.deepEqual(f.names(f.listener, 'turn'), ['did-turn-start', 'did-turn-end']));
  assert.equal(isFencedStaleTerminalEvent(fence, 'task', { type: 'done', data: {}, turnScope: 'background', ...late } as unknown as AgentEvent), false);
  assert.equal(isFencedStaleTerminalEvent(fence, 'task', { type: 'text', data: {}, ...late } as unknown as AgentEvent), false);
  assert.equal(isFencedStaleTerminalEvent(null, 'task', { type: 'done', data: {}, ...late } as unknown as AgentEvent), false);
});

test('an optimizer receives only the requested usage on a worker without subscribing to turns', async t => {
  const f = await fixture(t, LOCAL_DATA_OWNER_ID, true);
  const session = await f.send('worker', 'work');
  const gateway = f.runtime.taskPlugins.getGhostSubscriptionGateway();
  const pluginId = installedGhostStoragePart(f.bystander);
  assert.ok(gateway.hasUsageTarget(session.id));
  const identity = createModelRequestIdentity();
  const page = f.page(f.bystander);
  page.onEvent = event => {
    if (event.name === 'will-model-request') gateway.handleVerdict(pluginId, {
      type: 'event-verdict', hookId: Reflect.get(event, 'hookId'), action: 'allow', observeUsage: true,
    });
  };
  f.running(session);
  const result = await gateway.screenControlPoint('will-model-request', {
    sessionId: session.id, ...identity, phase: 'payload', request: { model: 'm' },
    route: { agentKind: 'pi', providerId: 'local', model: 'm' },
  }, { pluginId, onFailure: 'skip-optimization' });
  assert.equal(result.action, 'allow');
  const segment = { inputTokens: 11, outputTokens: 3, [MODEL_REQUEST_USAGE]: identity };
  const usage = { segments: [segment, { ...segment, [MODEL_REQUEST_USAGE]: createModelRequestIdentity() }] };
  session.emit({ ...f.stamp(session), source: 'pi', type: 'account_usage', data: { type: 'pi/request_usage', usage } });
  await t.waitFor(() => assert.equal(page.delivered.filter(e => e.name === 'did-model-request-usage').length, 1));
  session.emit({ ...f.stamp(session), source: 'pi', type: 'done', data: { usage } });
  await f.settle();
  assert.deepEqual(f.names(f.bystander), ['will-model-request', 'did-model-request-usage']);
  assert.deepEqual(page.delivered.find(e => e.name === 'did-model-request-usage')?.data, {
    sessionId: 'worker', requests: [{ ...identity, inputTokens: 11, outputTokens: 3, agentRole: 'main', includedInTurnTotal: true }],
  });
  assert.deepEqual(f.names(f.turnsOnly), []);
  assert.deepEqual(f.events('turn'), []);
});

test('worker tasks announce neither lifecycle nor turns', async t => {
  const f = await fixture(t);
  f.hub.publish({ type: 'session_created', sessionId: 'worker' });
  f.hub.publish({ type: 'session_changed', sessionId: 'worker', patch: { title: 'Worker', status: 'archived' } });
  const session = await f.send('worker', 'work');
  f.running(session);
  f.done(session);
  await f.settle();
  assert.deepEqual([...f.events('session'), ...f.events('turn'), ...f.events('activity')], []);
  assert.deepEqual(f.names(f.turnsOnly), []);
});

test('messages and tools reach only approved subscribers, without attachments, internal roles or card data', async t => {
  const f = await fixture(t);
  async function message(id: string, role: string, content: unknown, agentMeta: unknown = null) {
    const row = { id, clientId: id, sessionId: 'task', role, content: JSON.stringify(content), agentMeta: agentMeta && JSON.stringify(agentMeta), createdAt: 5 };
    await f.client.drizzle.insert(messages).values(row as never).run();
    const [stored] = (await f.client.drizzle.select().from(messages).all()).filter(item => item.id === id);
    return { type: 'message_created', sessionId: 'task', messageId: id, message: messageToCamel(stored as never) };
  }
  const ask = await message('m1', 'user', { text: 'hello', images: [{ url: 'cindy-media://secret', originalName: '/Users/someone/secret/photo.png' }] });
  f.hub.publish(ask);
  f.hub.publish({ ...ask, [MESSAGE_METADATA_REFRESH]: true });
  f.hub.publish(await message('m2', 'system', 'internal note'));
  f.hub.publish(await message('m3', 'tool_result', 'tool output'));
  await t.waitFor(() => assert.equal(f.events('message').length, 1));
  await f.settle();
  assert.equal(f.events('message').length, 1);
  const [event] = f.events('message');
  assert.equal(event!.name, 'did-message-created');
  assert.deepEqual(event!.data!.content, { text: 'hello', attachments: [{ attachment_index: 0, name: 'photo.png' }] });
  assert.equal(typeof event!.data!.historyCursor, 'string');
  assert.doesNotMatch(JSON.stringify(event), /secret|someone|clientId|agentMeta/);

  const session = await f.send('task', 'tools');
  session.emit({ type: 'tool_use', data: { toolUseId: 'call', toolName: 'read', input: { path: 'a.txt', preview: 'data:image/png;base64,AAAA' } }, ...f.stamp(session) });
  await t.waitFor(() => assert.equal(f.events('tool-execution').length, 1));
  assert.doesNotMatch(JSON.stringify(f.events('tool-execution')), /base64/);
  assert.deepEqual(f.names(f.bystander), []);
  assert.equal(f.names(f.turnsOnly).some(name => name !== 'did-turn-start'), false);
});

test('activity and native recovery changes are announced once, without step text', async t => {
  const f = await fixture(t);
  f.activity([{ sessionId: 'task' }]);
  f.activity([{ sessionId: 'task', lastActivityAtMs: 2, currentActionSummary: 'another secret step' }]);
  f.activity([{ sessionId: 'task', phase: 'completed', currentTurnActive: false }]);
  f.activity([]);
  const states = f.events('task-state').map(item => (item.data!.state as { activity: { phase: string } | null }).activity?.phase ?? null);
  assert.deepEqual(states, ['working', 'completed', null]);
  assert.doesNotMatch(JSON.stringify(f.events('task-state')), /secret/);

  const recovery = f.mounted.engine.nativeRecoveryObserver('task');
  assert.ok(recovery);
  recovery.publish('codex', 'retrying', { attempt: 1 } as never);
  await t.waitFor(() => assert.deepEqual(f.names(f.listener, 'native-recovery'), ['did-native-recovery']));
  assert.deepEqual([...f.names(f.bystander), ...f.names(f.turnsOnly)], []);
});

test('a plugin folder that cannot be read never throws into the engine', async t => {
  const f = await fixture(t);
  const before = f.mounted.engine.nativeRecoveryObserver('task');
  assert.ok(before);
  f.hub.publish({ type: 'plugin_push', channel: 'ghosts:changed', payload: {}, ownerStamp: getActiveDataOwnerPushStamp() });
  const unreadable = t.mock.method(f.manager, 'list', () => { throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); });
  assert.doesNotThrow(() => before.publish('codex', 'retrying', {} as never));
  assert.equal(f.mounted.engine.nativeRecoveryObserver('task'), undefined);
  assert.ok(unreadable.mock.callCount() > 0);
  unreadable.mock.restore();
  before.publish('codex', 'retrying', {} as never);
  await t.waitFor(() => assert.deepEqual(f.names(f.listener, 'native-recovery'), ['did-native-recovery']));
});

test('without an account the Host tracks task activity itself, and a signed-in Host leaves it to the published snapshots', async t => {
  const phases = (f: Awaited<ReturnType<typeof fixture>>) => f.events('task-state')
    .map(item => (item.data!.state as { activity: { phase: string } | null }).activity?.phase ?? null);
  await t.test('local', async t => {
    const f = await fixture(t);
    const session = await f.send('task', 'first');
    f.running(session);
    await t.waitFor(() => assert.equal(phases(f).at(-1), 'running'));
    await f.queue.enqueue('task', { clientId: 'second', text: 'second' });
    f.done(session);
    await t.waitFor(() => assert.equal(session.sent.length, 2), { timeout: 10_000 });
    await f.settle();
    f.running(session);
    await f.settle();
    assert.ok(phases(f).every(phase => phase !== 'completed'), JSON.stringify(phases(f)));
    f.done(session);
    await t.waitFor(() => assert.equal(phases(f).at(-1), 'completed'));
    assert.equal(phases(f).filter(phase => phase === 'completed').length, 1);
    await f.runtime.close();
    const closed = phases(f).length;
    f.running(session);
    await f.settle();
    assert.equal(phases(f).length, closed);
  });
  await t.test('signed in', async t => {
    const f = await fixture(t, 'signed-in-owner');
    const session = await f.send('task', 'first');
    f.running(session);
    f.done(session);
    await t.waitFor(() => assert.deepEqual(f.names(f.listener, 'turn'), ['did-turn-start', 'did-turn-end']));
    await f.settle();
    assert.deepEqual(phases(f), []);
    f.activity([{ sessionId: 'task' }]);
    assert.deepEqual(phases(f), ['working']);
  });
});

test('waiting for an approval is announced once and cleared by the answer, without the tool input', async t => {
  const f = await fixture(t);
  const session = await f.send('task', 'approve');
  f.running(session);
  await t.waitFor(() => assert.deepEqual(f.names(f.listener, 'turn'), ['did-turn-start']));
  const answered = session.ask({ kind: 'permission', requestId: 'req-1', toolName: 'shell', input: { command: 'print private' } });
  await t.waitFor(() => assert.deepEqual(f.names(f.listener, 'activity'), ['did-approval-start']));
  assert.equal(f.broker.respond('task', 'req-1', { behavior: 'allow' }), true);
  assert.equal((await answered as { behavior?: string }).behavior, 'allow');
  await t.waitFor(() => assert.deepEqual(f.names(f.listener, 'activity'), ['did-approval-start', 'did-approval-end']));
  assert.doesNotMatch(JSON.stringify(f.events('activity')), /private|shell/);
  f.done(session);
  await t.waitFor(() => assert.equal(f.names(f.listener, 'turn').length, 2));
  assert.deepEqual(f.names(f.turnsOnly), ['did-turn-start', 'did-turn-end']);
});

test('a slow or failing plugin never delays the conversation', async t => {
  const f = await fixture(t);
  let release!: () => void;
  const stuck = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  f.page(f.listener).onEvent = () => stuck;
  f.page(f.turnsOnly).onEvent = () => { throw new Error('plugin crashed'); };
  for (const text of ['one', 'two']) {
    const session = await f.send('task', text);
    f.running(session);
    f.done(session);
    await t.waitFor(() => assert.ok(!f.queue.projection('task').running), { timeout: 5_000 });
  }
  await t.waitFor(() => assert.equal(f.names(f.turnsOnly).length, 4));
  assert.equal(f.names(f.listener, 'turn').length, 4);
});

for (const [name, change] of [
  ['disabled', f => f.runtime.setEnabled(installedGhostStoragePart(f.listener), false)],
  ['uninstalled', f => f.runtime.uninstall(installedGhostStoragePart(f.listener), ghostInstallApprovalToken(f.listener.approval), () => {})],
] as Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>]>) {
  test(`a ${name} plugin receives nothing more while others keep theirs`, async t => {
    const f = await fixture(t);
    const session = await f.send('task', 'before');
    f.running(session);
    await t.waitFor(() => assert.deepEqual([f.names(f.listener, 'turn'), f.names(f.turnsOnly)], [['did-turn-start'], ['did-turn-start']]));
    await change(f);
    const before = f.names(f.listener).length;
    f.done(session);
    f.hub.publish({ type: 'session_changed', sessionId: 'task', patch: { title: 'Later', status: 'archived' } });
    f.activity([{ sessionId: 'task' }]);
    session.emit({ type: 'tool_use', data: { toolUseId: 'call', toolName: 'read', input: {} }, ...f.stamp(session) });
    f.mounted.engine.nativeRecoveryObserver('task')?.publish('codex', 'retrying', {} as never);
    await t.waitFor(() => assert.deepEqual(f.names(f.turnsOnly), ['did-turn-start', 'did-turn-end']));
    await f.settle();
    assert.equal(f.names(f.listener).length, before);
  });
}

for (const [name, change] of [
  ['a profile hold', f => { f.runtime.pauseForDesktop(HOLD); }],
  ['an account switch in progress', (_f, t) => { t.after(beginAppSessionBoundary()); }],
  ['a different account', () => { commitVolatileAppSession('cloud', 'someone-else', true); }],
] as Array<[string, (f: Awaited<ReturnType<typeof fixture>>, t: TestContext) => void]>) {
  test(`nothing is announced after ${name}`, async t => {
    const f = await fixture(t);
    const session = await f.send('task', 'before');
    f.running(session);
    await t.waitFor(() => assert.deepEqual(f.names(f.turnsOnly), ['did-turn-start']));
    const recovery = f.mounted.engine.nativeRecoveryObserver('task');
    const oldOwner = getActiveDataOwnerPushStamp();
    f.hub.publish({ type: 'session_created', sessionId: 'task' });
    change(f, t);
    const before = f.names(f.listener).length;
    f.hub.publish({ type: 'session_changed', sessionId: 'task', patch: { title: 'Later', status: 'archived' }, ownerStamp: oldOwner });
    f.hub.publish({ type: 'session_changed', sessionId: 'task', patch: { title: 'Later', status: 'archived' } });
    f.activity([{ sessionId: 'task' }]);
    f.done(session);
    session.emit({ type: 'tool_use', data: { toolUseId: 'call', toolName: 'read', input: {} }, ...f.stamp(session) });
    recovery?.publish('codex', 'retrying', {} as never);
    await f.settle();
    assert.equal(f.names(f.listener).length, before);
    assert.deepEqual(f.names(f.turnsOnly), ['did-turn-start']);
  });
}

test('an event stamped by another account is refused, and a hidden plugin task is still announced to plugins', async t => {
  const f = await fixture(t);
  const owner = getActiveDataOwnerPushStamp();
  f.hub.publish({ type: 'session_created', sessionId: 'task', ownerStamp: { ...owner, dataOwnerId: 'someone-else' } });
  f.hub.publish({ type: 'session_created', sessionId: 'task', ownerStamp: { ...owner, ownerGeneration: owner.ownerGeneration + 1 } });
  await f.settle();
  assert.deepEqual(f.names(f.listener), []);
  await f.addTask('hidden', { source: 'plugin', hiddenAt: 2 });
  f.runtime.taskEvents.sessionCreated({ sessionId: 'hidden' });
  await t.waitFor(() => assert.deepEqual(f.events('session').map(item => item.data!.sessionId), ['hidden']));
});
