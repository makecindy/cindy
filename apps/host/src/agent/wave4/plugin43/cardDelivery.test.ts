import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { GhostCardActionDispatcher } from '../../../../../desktop/src/main/cindy-brain/cardActionDispatch.js';
import { CardActionPendingTracker } from '../../../../../desktop/src/main/cindy-brain/cardActionPending.js';
import { getGhostCard, upsertGhostCard } from '../../../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { GHOST_SESSION_ACTIVITY_TTL_MS } from '../../../../../desktop/src/main/cindy-brain/ghostSessionActivity.js';
import { configureGhostSnapshotProcess } from '../../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { ghostInstallApprovalToken, type GhostPipeEventPush } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../../claude-auth.mjs';
import { createHostGhostManager } from '../../../plugins-installed.js';
import { createHeadlessPluginSandbox } from '../../../plugins/chromium-sandbox.js';
import { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { createHostConfirmations } from '../../../host-confirmations.js';
import { createHostToolService } from '../../host-tools.js';
import { createSnapshotProcess } from '../../../snapshot-process.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { createCardDelivery, type CardDeliveryPorts } from './cardDelivery.js';

const session = 'session-a';
const call = 'call-a';
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };
type Event = Extract<GhostPipeEventPush, { name: 'card-action' }>;
const ack = (clickId?: string) => ({ type: 'card-action-ack', clickId, callId: call, status: 'done' });
const update = (callId: string) => ({ type: 'card-update', callId, html: '<p>Done</p>' });

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(join(os.tmpdir(), 'card-delivery-')));
  cleanup.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const profile = join(root, 'CindyHost', 'cards');
  fs.mkdirSync(profile, { recursive: true });
  const owner = 'card-user';
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  commitVolatileAppSession('cloud', owner, true);
  configureAppDataDir(join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const db = new Database(join(profile, 'cards.sqlite'));
  db.exec('CREATE TABLE ghost_cards(call_id TEXT PRIMARY KEY,ghost_id TEXT,session_id TEXT,html TEXT,height INTEGER,v INTEGER,updated_at INTEGER)');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, owner);
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: owner });
  cleanup.after(() => manager.disposeNotificationIndex());
  const install = async (version: string, expectedInstalledApproval?: string) => {
    const file = await writeTestCindyPackage(join(root, version + '.cindy'), {
      schemaVersion: 3, minCindyVersion: '0.1.61', id: 'card-tool', name: 'Cards', kind: 'chip', version,
      entry: 'main.js', card: {}, tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
    }, { 'main.js': '' });
    const result = expectedInstalledApproval
      ? await manager.update(file, { namespace: 'local', uiCapabilityApproved: true, expectedInstalledApproval })
      : await manager.install(file, { namespace: 'local', uiCapabilityApproved: true });
    assert.ok('ghost' in result && result.ghost, JSON.stringify(result));
    return result.ghost;
  };
  const ghost = await install('1.0.0');
  const id = installedGhostStoragePart(ghost);
  const pages: { crash(): void; send(message: unknown): Promise<unknown> }[] = [];
  const sent: Event[] = [];
  const toolCalls: { callId: string }[] = [];
  const pushes: { channel: string; payload: unknown; stamp: unknown }[] = [];
  const state = { held: false, invalidate: () => {}, load: async () => {} };
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: owner, manager, log, isProfileHeld: () => state.held,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write() {}, remove: () => true },
    getLoginEmail: () => null, getSession: () => undefined,
    invalidateFileConfirmations() { state.invalidate(); }, requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish(channel, payload, stamp) { pushes.push({ channel, payload, stamp }); },
    createSandbox(ports) {
      return {
        ...createHeadlessPluginSandbox(ports),
        adapter: { create(source) {
          let crash: () => void;
          pages.push({ crash: () => crash(), send: message => ports.send(source, message) });
          return { load: () => state.load(), destroy() {}, crashForTest: () => crash(),
            onGone(cb) { crash = () => cb({ reason: 'crashed' }); } };
        } },
        async deliver(_key, message) {
          toolCalls.push(message as { callId: string });
          return true;
        },
        acceptGatewayDelivery(key, message) {
          assert.equal(key, id);
          sent.push(message as Event);
          return true;
        },
      };
    },
  });
  cleanup.after(() => runtime.close());
  await upsertGhostCard({ callId: call, ghostId: id, sessionId: session, height: 100, v: 1, updatedAt: Date.now(),
    html: '<button data-ghost-action="go" data-ghost-pending-label="Working">Go</button>' });
  return { runtime, id, ghost, pages, state, sent, pushes, install, toolCalls };
}

