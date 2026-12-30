import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { COMPOSER_DRAFT_CHANGED_CHANNEL } from '@cindy/device-link';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { publishHostComposerDraftChanges } from '../agent/composer-drafts.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import { wave4SessionRecords } from './wave4-session-records.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchTwoSources } from './wiring/services.js';

const entries = HOST_IPC_FAMILIES['wave4-session-records'];
const list = 'maker:composer-draft:list', mutate = 'maker:composer-draft:mutate';
const lifetime = 'internal:document-lifetime';

const draftPush = (event: Record<string, any>) => event.type === 'plugin_push' && event.channel === COMPOSER_DRAFT_CHANGED_CHANNEL;

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'draft-push-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', 'global'), importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  let leaseCurrent = true;
  const current = () => leaseCurrent;
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent: () => assert.ok(current()),
    async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => false);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  t.after(() => { leaseCurrent = false; });
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); db.db.close(); });
  await mkdir(ownerScopedUserDataPath(), { recursive: true });
  const readOwner = getActiveDataOwnerPushStamp;
  const owner = readOwner();
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const original = createHostConfirmations({ current });
  t.after(original.close);
  const authority = { readOwnerStamp: readOwner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent, profileHoldGeneration: () => 0 };
  const instanceId = 'draft-push-host';
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId, admission: () => occupancy.admission,
    heldReason: () => null, maker: () => null, orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  const services = { profileDir: profile, captureWave4: owners.capture, admission: occupancy.admission,
    taskWriteAdmission: authority, generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} }, inputQueue: {}, profileHolds: {}, hostLog: { warn: (message: string) => context.diagnostic(message) }, ownerBoundary: {}, interactionBroker: {} };
  const source = { current };
  const start = await owners.beginStartup();
  start({ ...source, rotate: async () => assert.fail(), im: { official: () => null },
    second: batchTwoSources(services as never, source as never) });
  t.after(owners.retire);
  const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
  const mismatches: unknown[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({ entries, instanceId, readOwnerStamp: readOwner,
    log: (record: { outcome: string }) => { if (record.outcome === 'result_mismatch') mismatches.push(record); },
    assertWritable: authority.assertWritable, bindings: wave4SessionRecords.bind(assembly) });
  const token = randomUUID();
  const hub = createEventHub();
  t.after(publishHostComposerDraftChanges(hub.publish));
  const server = createHostServer({ token, instanceId, ipcRoute: route, events: hub, isOwnerReady: () => true,
    requiresNativeOwnerEvent, readSessionOwnerStamp: readOwner, connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function window() {
    const doc = randomUUID(), connection = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connection, 'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = (channel: string, body: object) => fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
      method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': doc, 'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]) },
      body: JSON.stringify({ ...body, owner }),
    });
    assert.equal((await post(list, { args: [] })).status, 403);
    assert.equal((await route.handle({ channel: list, caller: 'device', headers, body: { args: [], owner } })).status, 403);
    const ready = Promise.withResolvers<void>();
    const events: Record<string, any>[] = [];
    const firstDraft = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject,
      onEvent(event) {
        events.push(event);
        if (draftPush(event)) firstDraft.resolve();
      },
      onState(s) { if (s.status === 'connected') ready.resolve(); } });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    return { events, firstDraft: firstDraft.promise, call: (channel: string, args: unknown[]) =>
      post(channel, { args, documentTicket: ticket }) };
  }
  async function replay(as: { dataOwnerId: string | null; ownerGeneration: number }, cursor?: { runtime: string; seq: number }) {
    const query = new URLSearchParams({ protocol: '2', ...(cursor && { since: String(cursor.seq), runtime: cursor.runtime }) });
    const response = await fetch(url + '/events?' + query, { headers: { authorization: 'Bearer ' + token,
      'x-cindy-host-instance': instanceId, 'x-cindy-host-owner': as.dataOwnerId ?? '',
      'x-cindy-host-owner-generation': String(as.ownerGeneration) } });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader(), decoder = new TextDecoder();
    let text = '';
    while (!text.includes('"phase":"ready"')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    const frames = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const start = frames.find(frame => frame.type === 'host_stream' && frame.phase === 'start');
    return { text, cursor: { runtime: start.runtime as string, seq: start.seq as number },
      events: frames.filter(frame => frame.type !== 'host_stream') };
  }
  return { window, replay, owner };
}

const edit = (text: string) => ({ op: 'setText', sessionKey: 'test-session', text, baseRevision: 0, updatedAt: Date.now() });

test('a draft typed in one window updates the other window of the account and stays hidden from the next account', { timeout: 10_000 }, async context => {
  const f = await fixture(context);
  const a = await f.window(), b = await f.window();
  const { cursor } = await f.replay(f.owner);
  const typed = await a.call(mutate, [edit('typed in window A')]);
  assert.equal(typed.status, 200);
  assert.equal((await typed.json()).result.applied, true);
  await b.firstDraft;
  const delivered = b.events.filter(draftPush);
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0].ownerStamp, f.owner);
  assert.equal(delivered[0].payload.op, 'setText');
  assert.equal(delivered[0].payload.sessionKey, 'test-session');
  assert.equal(delivered[0].payload.draft.text, 'typed in window A');
  const snapshot = await b.call(list, []);
  assert.equal(snapshot.status, 200);
  assert.equal(delivered[0].payload.revision, (await snapshot.json()).result.drafts[0].revision);
  await a.firstDraft;
  assert.equal(a.events.filter(draftPush).length, 1);
  const sameAccount = await f.replay(f.owner, cursor);
  assert.deepEqual(sameAccount.events.filter(draftPush).map(event => event.payload.draft.text), ['typed in window A']);
  commitVolatileAppSession('cloud', 'successor', true);
  const successor = getActiveDataOwnerPushStamp();
  assert.notEqual(successor.dataOwnerId, f.owner.dataOwnerId);
  assert.notEqual((await a.call(list, [])).status, 200);
  const nextAccount = await f.replay(successor, cursor);
  assert.equal(nextAccount.text.includes('typed in window A'), false);
  assert.deepEqual(nextAccount.events.filter(draftPush), []);
  assert.ok(nextAccount.events.some(event => event.type === 'host_event_hidden'
    && event.seq === sameAccount.events.find(draftPush)?.seq));
  commitVolatileAppSession('cloud', 'fixture', true);
  const returned = getActiveDataOwnerPushStamp();
  assert.equal(returned.dataOwnerId, f.owner.dataOwnerId);
  assert.notEqual(returned.ownerGeneration, f.owner.ownerGeneration);
  const later = await f.replay(returned, cursor);
  assert.equal(later.text.includes('typed in window A'), false);
  assert.deepEqual(later.events.filter(draftPush), []);
  assert.ok(later.events.some(event => event.type === 'host_event_hidden'
    && event.seq === sameAccount.events.find(draftPush)?.seq));
});
