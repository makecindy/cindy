import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import {
  HOST_IPC_FAMILIES, HOST_IPC_MANIFEST_PATH, findHostIpcEntry,
} from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { startHostEventBridge } from '../../../desktop/src/main/host-delegation.js';
import { deliverOrcaMemberRead, createOrcaMemberRefresh } from '../../../desktop/src/main/orcaMemberReadCore.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import {
  getTeamByLeadSession, getTeamByWorkerSession, listWorkersByLeads, setRemoteWorkerStatusProvider, type OrcaWorkerRecord,
} from '../../../desktop/src/main/localDb/orcaTeamStore.js';
import { createOrcaRemoteWorkers } from '../../../desktop/src/main/maker-ipc/orcaRemoteWorkers.js';
import { botProfiles, botSessionLinks, orcaTeams, orcaWorkers, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createWorkerChangePublisher, workerChangeOwner } from '../agent/orcaWorkerIndex.js';
import { orcaWorkerIndexAssembly as family } from '../assembly/orca-worker-index.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostWriteAdmission } from '../agent/profile-hold.js';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const [teamByLead, team, single, batch] = family.replyChannels;
const ownerId = 'member-fixture';
const token = 'fixture';
const instanceId = 'orca-fixture';
const latch = () => Promise.withResolvers<void>();