function connect(runtime: Awaited<ReturnType<typeof createHostPluginRuntime>>) {
  return runtime.mountCardDelivery((ports: CardDeliveryPorts) => {
    const retired: object[] = [];
    const finish = new Map<string, () => void>();
    let clicked = call;
    const pending = new CardActionPendingTracker({
      now: Date.now, newClickId: () => randomUUID().replaceAll('-', ''),
      setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: timer => clearTimeout(timer as NodeJS.Timeout),
      onChange(change) {
        if (!change.pending) finish.get(change.callId)?.();
        ports.publish(change);
      },
    });
    const dispatcher = new GhostCardActionDispatcher({
      resolveLiveInfo: key => ports.cards.callInfoOf(key),
      resolvePersistedCard: key => getGhostCard(key),
      reopenForAction: (key, info) => ports.cards.reopenForAction(key, info),
      getGhost: ports.getGhostReadOnly, pending,
      isRunning: key => !!ports.generation(key), wake: ghost => ports.wake(ghost, runtime.assertCurrent),
      issueUserActionToken: ports.issueUserActionToken,
      onActivityStart: (key, task, plugin) => { finish.set(clicked, ports.activity(key, task, plugin)); },
      sendToGhost(key, event) {
        assert.ok(ports.send(key, ports.generation(key)!, event) && 'callId' in event);
        clicked = event.callId;
      },
    });
    return {
      ports, retired, pending, dispatch: (fields?: Record<string, string>, target = call) => dispatcher.dispatch(target, 'go', undefined, undefined, fields),
      acknowledge(key: string, generation: object, payload: unknown) {
        assert.equal(generation, ports.generation(key));
        return pending.acknowledge(key, payload);
      },
      updated(key: string, generation: object, callId: string, html: string) {
        assert.equal(generation, ports.generation(key));
        pending.cardUpdated(callId, html);
      },
      retire(_key: string, generation: object) { retired.push(generation); pending.clear(); },
      close() { pending.clear(); },
    };
  });
}

test('real dispatch locks the persisted card, ACK and validated updates release it', async t => {
  const { runtime, id, pages, sent, pushes } = await fixture(t);
  const { receiver: { ports, dispatch, pending } } = connect(runtime);
  assert.deepEqual(await dispatch(), { ok: true });
  const [{ clickId, userActionToken }] = sent;
  assert.ok(clickId && userActionToken);
  assert.deepEqual(pending.snapshot(), { [call]: { clickId, actionId: 'go', label: 'Working', phase: 'pending' } });
  assert.equal(runtime.isPluginBusy(id), true);
  assert.deepEqual(await dispatch(), { ok: false, reason: 'action-pending' });
  assert.equal(sent.length, 1);
  assert.deepEqual(pushes.find(p => p.channel === 'ghosts:card-pending'), {
    channel: 'ghosts:card-pending', stamp: getActiveDataOwnerPushStamp(),
    payload: { callId: call, sessionId: session, pending: pending.view(call) },
  });
  assert.ok(!ports.consumeUserActionToken(userActionToken, 'other', session));
  assert.ok(!ports.consumeUserActionToken(userActionToken, id, 'other'));
  assert.ok(ports.consumeUserActionToken(userActionToken, id, session));
  assert.ok(!ports.consumeUserActionToken(userActionToken, id, session));
  assert.deepEqual(await pages[0].send(ack(clickId)), { ok: true });
  assert.deepEqual(pending.snapshot(), {});
  assert.equal(runtime.isPluginBusy(id), false);
  assert.deepEqual(pushes.filter(p => p.channel === 'ghosts:session-activity').map(p => p.payload),
    [{ sessionId: session, busy: true }, { sessionId: session, busy: false }]);
  assert.ok((await dispatch()).ok);
  const card = update(sent[1].spawnCallId);
  assert.deepEqual(await pages[0].send({ ...card, v: 9 }), { ok: false });
  assert.ok(pending.isLocked(call));
  assert.deepEqual(await pages[0].send(card), { ok: true });
  assert.deepEqual(pending.snapshot(), {});
  await runtime.cards.flushWrites();
  assert.equal((await getGhostCard(card.callId))?.html, card.html);
});

