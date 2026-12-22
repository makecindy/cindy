import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { HOST_INSTANCE_HEADER, HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_FAMILIES, HOST_IPC_MANIFEST_PATH, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { loadAgentInputQueueSnapshotState } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createSessionControlAdmission } from './wiring/services.js';
import { wireSessionRecords } from './wiring/session-records.js';

const entries = HOST_IPC_FAMILIES['session-records-mount'];
const expand = 'maker:input:set-expanded';
const snapshot = 'maker:issues:snapshot-mine';
const capability = 'maker:input:session-reference-capability';

async function setup(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'session-records-')));
  configureUserDataDir(root);
  const state = { owner: { dataOwnerId: 'account-a', ownerGeneration: 3 }, boundary: false, hold: 0,
    leased: true, afterLoad: () => {}, afterPublish: () => {}, events: 0 };
  const dbFile = path.join(root, 'account.db');
  const open = () => {
    const db = new Database(dbFile);
    db.exec('CREATE TABLE IF NOT EXISTS agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
    setCurrentDbClient(client, state.owner.dataOwnerId);
    return db;
  };
  let db = open();
  const lease = { profile: root, assertDeliveryCurrent() { if (!state.leased) throw Error('retired'); },
    assertCurrent() { this.assertDeliveryCurrent(); if (state.hold) throw Error('held'); }, release() { state.leased = false; } };
  const admission = createSessionControlAdmission(lease, () => state.owner, () => () => {})!;
  const authority = { readOwnerStamp: () => state.owner, isOwnerBoundaryPending: () => state.boundary,
    profileHoldGeneration: () => state.hold, assertWritable() { if (state.hold) throw Error('held'); } };
  const queue = createInputQueue({
    getMaker: () => ({ getSession: () => null, getSessionMeta: () => null }), getOwner: getCurrentDbClientSnapshot,
    async loadQueueSnapshot(id: string, options?: { repair?: boolean }) {
      const value = await loadAgentInputQueueSnapshotState(id, options);
      state.afterLoad();
      return value;
    },
    hub: { publish(event: { type: string; projection?: { queueExpanded?: boolean } }) {
      if (event.type === 'input_projection' && event.projection?.queueExpanded) {
        state.events++;
        state.afterPublish();
      }
    } },
  });
  const { sessionRecordOperations } = wireSessionRecords({ profileDir: root, admission: lease, sessionControlAdmission: admission,
    taskWriteAdmission: authority, inputQueue: queue });
  const route = createHostIpcRoute({ instanceId: 'host', entries, bindings: sessionRecordOperations,
    readOwnerStamp: () => state.owner, isOwnerBoundaryPending: () => state.boundary, assertWritable: authority.assertWritable });
  t.after(async () => { admission.dispose(); clearCurrentDbClient(); db.close(); await fs.rm(root, { recursive: true, force: true }); });
  const invoke = (channel: string, args: unknown[] = [], native = true) => route.handle({
    channel, body: { owner: { ...state.owner }, args }, caller: 'local-api:host', trustedNativeClient: native,
    headers: { [HOST_INSTANCE_HEADER]: 'host', [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'doc',
      [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entries.find(entry => entry.channel === channel)!) },
  });
  const reopen = () => { clearCurrentDbClient(); db.close(); db = open(); };
  const seed = (id: string) => db.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, ?)').run(id, 'malformed', 1);
  const stored = (id: string) => db.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id=?').pluck().get(id);
  return { root, state, route, invoke, reopen, queue, seed, stored };
}