async function fixture(context: TestContext, hold?: ReturnType<typeof createInputQueue>, { supportsLeadTeam = true } = {}) {
  const t = lifoCleanup(context);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-member-index-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  configureAppDataDir(profile);
  commitVolatileAppSession('cloud', ownerId, true);
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const reopen = () => setCurrentDbClient(client, ownerId);
  reopen();
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); commitVolatileAppSession('signed-out', null, true); });
  const db = client.drizzle;
  const dates = { createdAt: 1, updatedAt: 1 };
  for (const id of ['lead', 'worker', 'second']) {
    db.insert(sessions).values({ id, title: id, workingDir: profile, ...dates }).run();
  }
  db.insert(orcaTeams).values({ id: 'team', leadSessionId: 'lead', ...dates }).run();
  db.insert(orcaWorkers).values(['worker', 'second'].map((id, i) =>
    ({ id, teamId: 'team', sessionId: id, ...dates, createdAt: 1 + i }))).run();
  const hub = createEventHub();
  const write = createHostWriteAdmission(() => hold?.profileHoldReason() ?? null, () => false);
  const admission = { assertWritable: write.assertWritable, profileHoldGeneration: () => hold?.profileHoldGeneration() ?? 0,
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false };
  const assembly = testAssemblyContext({ localDbAdmission: admission });
  const bound = family.bind(assembly);
  let entered = () => {};
  let beforeResponse = () => {};
  const isSupported = (channel: string) => supportsLeadTeam || channel !== teamByLead;
  const entries = HOST_IPC_FAMILIES[family.family].filter(({ channel }) => isSupported(channel));
  const route = createHostIpcRoute({ instanceId, entries, ...admission,
    bindings: Object.fromEntries(Object.entries(bound).filter(([name]) => isSupported(name)).map(([name, handler]) => [name,
      (...args: Parameters<typeof handler>) => { const result = handler(args[0], args[1]); entered(); return result; }])),
    captureReplyScope: () => family.replyScope(),
  });
  const auth = () => ({ ...getActiveDataOwnerPushStamp(), authenticated: true, canEnterApp: true,
    account: { userId: ownerId } });
  const server = createHostServer({ token, instanceId, getAuthState: auth, isOwnerReady: () => true,
    events: hub, workerChangeOwner, ipcRoute: { ...route, async handle(input: Parameters<typeof route.handle>[0]) {
      const result = await route.handle(input);
      beforeResponse();
      return result;
    } }, probe: () => ({ runtime: { state: 'ready' } }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  function windowRead(transport: typeof fetch = fetch) {
    const proxy = createHostIpcProxy({ baseUrl, token, instanceId, readOwner: auth, applyAuthState() {}, fetch: transport });
    return (channel: string, value: unknown) => proxy.invoke(findHostIpcEntry(channel)!, [value]);
  }
  return { db, windowRead, hub, baseUrl, reopen, beforeResponse: (f: () => void) => { beforeResponse = f; }, entered: (f: () => void) => { entered = f; },
    change: createWorkerChangePublisher(() => true, event => hub.publish(event)) };
}

test('native member reads match the Desktop store for batches, missing and archived teams', async t => {
  const { db, windowRead } = await fixture(t);
  db.insert(botProfiles).values({ id: 'bot', displayName: 'Member', createdAt: 1, updatedAt: 1 }).run();
  db.insert(botSessionLinks).values({ id: 'link', botId: 'bot', sessionId: 'worker', role: 'collab', createdAt: 1 }).run();
  db.update(orcaWorkers).set({ executionDeviceId: 'other-device', remoteSessionId: 'remote-worker' })
    .where(eq(orcaWorkers.id, 'second')).run();
  const read = windowRead();
  const ids = ['absent', 'lead', 'lead'];
  const grouped = await listWorkersByLeads(ids);
  assert.deepEqual(grouped.lead.map(w => w.sessionId), ['second', 'worker']);
  assert.equal(grouped.lead[0].executionDevice?.remoteSessionId, 'remote-worker');
  assert.equal(grouped.lead[1].bot?.id, 'bot');
  assert.deepEqual(await read(batch, ids), JSON.parse(JSON.stringify(grouped)));
  assert.deepEqual(await read(single, 'lead'), JSON.parse(JSON.stringify(grouped.lead)));
  assert.deepEqual(await read(batch, []), {});
  assert.deepEqual(await read(batch, Array(200).fill('absent')), { absent: [] });
  await assert.rejects(read(batch, Array(201).fill('absent')), /INVALID_PARAMS/);
  assert.deepEqual(await read(team, 'missing'), null);
  db.update(sessions).set({ status: 'archived' }).where(eq(sessions.id, 'second')).run();
  assert.deepEqual((await read(single, 'lead') as { sessionId: string }[]).map(row => row.sessionId), ['worker']);
  db.update(sessions).set({ status: 'archived' }).where(eq(sessions.id, 'worker')).run();
  assert.deepEqual(await read(single, 'lead'), []);
  const activeTeam = await getTeamByLeadSession('lead');
  assert.equal(activeTeam?.status, 'active');
  assert.deepEqual(await read(teamByLead, 'lead'), activeTeam);
  assert.equal(await read(teamByLead, 'missing'), null);
  db.update(orcaTeams).set({ status: 'completed' }).where(eq(orcaTeams.id, 'team')).run();
  assert.deepEqual(await read(team, 'worker'), await getTeamByWorkerSession('worker'));
  assert.deepEqual(await read(single, 'lead'), []);
});

test('direct remote turns appear in single and batch member reads without taking over the stored lifecycle', async t => {
  const { db, windowRead, change } = await fixture(t);
  db.update(orcaWorkers).set({ executionDeviceId: 'other-device', remoteSessionId: 'remote-worker' })
    .where(eq(orcaWorkers.id, 'second')).run();
  let turn: 'running' | 'offline' | 'idle' = 'running';
  const remote = createOrcaRemoteWorkers({
    async remoteInvoke(_device, channel) {
      assert.equal(channel, 'maker:list-active');
      if (turn === 'offline') return { ok: false, error: { code: 'DEVICE_OFFLINE', message: 'offline' } };
      return { ok: true, result: { sessions: [{ sessionId: 'remote-worker', isTurnRunning: turn === 'running' }] } };
    },
    listDevices: async () => ({ devices: [] }), getTeamService: () => null,
    notifyBlockedInput: async () => false, broadcastOrcaWorkerChanged: change, readLeadTitle: async () => 'lead',
    log: { info() {}, warn() {} },
  });
  t.after(() => { setRemoteWorkerStatusProvider(null); remote.stop(); });
  setRemoteWorkerStatusProvider(remote.workerStatusProjection);
  remote.runtime.track({ workerId: 'second', teamId: 'team', leadSessionId: 'lead', proxySessionId: 'second',
    deviceId: 'other-device', remoteSessionId: 'remote-worker', lastBridgedMessageId: null }, { workingDir: '/remote' });
  const read = windowRead();
  const members = () => read(single, 'lead') as Promise<OrcaWorkerRecord[]>;
  for (const status of ['idle', 'done', 'error'] as const) {
    const idleSince = status === 'idle' ? 1000 : null;
    db.update(orcaWorkers).set({ status, idleSince }).where(eq(orcaWorkers.id, 'second')).run();
    turn = 'running';
    await remote.runtime.pollNow();
    const rows = await members();
    assert.deepEqual(rows.map(row => row.status), ['running', 'idle']);
    assert.equal(rows[0].idleSince, null);
    assert.equal(Object.hasOwn(rows[0].executionDevice!, 'isTurnRunning'), false);
    assert.deepEqual(await read(batch, ['lead']), { lead: rows });
    const stored = (await listWorkersByLeads(['lead'])).lead[0];
    assert.equal(stored.status, status);
    assert.equal(stored.idleSince, idleSince === null ? null : new Date(idleSince).toISOString());
    assert.equal(remote.runtime.hasPendingReport('second'), false);
    if (status === 'idle') {
      turn = 'offline';
      await remote.runtime.pollNow();
      const [offline] = await members();
      assert.equal(offline.executionDevice?.reachable, false);
      assert.equal(offline.status, status);
    }
    turn = 'idle';
    await remote.runtime.pollNow();
    assert.deepEqual((await members())[0], JSON.parse(JSON.stringify(stored)));
  }
  db.update(orcaWorkers).set({ status: 'running' }).where(eq(orcaWorkers.id, 'second')).run();
  assert.equal((await members())[0].status, 'running');
});

test('reads the current team for a Lead with an empty roster and a newer historical team', async t => {
  const { db, windowRead } = await fixture(t);
  db.update(orcaTeams).set({ status: 'completed', updatedAt: 30 }).where(eq(orcaTeams.id, 'team')).run();
  db.insert(orcaTeams).values({
    id: 'current-team', leadSessionId: 'lead', status: 'active', createdAt: 10, updatedAt: 20,
  }).run();
  const read = windowRead();

  assert.deepEqual(await read(single, 'lead'), []);
  const current = await read(teamByLead, 'lead') as { id: string; status: string };
  assert.equal(current.id, 'current-team');
  assert.equal(current.status, 'active');

  db.update(orcaTeams).set({ status: 'cancelled' }).where(eq(orcaTeams.id, 'current-team')).run();
  const historical = await read(teamByLead, 'lead') as { id: string; status: string };
  assert.equal(historical.id, 'team');
  assert.equal(historical.status, 'completed');
});

test('owner database replacement after SELECT and before HTTP delivery rejects the old result', async t => {
  const f = await fixture(t);
  f.beforeResponse(f.reopen);
  await assert.rejects(f.windowRead()(single, 'lead'), /OWNER_CHANGED/);
  await assert.rejects(f.windowRead()(teamByLead, 'lead'), /OWNER_CHANGED/);
  f.beforeResponse(() => {});
  assert.equal((await f.windowRead()(single, 'lead') as unknown[]).length, 2);
});

test('native read rejects an older Host that does not advertise the lead-team contract', async t => {
  const f = await fixture(t, undefined, { supportsLeadTeam: false });
  const paths: string[] = [];
  const read = f.windowRead((input, init) => {
    paths.push(new URL(String(input)).pathname);
    return fetch(input, init);
  });
  await assert.rejects(read(teamByLead, 'lead'), /\[UNSUPPORTED_CAPABILITY\]/);
  assert.deepEqual(paths, [HOST_IPC_MANIFEST_PATH]);
  assert.equal((await read(single, 'lead') as unknown[]).length, 2);
});

test('negotiated native events deliver one targeted refresh and an untagged generic event', async t => {
  const f = await fixture(t);
  const ready = latch(), delivered = latch(), drained = latch();
  let pending = false;
  const generic: unknown[] = [];
  const targeted: unknown[] = [];
  const bridge = startHostEventBridge({ baseUrl: f.baseUrl, token, instanceId, owner: getActiveDataOwnerPushStamp,
    orcaMemberRefresh: createOrcaMemberRefresh(() => pending ? null : getActiveDataOwnerPushStamp(), (leads, owner) => targeted.push({ leads, owner })),
    onConnectionState: state => { if (state.status === 'connected') ready.resolve(); },
    broadcast: event => {
      if ((event as { type: string }).type === 'drain') drained.resolve();
      else { generic.push(event); delivered.resolve(); }
    },
  });
  try {
    await ready.promise;
    f.change('lead');
    await delivered.promise;
    pending = true;
    f.change('pending');
    f.hub.publish({ type: 'drain' });
    await drained.promise;
    assert.deepEqual(targeted, [{ leads: ['lead'], owner: getActiveDataOwnerPushStamp() }]);
    assert.deepEqual(generic, [{ type: 'orca_worker_changed', sessionId: 'lead', seq: 1, leadSessionId: 'lead' }]);
  } finally { bridge(); }
  const { runtime } = f.hub.replay({ since: null });
  const owner = getActiveDataOwnerPushStamp();
  const replay = async (headers: Record<string, string>) => {
    const abort = new AbortController();
    try {
      const response = await fetch(f.baseUrl + '/events?protocol=2&since=0&runtime=' + runtime, {
        headers: { authorization: 'Bearer ' + token, ...headers }, signal: abort.signal,
      });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let frames = '';
      while (!frames.includes('"phase":"ready"')) {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        frames += decoder.decode(value, { stream: true });
      }
      return frames.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)))[1];
    } finally { abort.abort(); }
  };
  const headers = { 'x-cindy-host-instance': instanceId, 'x-cindy-orca-index': '1',
    'x-cindy-host-owner': ownerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
  assert.deepEqual(await replay({}), generic[0]);
  assert.deepEqual(await replay({ 'x-cindy-host-instance': instanceId }), generic[0]);
  assert.deepEqual((await replay(headers)).ownerStamp, owner);
  f.reopen();
  assert.deepEqual(await replay(headers), { type: 'host_event_hidden', seq: 1 });
});