test('a card that says it is still working keeps its task busy until it finishes or its plugin goes away', async t => {
  const { runtime, id, pages, sent } = await fixture(t);
  const { receiver: { dispatch, pending } } = connect(runtime);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const busy = () => [runtime.anySessionBusy(), runtime.isPluginBusy(id)];
  const startWorking = async () => {
    assert.ok((await dispatch()).ok);
    const card = { ...update(sent.at(-1)!.spawnCallId), state: 'working' };
    assert.deepEqual(await pages.at(-1)!.send(card), { ok: true });
    assert.deepEqual(pending.snapshot(), {});
    assert.deepEqual(busy(), [true, true]);
    return card;
  };
  assert.deepEqual(busy(), [false, false]);
  const card = await startWorking();
  t.mock.timers.tick(1000);
  assert.deepEqual(await pages[0].send({ ...card, html: '<p>Halfway</p>' }), { ok: true });
  assert.deepEqual(busy(), [true, true]);
  t.mock.timers.tick(1000);
  assert.deepEqual(await pages[0].send({ ...card, state: 'done' }), { ok: true });
  assert.deepEqual(busy(), [false, false]);

  await startWorking();
  pages[0].crash();
  assert.deepEqual(busy(), [false, false]);

  await startWorking();
  await runtime.builtinChanges.stop(id);
  assert.deepEqual(busy(), [false, false]);
});

test('submitting a form on a card that is still working leaves it busy until the card finishes', async t => {
  const { runtime, id, pages, sent, pushes } = await fixture(t);
  const { receiver: { dispatch, pending } } = connect(runtime);
  const busy = () => [runtime.anySessionBusy(), runtime.isPluginBusy(id)];
  const report = async (state?: 'working' | 'done') => {
    assert.deepEqual(await pages.at(-1)!.send({ ...update(call), ...(state ? { state } : {}) }), { ok: true });
  };
  const submit = async () => {
    assert.deepEqual(await dispatch({ note: 'hi' }), { ok: true });
    assert.deepEqual(busy(), [true, true]);
    assert.deepEqual(await pages.at(-1)!.send(ack(sent.at(-1)!.clickId)), { ok: true });
    assert.deepEqual(pending.snapshot(), {});
  };
  await submit();
  assert.deepEqual(busy(), [false, false], 'a card that never said it was working is idle once the click is answered');

  pushes.length = 0;
  await report('working');
  await submit();
  assert.deepEqual(busy(), [true, true]);
  await submit();
  assert.deepEqual(busy(), [true, true]);
  await report('done');
  assert.deepEqual(busy(), [false, false]);
  assert.deepEqual(pushes.filter(p => p.channel === 'ghosts:session-activity').map(p => (p.payload as { busy: boolean }).busy), [true, false]);
  await submit();
  assert.deepEqual(busy(), [false, false]);

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  await report('working');
  await submit();
  t.mock.timers.tick(GHOST_SESSION_ACTIVITY_TTL_MS);
  assert.deepEqual(busy(), [false, false], 'a card that goes quiet stops counting');
  await submit();
  assert.deepEqual(busy(), [false, false]);

  await report('working');
  await submit();
  await runtime.builtinChanges.stop(id);
  assert.deepEqual(busy(), [false, false]);
});

