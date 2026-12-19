import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import { wave4BotRecordsFamily } from './wave4-bot-records.js';
import { wireWave4BotRecords } from './wiring/wave4-bot-records.js';

const ACTION = 'maker:bot-lifecycle:action';

async function lifecycle(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-lifecycle-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global'), source = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const state = { held: false, generation: 0, onStop: undefined as undefined | (() => void),
    onRebuild: undefined as undefined | (() => unknown) };
  const busy = { running: false, recovering: false, pending: false, rebuild: 'rebuilt' };
  const occupancy = await admitHostProfile(profile, root, { target: profile, importSource: source,
    assertCurrent() {}, verifyRetirement: async profile => ({
      profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  t.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  const { db } = opened;
  db.prepare(`INSERT INTO sessions(id,title,working_dir,agent_kind,source,status,created_at,updated_at)
    VALUES ('canonical','Example','/','pi','bot','active',1,1)`).run();
  db.prepare(`INSERT INTO bot_profiles(id,display_name,status,current_version,canonical_session_id,created_at,updated_at)
    VALUES ('example','Example','active',1,'canonical',1,1)`).run();
  db.prepare("INSERT INTO bot_profile_versions(id,bot_id,version,capabilities_json,created_at) VALUES ('v1','example',1,'{}',1)").run();
  db.prepare(`INSERT INTO bot_session_links(id,bot_id,session_id,profile_version,role,created_at)
    VALUES ('example:canonical','example','canonical',1,'canonical',1)`).run();
  const workspace = path.join(botProfileDir(ownerScopedUserDataPath(), 'example'), 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const readOwner = () => getActiveDataOwnerPushStamp();
  const authority = { readOwnerStamp: readOwner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => lease.assertCurrent(), profileHoldGeneration: () => state.generation };
  const queue: string[] = [];
  let rebuilding = 0, peak = 0;
  const published: Array<Record<string, unknown>> = [];
  const inputQueue = {
    refreshCompanionResources() {},
    async stopCompanion(id: string, check: () => void) { check(); queue.push('stop:' + id); state.onStop?.(); },
    async closeRuntime(id: string) { queue.push('close:' + id); },
    withTaskInputSuspended: <T>(ids: string[], work: () => Promise<T>) => { queue.push('suspend:' + ids.join()); return work(); },
    isTurnRunning: () => busy.running,
    isTurnRecovering: () => busy.recovering,
    hasPendingQueuedWork: () => busy.pending,
    async rebuildCompanionContext(id: string, check: () => void) {
      check();
      if (busy.rebuild !== 'rebuilt') return busy.rebuild;
      queue.push('rebuild:' + id);
      peak = Math.max(peak, ++rebuilding);
      try {
        await state.onRebuild?.();
        check();
        queue.push('rebuilt:' + id);
        return 'rebuilt';
      } finally { rebuilding -= 1; }
    },
  };
  assert.ok(HOST_FAMILY_ASSEMBLY.includes(wave4BotRecordsFamily));
  const assembly = testAssemblyContext({ profileDir: profile, admission: lease, localDbAdmission: authority,
    eventHub: { publish(event: Record<string, unknown>) { published.push(event); } },
    ...wireWave4BotRecords({ captureMaintenance: () => null, admission: lease, agentGraph: null, inputQueue,
      hostLog: createLogger('bot-lifecycle-test'), captureWave4: () => null, captureOfficialIm: () => null, sessionControlAdmission: undefined, telegram: null }) });
  const entries = HOST_IPC_FAMILIES['wave4-bot-records']!;
  const instanceId = randomUUID(), token = randomUUID();
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({ instanceId, entries, bindings: wave4BotRecordsFamily.bind(assembly), readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, assertWritable: () => lease.assertCurrent(),
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event.outcome); } });
  const confirmations = createHostConfirmations({ current: () => true });
  t.after(confirmations.close);
  const server = createHostServer({ instanceId, token, events: createEventHub(), isOwnerReady: () => true, readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => register(doc, readOwner(), deliver) });
    },
    ipcRoute: route,
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const owner = readOwner(), connection = randomUUID(), document = randomUUID();
  const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': connection,
    'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
  const send = async (channel: string, body: object) => {
    const entry = entries.find(item => item.channel === channel);
    const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: document,
        ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }) }, body: JSON.stringify({ ...body, owner }),
    });
    return { status: response.status, body: await response.json() };
  };
  const act = (request: object, documentTicket?: string) => send(ACTION, { args: [request], ...(documentTicket ? { documentTicket } : {}) });
  assert.equal((await act({ botId: 'example', action: 'pause' })).status, 403);
  const ready = Promise.withResolvers<void>();
  const stream = startHostEventStream({ confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
    onState(next) { if (next.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
  t.after(() => stream.stop());
  await ready.promise;
  const lifetime = await send('internal:document-lifetime', { operation: 'open', born: Date.now() });
  assert.equal(lifetime.status, 200);
  const ticket: string = lifetime.body.result;
  const status = () => db.prepare("SELECT status FROM bot_profiles WHERE id='example'").pluck().get();
  const events = () => db.prepare("SELECT event_type FROM bot_lifecycle_events WHERE bot_id='example' ORDER BY created_at, rowid").pluck().all();
  const setStatus = (value: string) => db.prepare("UPDATE bot_profiles SET status=? WHERE id='example'").run(value);
  return { state, busy, queue, published, owner, workspace, status, setStatus, events, release: occupancy.release, peak: () => peak,
    act: (request: object) => act(request, ticket),
    retire: async () => assert.equal((await send('internal:document-lifetime', { operation: 'retire', ticket })).status, 200) };
}

test('pausing and resuming a companion on the Host stops its task and tells only the owner windows', async t => {
  const f = await lifecycle(t);
  const paused = await f.act({ botId: 'example', action: 'pause' });
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  assert.deepEqual(paused.body.result, { botId: 'example', action: 'pause', status: 'paused',
    affected: { sessions: 1, routes: 0, automations: 0, delegations: 0, deliveries: 0, worktrees: 0 } });
  assert.equal(f.status(), 'paused');
  assert.deepEqual(f.events(), ['pause-requested', 'paused']);
  assert.deepEqual(f.queue, ['stop:canonical', 'close:canonical']);
  const changed = { type: 'plugin_push', channel: 'maker:bot-lifecycle:changed', ownerStamp: f.owner };
  assert.deepEqual(f.published, [{ ...changed, payload: { botId: 'example', action: 'pause' } },
    { type: 'companion_roster_changed', ownerStamp: f.owner }]);
  assert.equal(requiresNativeOwnerEvent(f.published[0]!), true, 'only the producing owner generation receives the notice');
  assert.equal(requiresNativeOwnerEvent({ ...changed, ownerStamp: undefined }), false);
  const resumed = await f.act({ botId: 'example', action: 'resume' });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(resumed.body.result.status, 'active');
  assert.equal(f.status(), 'active');
  assert.deepEqual(f.events(), ['pause-requested', 'paused', 'resumed']);
  assert.deepEqual(f.queue, ['stop:canonical', 'close:canonical']);
  assert.deepEqual(f.published.slice(2), [{ ...changed, payload: { botId: 'example', action: 'resume' } },
    { type: 'companion_roster_changed', ownerStamp: f.owner }]);
});

test('delete is refused before touching the companion', async t => {
  const f = await lifecycle(t);
  const refused = await f.act({ botId: 'example', action: 'delete', confirmName: 'Example' });
  assert.notEqual(refused.status, 200);
  assert.equal(refused.body.error?.code, 'UNSUPPORTED_CAPABILITY', JSON.stringify(refused.body));
  assert.equal(f.status(), 'active');
  assert.deepEqual(f.events(), []);
  assert.deepEqual(f.queue, []);
  assert.deepEqual(f.published, []);
  assert.ok(fs.existsSync(f.workspace));
});

test('a pause without the original window or writer changes nothing it has not already committed', async t => {
  const f = await lifecycle(t);
  f.state.held = true;
  assert.notEqual((await f.act({ botId: 'example', action: 'pause' })).status, 200);
  f.state.held = false;
  f.state.generation++;
  f.state.onStop = () => { f.state.generation++; };
  const handed = await f.act({ botId: 'example', action: 'pause' });
  assert.notEqual(handed.status, 200);
  assert.equal(f.status(), 'paused');
  assert.deepEqual(f.events(), ['pause-requested']);
  assert.deepEqual(f.published, []);
  f.state.onStop = undefined;
  await f.retire();
  assert.notEqual((await f.act({ botId: 'example', action: 'resume' })).status, 200);
  f.release();
  assert.notEqual((await f.act({ botId: 'example', action: 'resume' })).status, 200);
  assert.equal(f.status(), 'paused');
  assert.deepEqual(f.events(), ['pause-requested']);
  assert.deepEqual(f.published, []);
});

const restart = { botId: 'example', action: 'restart' };

test('restarting a companion rebuilds only its original session once and tells only the owner windows', async t => {
  const f = await lifecycle(t);
  f.setStatus('error');
  const restarted = await f.act(restart);
  assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
  assert.deepEqual(restarted.body.result, { botId: 'example', action: 'restart', status: 'active',
    affected: { sessions: 1, routes: 0, automations: 0, delegations: 0, deliveries: 0, worktrees: 0 } });
  assert.equal(f.status(), 'active');
  assert.deepEqual(f.queue, ['rebuild:canonical', 'rebuilt:canonical'], 'the queue is never stopped, cleared or closed');
  const changed = { type: 'plugin_push', channel: 'maker:bot-lifecycle:changed', ownerStamp: f.owner };
  assert.deepEqual(f.published, [{ ...changed, payload: { botId: 'example', action: 'restart' } },
    { type: 'companion_roster_changed', ownerStamp: f.owner }]);
  assert.equal(requiresNativeOwnerEvent(f.published[0]!), true);
});

test('a busy companion keeps its work and queued messages and is never reported as restarted', async t => {
  const f = await lifecycle(t);
  f.setStatus('error');
  for (const flag of ['running', 'recovering', 'pending'] as const) {
    f.busy[flag] = true;
    const refused = await f.act(restart);
    assert.equal(refused.body.error?.code, 'PRECONDITION_FAILED', flag + ': ' + JSON.stringify(refused.body));
    f.busy[flag] = false;
  }
  f.busy.rebuild = 'busy';
  const raced = await f.act(restart);
  assert.equal(raced.body.error?.code, 'PRECONDITION_FAILED', JSON.stringify(raced.body));
  assert.equal(f.status(), 'error');
  assert.deepEqual(f.events(), []);
  assert.deepEqual(f.queue, []);
  assert.deepEqual(f.published, []);
});

test('a restart that loses its writer, Host generation or window while rebuilding never reports success', async t => {
  const f = await lifecycle(t);
  f.setStatus('error');
  const losses: Array<[string, () => unknown]> = [
    ['hold', () => { f.state.held = true; }],
    ['generation', () => { f.state.generation++; }],
    ['window', () => f.retire()],
  ];
  for (const [label, lose] of losses) {
    f.state.onRebuild = lose;
    const result = await f.act(restart);
    assert.notEqual(result.status, 200, label + ': ' + JSON.stringify(result.body));
    f.state.onRebuild = undefined;
    f.state.held = false;
  }
  assert.deepEqual(f.queue, ['rebuild:canonical', 'rebuild:canonical', 'rebuild:canonical'], 'no rebuild commits after the loss');
  assert.equal(f.status(), 'error');
  assert.deepEqual(f.events(), []);
  assert.deepEqual(f.published, []);
});

test('two restarts at once never rebuild together and each rebuilds the original session once', async t => {
  const f = await lifecycle(t);
  const gate = Promise.withResolvers<void>();
  f.state.onRebuild = () => { f.state.onRebuild = undefined; return gate.promise; };
  const first = f.act(restart);
  const second = f.act(restart);
  // real-wait: give a second restart that skipped the companion lock time to start its own rebuild
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(f.queue, ['rebuild:canonical']);
  gate.resolve();
  const results = await Promise.all([first, second]);
  for (const result of results) assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(f.queue, ['rebuild:canonical', 'rebuilt:canonical', 'rebuild:canonical', 'rebuilt:canonical']);
  assert.equal(f.peak(), 1);
  assert.equal(f.status(), 'active');
});