test('first ready catches up the window that read before the stream and leaves a later mount at one read', async t => {
  const f = await fixture(t);
  const open = latch(), ready = latch(), drained = latch();
  const refresh = createOrcaMemberRefresh(getActiveDataOwnerPushStamp, () => assert.fail('unexpected replay'));
  const mounts = () => {
    const signal = new AbortController().signal;
    const read = f.windowRead();
    const reads: Promise<unknown>[] = [];
    const load = () => {
      refresh.observeListRead(['lead'], signal, leads => {
        assert.deepEqual(leads, ['lead']);
        load();
      });
      const result = read(single, 'lead').then(rows => (rows as { status: string }[])[0].status);
      reads.push(result);
      return result;
    };
    return { load, reads };
  };
  const early = mounts();
  const bridge = startHostEventBridge({ baseUrl: f.baseUrl, token, instanceId, owner: getActiveDataOwnerPushStamp,
    orcaMemberRefresh: refresh, beforeEvents: () => open.promise,
    onConnectionState: state => { if (state.status === 'connected') ready.resolve(); },
    broadcast: event => { if ((event as { type: string }).type === 'drain') drained.resolve(); },
  });
  try {
    assert.equal(await early.load(), 'idle');
    f.db.update(orcaWorkers).set({ status: 'running' }).run();
    f.change('lead');
    open.resolve();
    await ready.promise;
    const late = mounts();
    assert.equal(await late.load(), 'running');
    f.hub.publish({ type: 'drain' });
    await drained.promise;
    assert.deepEqual(await Promise.all(early.reads), ['idle', 'running']);
    assert.deepEqual(await Promise.all(late.reads), ['running']);
  } finally { open.resolve(); bridge(); }
});