test('a click made on a working card is released by its next answer and leaves only the card busy', { timeout: 30_000 }, async t => {
  const { runtime, id, pages, sent } = await fixture(t);
  const { receiver: { dispatch, pending } } = connect(runtime);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const busy = () => [runtime.anySessionBusy(), runtime.isPluginBusy(id)];
  const offer = '<button data-ghost-action="go" data-ghost-pending-label="Working">Go</button>';
  const report = async (state: 'working' | 'done', html: string) => {
    t.mock.timers.tick(1000);
    assert.deepEqual(await pages[0].send({ ...update(call), html, state }), { ok: true });
    await runtime.cards.flushWrites();
  };
  for (const answer of ['working', 'done'] as const) {
    assert.ok((await dispatch()).ok);
    assert.deepEqual(await pages[0].send(ack(sent.at(-1)!.clickId)), { ok: true });
    await report('working', offer);
    assert.deepEqual(busy(), [true, true]);

    t.mock.timers.tick(1000);
    assert.ok((await dispatch()).ok);
    assert.ok(pending.isLocked(call));
    await report(answer, '<p>Result</p>');
    assert.deepEqual(pending.snapshot(), {});
    assert.deepEqual(busy(), answer === 'working' ? [true, true] : [false, false]);
    if (answer === 'working') await report('done', offer);
    assert.deepEqual(busy(), [false, false]);
    t.mock.timers.tick(1000);
  }
});

test('a click stays busy while another click on the same card or its child ends', { timeout: 30_000 }, async t => {
  const { runtime, id, pages, sent } = await fixture(t);
  const { receiver: { dispatch, pending } } = connect(runtime);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const busy = () => [runtime.anySessionBusy(), runtime.isPluginBusy(id)];
  const offer = '<button data-ghost-action="go" data-ghost-pending-label="Working">Go</button>';
  const child = `${call}::sp1`;
  await upsertGhostCard({ callId: child, ghostId: id, sessionId: session, height: 100, v: 1, updatedAt: Date.now(), html: offer });
  assert.ok((await dispatch()).ok);
  assert.ok((await dispatch(undefined, child)).ok);
  assert.equal(sent[0].spawnCallId, sent[1].spawnCallId);
  assert.deepEqual(await pages[0].send(ack(sent[1].clickId)), { ok: true });
  assert.deepEqual(busy(), [true, true]);

  t.mock.timers.tick(1000);
  assert.deepEqual(await pages[0].send({ ...update(call), html: offer, state: 'done' }), { ok: true });
  assert.ok(pending.isLocked(call));
  assert.deepEqual(busy(), [true, true]);
  assert.deepEqual(await pages[0].send(ack(sent[0].clickId)), { ok: true });
  assert.deepEqual(busy(), [false, false]);
  await runtime.cards.flushWrites();
});

test('a plugin stop without a call origin never exempts a task whose card is busy', async t => {
  const { runtime, id, ghost, pages, sent, toolCalls } = await fixture(t);
  const { receiver: { dispatch } } = connect(runtime);
  const other = 'session-b';
  const stops: unknown[] = [];
  const confirmations = createHostConfirmations({ current: () => true });
  const tools = createHostToolService({
    profileDir: '/fixture', ownerId: 'card-user', current: () => true, owner: getActiveDataOwnerPushStamp,
    getGhost: () => ({ ...ghost, manifest: { ...ghost.manifest, agent: { hostTools: ['scheduler'] } } }),
    getSession: () => undefined, confirmations, t: key => key,
    getPluginPendingCallLookup: () => runtime.dispatcher,
    scheduler: { getScheduler: () => ({
      resolveInflightRunForSession: (task: string) => `run:${task}`,
      async delete(_schedule: string, exempt: unknown) { stops.push(exempt); },
    }) } as never,
  });
  t.after(() => { tools.close(); confirmations.close(); });
  const pending: Promise<unknown>[] = [];
  const start = async (task: string) => {
    const before = toolCalls.length;
    pending.push(runtime.dispatcher.callGhostTool({ ghostId: id, tool: 'echo', args: {}, sessionId: task }));
    while (toolCalls.length === before) await new Promise(setImmediate);
    return toolCalls.at(-1)!.callId;
  };
  const exempted = async (callId?: string) => {
    const result = await tools.request(id, { type: 'host-tool-request', server: 'cindy_scheduler', tool: 'schedule_delete',
      args: { id: 'automation' }, ...(callId ? { callId } : {}) }, () => true);
    assert.equal(stops.length, 1, JSON.stringify(result));
    return stops.pop();
  };
  const both = { exemptRunIds: [`run:${session}`, `run:${other}`] };
  const own = await start(session);
  await start(other);
  assert.deepEqual(await exempted(), both);

  assert.ok((await dispatch()).ok);
  assert.deepEqual(await exempted(), { exemptRunId: `run:${other}` });
  assert.deepEqual(await exempted(own), { exemptRunId: `run:${session}` });
  assert.deepEqual(await pages[0].send(ack(sent[0].clickId)), { ok: true });
  assert.deepEqual(await exempted(), both);

  assert.ok((await dispatch()).ok);
  pages[0].crash();
  await Promise.all(pending);
  await start(session);
  assert.equal(pages.length, 2);
  assert.deepEqual(await exempted(), { exemptRunId: `run:${session}` });
});

