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
import { createSnapshotProcess } from '../../../snapshot-process.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { createCardDelivery, type CardDeliveryPorts } from './cardDelivery.js';
import { createPluginCards } from './cards.js';
import { once } from 'node:events';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../../events.mjs';
import { createHostConfirmations } from '../../../host-confirmations.js';
import { createHostIpcRoute } from '../../../ipc-route.mjs';
import { createHostServer } from '../../../server.mjs';
import { admitHostProfile } from '../../handover-admission.js';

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
  return { runtime, id, ghost, pages, state, sent, pushes, install, root, profile };
}

function connect(runtime: Awaited<ReturnType<typeof createHostPluginRuntime>>) {
  return runtime.mountCardDelivery((ports: CardDeliveryPorts) => {
    const retired: object[] = [];
    let finish: (() => void) | undefined;
    const pending = new CardActionPendingTracker({
      now: Date.now, newClickId: () => randomUUID().replaceAll('-', ''),
      setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: timer => clearTimeout(timer as NodeJS.Timeout),
      onChange(change) {
        if (!change.pending) finish?.();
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
      onActivityStart: (...args) => { finish = ports.activity(...args); },
      sendToGhost(key, event) { assert.ok(ports.send(key, ports.generation(key)!, event)); },
    });
    return {
      ports, retired, pending, dispatch: () => dispatcher.dispatch(call, 'go'),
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

test('createPluginCards + createCardDelivery preserves working activity across in-place and spawned updates until done or retire', async t => {
  const { runtime, id, pages, sent, pushes, root, profile } = await fixture(t);
  const importSource = join(root, 'import-source');
  fs.mkdirSync(importSource, { recursive: true });
  configureUserDataDir(profile);
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent() {},
    verifyRetirement: async p => ({ profile: p, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => false);
  t.after(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  const binding = runtime.mountCardDelivery(delivery => createPluginCards({
    ...delivery,
    admission: () => lease,
    holdGeneration: () => 0,
    usage: { recordAccepted() {} },
    available: async () => true,
    pick: async () => null,
    stage: async () => { throw Error('unexpected stage'); },
    materialize: async () => { throw Error('unexpected materialize'); },
  }));
  t.after(() => binding.close());

  const owner = getActiveDataOwnerPushStamp();
  const channel = 'ghosts:card-delivery-working-test';
  const entry: HostIpcEntry = {
    channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
    contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
  };
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { async [channel](args, ctx) {
      const document = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(document);
      const scope = { ...document, assertBeforeCommit: lease.assertCurrent };
      const params = args[0] as unknown[];
      if (!params.length) return binding.receiver.snapshot(ctx, scope);
      return binding.receiver.action(ctx, scope, params);
    } },
  });
  const server = createHostServer({
    instanceId, token, events: createEventHub(), ipcRoute: route,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => !!getCurrentDbClientSnapshot(),
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument: (docId: string, deliver: typeof send) => disconnect.registerDocument(docId, owner, deliver),
      });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(async () => {
    controllers.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const document = randomUUID();
  const headers = {
    authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
    'x-cindy-host-owner': owner.dataOwnerId ?? '', 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(entry), 'content-type': 'application/json',
  };
  const ready = Promise.withResolvers<void>();
  const stream = startHostEventStream({
    confirmations: true, open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
    onState: s => { if (s.status === 'connected') ready.resolve(); },
    onError: ready.reject, onEvent: () => {},
  });
  t.after(stream.stop);
  await ready.promise;
  const post = async (key: string, body: object) => {
    const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
      method: 'POST', headers, body: JSON.stringify({ owner, ...body }),
    });
    return { status: response.status, ...await response.json() as { ok: boolean; result: unknown } };
  };
  const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
  assert.equal(opened.status, 200);
  const snapshot = () => post(channel, { documentTicket: opened.result, args: [[]] });
  const dispatchAction = () => post(channel, { documentTicket: opened.result, args: [[call, 'go']] });

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());

  const inPlaceAction = dispatchAction();
  while (sent.length < 1) await new Promise(resolve => setTimeout(resolve, 1));
  const click1 = sent[0]!.clickId!;
  assert.deepEqual(await pages[0]!.send({ type: 'card-action-ack', clickId: click1, callId: call, status: 'accepted' }), { ok: true });
  assert.deepEqual((await inPlaceAction).result, { ok: true });
  pushes.length = 0;

  assert.deepEqual(await pages[0]!.send({ type: 'card-update', callId: call, html: '<p>Working in place</p>', state: 'working', v: 2 }), { ok: true });
  await runtime.cards.flushWrites();
  assert.deepEqual((await snapshot()).result, {});
  assert.equal(runtime.isPluginBusy(id), true);
  assert.ok((runtime.maintenanceActivity().ghost ?? 0) >= 1);
  assert.deepEqual(
    pushes.filter(p => p.channel === 'ghosts:session-activity' && (p.payload as { busy?: boolean }).busy === false),
    [],
  );

  t.mock.timers.tick(1_500);
  assert.deepEqual(await pages[0]!.send({ type: 'card-update', callId: call, html: '<button data-ghost-action="go" data-ghost-pending-label="Working">Go</button>', state: 'done', v: 2 }), { ok: true });
  await runtime.cards.flushWrites();
  assert.equal(runtime.isPluginBusy(id), false);
  assert.equal(runtime.maintenanceActivity().ghost, 0);
  assert.ok(pushes.some(p => p.channel === 'ghosts:session-activity' && (p.payload as { sessionId?: string; busy?: boolean }).sessionId === session && (p.payload as { busy?: boolean }).busy === false));

  pushes.length = 0;
  const spawnedAction = dispatchAction();
  while (sent.length < 2) await new Promise(resolve => setTimeout(resolve, 1));
  const click2 = sent[1]!.clickId!;
  const spawn2 = sent[1]!.spawnCallId!;
  assert.deepEqual(await pages[0]!.send({ type: 'card-action-ack', clickId: click2, callId: call, status: 'accepted' }), { ok: true });
  assert.deepEqual((await spawnedAction).result, { ok: true });
  pushes.length = 0;

  assert.deepEqual(await pages[0]!.send({ type: 'card-update', callId: spawn2, html: '<p>Working in spawned card</p>', state: 'working', v: 2 }), { ok: true });
  await runtime.cards.flushWrites();
  assert.deepEqual((await snapshot()).result, {});
  assert.equal(runtime.isPluginBusy(id), true);
  assert.ok((runtime.maintenanceActivity().ghost ?? 0) >= 1);
  assert.deepEqual(
    pushes.filter(p => p.channel === 'ghosts:session-activity' && (p.payload as { busy?: boolean }).busy === false),
    [],
  );

  pages[0]!.crash();
  assert.equal(runtime.isPluginBusy(id), false);
  assert.equal(runtime.maintenanceActivity().ghost, 0);
  assert.ok(pushes.some(p => p.channel === 'ghosts:session-activity' && (p.payload as { sessionId?: string; busy?: boolean }).sessionId === session && (p.payload as { busy?: boolean }).busy === false));
});