test('after an invalidation the third member read still joins the blocked second SELECT', async t => {
  const f = await fixture(t);
  const left = f.windowRead(), right = f.windowRead();
  const prototype = Object.getPrototypeOf(f.db.select().from(orcaWorkers));
  const execute = prototype.execute;
  const selects: unknown[][] = [];
  const gates = [latch(), latch()];
  const started = [latch(), latch()];
  t.mock.method(prototype, 'execute', async function(this: { toSQL(): { params: unknown[] } }) {
    const n = selects.push(this.toSQL().params) - 1;
    const value = await execute.call(this);
    started[n]?.resolve();
    if (gates[n]) await gates[n].promise;
    return value;
  });
  const first = left(single, 'lead');
  await started[0].promise;
  f.db.update(orcaWorkers).set({ status: 'running' }).run();
  f.change('lead');
  const second = right(single, 'lead');
  await started[1].promise;
  gates[0].resolve();
  assert.equal((await first as { status: string }[])[0].status, 'idle');
  const joined = latch();
  f.entered(joined.resolve);
  const third = left(single, 'lead');
  await joined.promise;
  gates[1].resolve();
  const results = await Promise.all([second, third]);
  assert.deepEqual(results[0], results[1]);
  assert.equal((results[1] as { status: string }[])[0].status, 'running');
  assert.equal(selects.length, 2);
});