test('crash and stop retire before another page can answer the same card', async t => {
  const { runtime, id, ghost, pages, sent, state } = await fixture(t);
  const { receiver: { dispatch, pending, retired, ports } } = connect(runtime);
  assert.ok((await dispatch()).ok);
  const first = ports.generation(id);
  const old = pages[0];
  old.crash();
  assert.deepEqual(retired, [first]);
  assert.equal(ports.generation(id), null);
  assert.deepEqual(pending.snapshot(), {});
  assert.equal(runtime.isPluginBusy(id), false);
  assert.ok((await dispatch()).ok);
  const second = ports.generation(id);
  assert.ok(first && second && second !== first);
  assert.equal(ports.send(id, first, sent[0]), false);
  assert.equal(ports.consumeUserActionToken(sent[0].userActionToken!, id, session), false);
  assert.deepEqual(await old.send(ack(sent[1].clickId)), { ok: false });
  assert.ok(pending.isLocked(call));
  assert.deepEqual(await old.send(update(sent[1].spawnCallId)), { ok: false });
  assert.equal(await getGhostCard(sent[1].spawnCallId), null);
  assert.ok(pending.isLocked(call));
  const stopping = runtime.builtinChanges.stop(id);
  assert.equal(retired[1], second);
  assert.deepEqual(pending.snapshot(), {});
  await stopping;
  runtime.builtinChanges.resume(ghost);
  assert.ok((await dispatch()).ok);
  assert.equal(sent.length, 3);
  assert.ok(!ports.consumeUserActionToken(sent[1].userActionToken!, id, session));
  assert.deepEqual(await pages[1].send(ack(sent[2].clickId)), { ok: false });
  assert.ok(pending.isLocked(call));
  let atInvalidation = 0;
  state.invalidate = () => { atInvalidation = retired.length; };
  const third = ports.generation(id);
  await runtime.close();
  assert.equal(atInvalidation, 3);
  assert.equal(retired[2], third);
  assert.deepEqual(pending.snapshot(), {});
  assert.equal(ports.send(id, third!, sent[2]), false);
  assert.deepEqual(await pages[2].send(ack(sent[2].clickId)), { ok: false });
});

test('replacement installation invalidates a live page even before the next spawn', async t => {
  const { runtime, id, ghost, install, pages, sent } = await fixture(t);
  const { receiver: { dispatch, pending, ports } } = connect(runtime);
  assert.ok((await dispatch()).ok);
  const first = ports.generation(id)!;
  const next = await install('2.0.0', ghostInstallApprovalToken(ghost.approval));
  assert.equal(installedGhostStoragePart(next), id);
  assert.deepEqual(await pages[0].send(update(sent[0].spawnCallId)), { ok: false });
  assert.deepEqual(await pages[0].send(ack(sent[0].clickId)), { ok: false });
  assert.equal(await getGhostCard(sent[0].spawnCallId), null);
  assert.equal(ports.send(id, first, sent[0]), false);
  assert.ok(pending.isLocked(call));
  await runtime.builtinChanges.stop(id);
  runtime.builtinChanges.resume(next);
  assert.ok((await dispatch()).ok);
  assert.notEqual(ports.generation(id), first);
  assert.deepEqual(await pages[0].send(ack(sent[1].clickId)), { ok: false });
  assert.ok(pending.isLocked(call));
  assert.deepEqual(await pages[1].send(ack(sent[1].clickId)), { ok: true });
});