test('native manifest excludes untrusted requests and a replaced account database invalidates a prepared snapshot', async t => {
  const f = await setup(t);
  for (const entry of entries) assert.equal((await f.invoke(entry.channel, [], false)).status, 403);
  const directory = ownerScopedPath(f.root, f.state.owner.dataOwnerId);
  await fs.mkdir(directory, { recursive: true });
  const record = { cachedAt: new Date().toISOString(), items: [], githubEnhancement: null };
  await fs.writeFile(path.join(directory, 'my-issues-snapshot.json'), JSON.stringify({ snapshot: record }));
  const response = await f.invoke(snapshot);
  assert.deepEqual(response.body, { ok: true, result: record });
  const finish = await response.prepareReply!();
  f.reopen();
  assert.equal(finish().status, 409);
  assert.deepEqual((await f.invoke(snapshot)).body, { ok: true, result: record });
  const otherDirectory = ownerScopedPath(f.root, 'account-b');
  await fs.rename(directory, otherDirectory);
  await fs.symlink(otherDirectory, directory, 'junction');
  assert.deepEqual((await f.invoke(snapshot)).body, { ok: true, result: null });
  const capabilityReply = await f.invoke(capability);
  assert.deepEqual(capabilityReply.body, { ok: true, result: { supported: true, version: 1 } });
  const deliver = await capabilityReply.prepareReply!();
  f.state.leased = false;
  assert.equal(deliver().status, 409);
});

test('a native projection write rechecks its original authority after reading the SQLite queue', async t => {
  const f = await setup(t);
  const invalidations = [
    () => { f.state.hold++; }, () => { f.state.boundary = true; },
    () => { f.state.owner = { ...f.state.owner, ownerGeneration: f.state.owner.ownerGeneration + 1 }; },
    () => { f.state.leased = false; }, f.reopen,
  ];
  for (const [index, invalidate] of invalidations.entries()) {
    f.state.afterLoad = invalidate;
    const id = 'queued-' + index;
    assert.notEqual((await f.invoke(expand, [id, true])).status, 200);
    assert.equal(f.queue.projection(id).queueExpanded, false);
    assert.equal(f.state.events, 0);
    f.state.hold = 0;
    f.state.boundary = false;
    f.state.leased = true;
  }
});

test('a hold beginning with the published projection preserves the committed receipt', async t => {
  const f = await setup(t);
  f.state.afterPublish = () => { f.state.hold++; };
  const reply = await f.invoke(expand, ['committed', true]);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(f.queue.projection('committed').queueExpanded, true);
  assert.equal(f.state.events, 1);
  assert.equal((await reply.prepareReply!())().status, 200);
});

test('the Desktop proxy loses a committed reply and reports RESULT_UNKNOWN without publishing the projection twice', async t => {
  const f = await setup(t);
  let calls = 0;
  let receivedStatus: number | undefined;
  f.seed('lost-reply');
  const owner = { ...f.state.owner, canEnterApp: true };
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:1', token: 'fixture', instanceId: 'host', readOwner: () => owner,
    applyAuthState() { throw Error('Unexpected account refresh'); },
    async fetch(input, init) {
      const pathname = new URL(String(input)).pathname;
      if (pathname === HOST_IPC_MANIFEST_PATH) return Response.json(f.route.manifest());
      if (pathname === '/api/auth/state') return Response.json(owner);
      assert.equal(decodeURIComponent(pathname.split('/').pop()!), expand);
      calls++;
      const response = await f.route.handle({ channel: expand, caller: 'local-api:host', trustedNativeClient: true,
        headers: init!.headers as Record<string,string>, body: JSON.parse(String(init!.body)) });
      receivedStatus = response.status;
      throw new TypeError('Connection lost after commit');
    },
  });
  const entry = entries.find(value => value.channel === expand)!;
  const args = ['lost-reply', true];
  await assert.rejects(proxy.invoke(entry, args, { id: 'doc', signal: new AbortController().signal }), { code: 'RESULT_UNKNOWN' });
  assert.equal(calls, 1);
  assert.equal(receivedStatus, 200);
  assert.equal(f.queue.projection('lost-reply').queueExpanded, true);
  assert.equal(f.state.events, 1);
  f.reopen();
  assert.equal(f.stored('lost-reply'), 'malformed');
});