test('overlapping member batches select only missing leads and release failed queries', async t => {
  const f = await fixture(t);
  const read = f.windowRead();
  const prototype = Object.getPrototypeOf(f.db.select().from(orcaWorkers));
  const execute = prototype.execute;
  const entered = latch(), release = latch(), overlap = latch();
  const selects: unknown[][] = [];
  t.mock.method(prototype, 'execute', async function(this: { toSQL(): { params: unknown[] } }) {
    const n = selects.push(this.toSQL().params.slice(0, -2));
    if (n === 1) { entered.resolve(); await release.promise; }
    if (n === 2) overlap.resolve();
    if (n === 3) throw new Error('fixture SELECT failed');
    return execute.call(this);
  });
  const first = read(batch, ['one', 'two']);
  await entered.promise;
  const second = read(batch, ['two', 'three']);
  await overlap.promise;
  release.resolve();
  assert.deepEqual(await first, { one: [], two: [] });
  assert.deepEqual(await second, { two: [], three: [] });
  await assert.rejects(read(single, 'retry'));
  assert.deepEqual(await read(single, 'retry'), []);
  assert.deepEqual(selects, [['one', 'two'], ['three'], ['retry'], ['retry']]);
});

test('completed Host member reads check the original document and owner immediately before window delivery', async t => {
  const queue = createInputQueue({ getMaker: () => null, hub: { publish() {} } });
  t.after(() => queue.dispose());
  const f = await fixture(t, queue);
  for (const read of [f.windowRead(), f.windowRead()]) {
    for (const key of [team, single, batch]) {
      for (const transition of ['switch', 'return', 'pending', 'navigate', 'hold']) {
        const ready = latch(), deliver = latch(), controller = new AbortController();
        let owner: ReturnType<typeof getActiveDataOwnerPushStamp> | null = getActiveDataOwnerPushStamp();
        const value = deliverOrcaMemberRead(() => owner, controller.signal, async () => {
          const result = await read(key, key === batch ? ['lead'] : key === team ? 'worker' : 'lead');
          ready.resolve();
          await deliver.promise;
          return result;
        });
        await ready.promise;
        if (transition === 'switch') owner = { ...owner!, dataOwnerId: 'next' };
        if (transition === 'return') owner = { ...owner!, ownerGeneration: owner!.ownerGeneration + 2 };
        if (transition === 'pending') owner = null;
        if (transition === 'navigate') controller.abort();
        if (transition === 'hold') {
          const generation = queue.profileHoldGeneration();
          queue.holdForDesktop('fixture Desktop owns the profile');
          assert.equal(queue.profileHoldGeneration(), generation + 1);
          assert.equal(queue.isHeldForDesktop(), true);
        }
        deliver.resolve();
        if (transition === 'hold') {
          const result = await value;
          if (key === team) assert.equal((result as { id: string }).id, 'team');
          else assert.equal((key === batch ? (result as { lead: unknown[] }).lead : result as unknown[]).length, 2);
          assert.equal(await queue.releaseDesktopHold(), true);
        }
        else await assert.rejects(value, transition === 'navigate' ? /abort/i : /OWNER_CHANGED/);
      }
    }
  }
});