test('wake checks both sides of loading and delivery rejects a held lease and a retired receiver', async t => {
  const { runtime, id, ghost, pages, sent, state, pushes } = await fixture(t);
  const binding = connect(runtime);
  const { ports, dispatch, pending } = binding.receiver;
  assert.throws(() => connect(runtime), /RECEIVER/);
  await assert.rejects(ports.wake(ghost, () => { throw Error('before'); }), /before/);
  assert.equal(pages.length, 0);
  let loaded = false;
  state.load = async () => { loaded = true; };
  await assert.rejects(ports.wake(ghost, () => { if (loaded) throw Error('after'); }), /after/);
  assert.ok(loaded);
  assert.ok((await dispatch()).ok);
  const generation = ports.generation(id)!;
  state.held = true;
  assert.equal(ports.send(id, generation, sent[0]), false);
  assert.equal(ports.issueUserActionToken(id, session), null);
  assert.deepEqual(await pages[0].send(ack(sent[0].clickId)), { ok: false });
  assert.ok(pending.isLocked(call));
  state.held = false;
  binding.close();
  assert.deepEqual(pending.snapshot(), {});
  assert.equal(runtime.isPluginBusy(id), false);
  const next = connect(runtime);
  assert.equal(ports.send(id, generation, sent[0]), false);
  const count = pushes.length;
  ports.publish({ callId: call, pending: null, sessionId: session });
  assert.equal(pushes.length, count);
  assert.equal(next.receiver.ports.consumeUserActionToken(sent[0].userActionToken!, id, session), false);
  assert.equal(sent.length, 1);
  next.close();
  assert.deepEqual(await pages[0].send(update(sent[0].spawnCallId)), { ok: true });
  await runtime.cards.flushWrites();
  assert.equal((await getGhostCard(sent[0].spawnCallId))?.html, '<p>Done</p>');
});

test('aborted transport, pause and owner change independently fence the card ports', async t => {
  const { runtime, ghost, id } = await fixture(t);
  const controller = new AbortController();
  let current = true, paused = false, writes = 0;
  const delivery = createCardDelivery({
    cards: runtime.cards, current: () => current, getGhostReadOnly: runtime.getGhostReadOnly,
    isCurrent: candidate => candidate.enabled, signal: () => controller.signal,
    paused: () => paused, held: () => false, admit: key => key === id,
    spawn: async () => { throw Error('already running'); },
    accept: () => { writes++; return true; }, publish: () => { writes++; },
  });
  const source = delivery.starting(ghost);
  const { receiver: { ports } } = delivery.mount(ports => ({
    ports, retire() {}, close() {}, updated() {}, acknowledge() { writes++; return true; },
  }));
  assert.equal(ports.generation(id), null);
  delivery.stateChanged(id, 'running');
  const generation = ports.generation(id)!;
  const event: Event = { type: 'event', name: 'card-action', callId: call, spawnCallId: call, ts: 1, actionId: 'go' };
  assert.ok(ports.send(id, generation, event));
  paused = true;
  assert.equal(ports.send(id, generation, event), false);
  paused = false;
  current = false;
  ports.publish({ callId: call, pending: null, sessionId: session });
  assert.equal(writes, 1);
  current = true;
  controller.abort();
  assert.deepEqual(delivery.receive(source, ack()), { ok: false });
  assert.equal(ports.send(id, generation, event), false);
  assert.equal(writes, 1);
  delivery.close();
  assert.throws(() => delivery.mount(() => { throw Error('unexpected mount'); }), /RECEIVER/);
});