test('member manifest failures preserve transport errors and skip the business handler', async t => {
  const f = await fixture(t);
  for (const mode of ['missing', 'different', 'unavailable', 'once', 'repeat']) {
    let invoked = 0;
    f.entered(() => { invoked++; });
    let manifests = 0;
    const read = f.windowRead(async (url, init) => {
      if (!String(url).endsWith(HOST_IPC_MANIFEST_PATH)) return fetch(url, init);
      manifests++;
      if (mode === 'unavailable') return Response.json({}, { status: 401 });
      if (mode === 'once' || mode === 'repeat') {
        if (manifests === 1 || mode === 'repeat') throw new Error('fixture connection interrupted');
        return fetch(url, init);
      }
      const response = await fetch(url, init);
      const manifest = await response.json();
      manifest.entries = mode === 'missing' ? [] : [{ channel: single, fingerprint: 'different' }];
      return Response.json(manifest);
    });
    if (mode === 'once') assert.equal((await read(single, 'lead') as unknown[]).length, 2);
    else await assert.rejects(read(single, 'lead'), mode === 'unavailable' ? /PERMISSION_DENIED/
      : mode === 'repeat' ? /CONNECTION_FAILED/ : /UNSUPPORTED_CAPABILITY/);
    assert.equal(invoked, Number(mode === 'once'));
    assert.equal(manifests, mode === 'once' || mode === 'repeat' ? 2 : 1);
  }
});

test('member events keep the producing database identity through replay and discard delayed callbacks', async t => {
  const f = await fixture(t);
  const owner = getActiveDataOwnerPushStamp();
  f.change('lead');
  const [original] = f.hub.getEventsSince(0);
  assert.deepEqual(workerChangeOwner(original, owner), owner);
  assert.deepEqual(JSON.parse(JSON.stringify(original)), { type: 'orca_worker_changed', sessionId: 'lead', leadSessionId: 'lead', seq: 1 });
  assert.equal(workerChangeOwner(original, { ...owner, ownerGeneration: owner.ownerGeneration + 1 }), undefined);
  f.reopen();
  assert.equal(workerChangeOwner(original, owner), undefined);
  f.change('lead');
  assert.equal(f.hub.currentSeq(), 1);
  const second = createWorkerChangePublisher(() => true, event => f.hub.publish(event));
  second('lead');
  commitVolatileAppSession('cloud', 'next', true);
  second('lead');
  assert.equal(f.hub.currentSeq(), 2);
  assert.equal(workerChangeOwner(f.hub.getEventsSince(1)[0], owner), undefined);
});

test('complete replay coalesces each lead and lost history refreshes once per window', () => {
  const owner = { dataOwnerId: ownerId, ownerGeneration: 3 };
  let active = owner;
  const sent: (string[] | null)[] = [];
  const refresh = createOrcaMemberRefresh(() => active, leads => sent.push(leads));
  refresh.state({ status: 'connected', connection: 1, recovery: 1, reason: 'initial' }, owner);
  let connection = 1, recovery = 1;
  for (const reason of ['complete', 'restarted', 'history-lost', 'invalid-cursor', 'initial'] as const) {
    refresh.state({ status: 'connecting', connection: ++connection, recovery }, owner);
    if (reason === 'complete') {
      refresh.event('one', owner);
      refresh.event('one', owner);
      refresh.event('two', owner);
    } else recovery++;
    const ready = { status: 'connected' as const, connection, recovery, reason: reason === 'complete' ? 'initial' as const : reason };
    refresh.state(ready, owner);
    refresh.state(ready, owner);
  }
  assert.deepEqual(sent, [['one', 'two'], null, null, null, null]);
  refresh.state({ status: 'connecting', connection: ++connection, recovery }, owner);
  refresh.event('stale', owner);
  active = { ...owner, ownerGeneration: 4 };
  refresh.state({ status: 'connected', connection, recovery }, active);
  refresh.event('absent', undefined);
  assert.equal(sent.length, 5);
});