test('agent user actions are one-shot and stay bound to the card session, live page and write lease', async t => {
  const { runtime, ghost, id } = await fixture(t);
  const controller = new AbortController();
  let paused = false, held = false;
  const issued: string[][] = [];
  const delivery = createCardDelivery({
    cards: runtime.cards, current: () => true, getGhostReadOnly: runtime.getGhostReadOnly,
    isCurrent: candidate => candidate.enabled, signal: () => controller.signal,
    paused: () => paused, held: () => held, admit: key => key === id,
    spawn: async () => { throw Error('already running'); },
    accept: () => true, publish() {},
    userActionIssued(key, sessionId) { issued.push([key, sessionId]); },
  });
  delivery.starting(ghost);
  const { receiver: { ports } } = delivery.mount(ports => ({
    ports, retire() {}, close() {}, updated() {}, acknowledge: () => true,
  }));
  delivery.stateChanged(id, 'running');
  const { userActions } = delivery;
  const token = ports.issueUserActionToken(id, session)!;
  assert.deepEqual(issued, [[id, session]]);
  assert.deepEqual(userActions.peek(token, id), { ok: true, sessionId: session });
  assert.equal(userActions.peek(token, 'other').ok, false);
  assert.equal(userActions.peek('missing', id).ok, false);
  assert.equal(userActions.consume(token, id, 'other-session'), false);
  paused = true;
  assert.equal(userActions.consume(token, id, session), false);
  paused = false;
  held = true;
  assert.equal(userActions.consume(token, id, session), false);
  held = false;
  assert.equal(userActions.consume(token, id, session), true);
  assert.equal(userActions.consume(token, id, session), false);
  const replaced = ports.issueUserActionToken(id, session)!;
  delivery.starting(ghost);
  delivery.stateChanged(id, 'running');
  assert.equal(userActions.peek(replaced, id).ok, false);
  assert.equal(userActions.consume(replaced, id, session), false);
  const rerun = ports.issueUserActionToken(id, session)!;
  delivery.stateChanged(id, 'running');
  assert.equal(userActions.peek(rerun, id).ok, false);
  assert.equal(userActions.consume(rerun, id, session), false);
  const aborted = ports.issueUserActionToken(id, session)!;
  controller.abort();
  assert.equal(userActions.consume(aborted, id, session), false);
  delivery.close();
});

test('captureMailUpdate forwards draft and statusOnly updates for the live run only', async t => {
  const { runtime, ghost, id } = await fixture(t);
  const controller = new AbortController();
  let paused = false;
  const captured: Array<[string, object, string]> = [];
  const delivery = createCardDelivery({
    cards: runtime.cards, current: () => true, getGhostReadOnly: runtime.getGhostReadOnly,
    isCurrent: candidate => candidate.enabled, signal: () => controller.signal,
    paused: () => paused, held: () => false, admit: key => key === id,
    spawn: async () => { throw Error('already running'); },
    accept: () => true, publish() {},
  });
  const source = delivery.starting(ghost);
  const { receiver: { ports } } = delivery.mount(ports => ({
    ports, retire() {}, close() {}, updated() {}, acknowledge: () => true,
    captureMailUpdate(ghostId, generation, callId) {
      captured.push([ghostId, generation, callId]);
      return async () => {};
    },
  }));
  delivery.stateChanged(id, 'running');
  const generation = ports.generation(id)!;
  assert.equal(delivery.captureMailUpdate(source, { callId: call }), undefined);
  assert.ok(delivery.captureMailUpdate(source, { callId: call, draft: {} }));
  assert.ok(delivery.captureMailUpdate(source, { callId: call, statusOnly: { state: 'error', status: 'Failed' } }));
  assert.equal(delivery.captureMailUpdate({ ...source }, { callId: call, statusOnly: { state: 'error' } }), undefined);
  paused = true;
  assert.equal(delivery.captureMailUpdate(source, { callId: call, draft: {} }), undefined);
  assert.deepEqual(captured, [[id, generation, call], [id, generation, call]]);
  delivery.close();
});
