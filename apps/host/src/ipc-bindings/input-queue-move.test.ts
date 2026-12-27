import assert from 'node:assert/strict';
import nativeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { checkHostIpcArgs, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { HOST_CONTRACT_CHANNELS } from '@cindy/maker-shared/host-channel-contract';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import {
  awaitAgentInputQueueSnapshotPersistence,
  loadAgentInputQueueSnapshotState,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { resetTaskMoveFenceForTest } from '../../../desktop/src/main/task-migration/moveFence.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { makerInputEditAssembly } from '../assembly/maker-input-edit.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

test('local move persists the order, checks authorization at mutation, and keeps both editor keys native-only', async t => {
  const entry = findHostIpcEntry('maker:input:move')!;
  assert.deepEqual(entry.audience, ['local']);
  assert.equal(checkHostIpcArgs(entry, ['task', 'b', 0, { expectedClearBoundaryMs: null }]), null);
  assert.ok(checkHostIpcArgs(entry, ['task', 'b', Infinity]));
  for (const channel of ['maker:input:update-content', 'maker:input:set-edit-lock', 'maker:input:update-text']) {
    const editor = findHostIpcEntry(channel);
    assert.deepEqual([editor?.audience, editor?.nativeOnly, editor?.documentScope], [['local'], true, 'connection']);
  }
  assert.ok(!HOST_CONTRACT_CHANNELS.some(row => row.desktopChannel === entry.channel));
  const db = new Database(':memory:');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, 'owner');
  t.after(() => { clearCurrentDbClient(client); db.close(); });
  db.exec(`CREATE TABLE agent_input_queue_snapshots (
    session_id TEXT PRIMARY KEY, payload TEXT, updated_at INTEGER,
    source TEXT, message_id TEXT, authority TEXT, phase TEXT, target_session_id TEXT, target_client_id TEXT
  )`);
  const item = (clientId: string): AgentInputQueuedMessage => ({
    clientId, text: clientId, model: 'test', effort: '', workingDir: '.', permissionMode: 'ask',
    createOpts: { agentKind: 'codex', workingDir: '.', model: 'test' }, persistedContent: clientId,
    chatMessage: { clientId, role: 'user', content: clientId },
  });
  await saveAgentInputQueueSnapshot('task', ['a', 'b', 'c'].map(item), false, true);
  let source = 'manual';
  let afterRead = () => {};
  const queue = createInputQueue({
    readSession: async () => { afterRead(); return { source }; },
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    persistQueueSnapshot: async (...args: Parameters<typeof saveAgentInputQueueSnapshot>) => {
      if (process.env.F03_SLOW_FS === '1') await new Promise(resolve => setTimeout(resolve, 8));
      await saveAgentInputQueueSnapshot(...args);
    },
    getMaker: () => null,
  });
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  const ctx = testAssemblyContext({
    moveQueuedInput: queue.moveLocal,
    mergeQueuedInputs: queue.mergeLocal,
    localDbAdmission: { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 0, assertWritable() {} },
  });
  const invoke = makerInputEditAssembly.bind(ctx)['maker:input:move'];
  let authorized = true;
  const request = { caller: 'local' as const, owner, signal: new AbortController().signal,
    assertCallerAuthorized() { if (!authorized) throw new Error('authorization changed'); } };
  const move = (key: string, opts?: object) => Promise.resolve(invoke(['task', key, 0, opts], request));
  const order = async () => (await loadAgentInputQueueSnapshotState('task')).items.map(it => it.clientId);
  await queue.setInteractionLock('task', 'drag', true);
  const receipt = await move('b', { expectedClearBoundaryMs: null }) as { queueInteractionLocks: string[] };
  assert.deepEqual(receipt.queueInteractionLocks, ['drag']);
  assert.deepEqual(await order(), ['b', 'a', 'c']);
  await assert.rejects(move('a', { expectedClearBoundaryMs: 2 }), /CLEARED/);
  const merge = makerInputEditAssembly.bind(ctx)['maker:input:merge'];
  for (const invalid of [['a', 'a'], ['a', , 'b'], [, 'b']]) {
    assert.throws(() => merge(['task', invalid], request), /distinct client IDs/);
  }
  const previous = await order();
  await assert.rejects(Promise.resolve(merge(['task', ['b', 'a']], request)), /busy/);
  assert.deepEqual(await order(), previous);
  await queue.setInteractionLock('task', 'drag', false);
  source = 'review';
  await assert.rejects(move('a'), /UNSUPPORTED_CAPABILITY/);
  source = 'manual';
  afterRead = () => { authorized = false; };
  await assert.rejects(move('a'), /authorization changed/);
  assert.deepEqual(await order(), ['b', 'a', 'c']);
  authorized = true;
  afterRead = () => {};
  for (const invalid of [['b', 'c'], ['a', 'b']]) {
    await assert.rejects(Promise.resolve(merge(['task', invalid], request)), /cannot be merged/);
  }
  assert.deepEqual(await order(), ['b', 'a', 'c']);
  const merged = await merge(['task', ['b', 'a']], request) as { pendingQueue: AgentInputQueuedMessage[] };
  assert.deepEqual(merged.pendingQueue.map(item => [item.clientId, item.text]), [['b', 'b\n\na'], ['c', 'c']]);
  assert.deepEqual(await order(), ['b', 'c']);
});

test('cold local move and merge check move fence and authority before read-only restore without repairing SQLite or broadcasting', async t => {
  const dir = nativeFs.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'move-cold-restore-')));
  const previousAppDir = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  configureAppDataDir(dir);
  configureUserDataDir(dir);
  commitVolatileAppSession('cloud', 'owner', true);
  resetTaskMoveFenceForTest();
  const db = new Database(':memory:');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, 'owner');
  db.exec(`CREATE TABLE agent_input_queue_snapshots (
    session_id TEXT PRIMARY KEY, payload TEXT, updated_at INTEGER,
    source TEXT, message_id TEXT, authority TEXT, phase TEXT, target_session_id TEXT, target_client_id TEXT
  )`);
  let queue: ReturnType<typeof createInputQueue> | undefined;
  t.after(async () => {
    try {
      await queue?.dispose();
    } finally {
      resetTaskMoveFenceForTest();
      clearCurrentDbClient(client);
      db.close();
      if (previousAppDir === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previousAppDir;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  const item = (clientId: string, extra: Record<string, unknown> = {}): AgentInputQueuedMessage => ({
    clientId, text: clientId, model: 'test', effort: '', workingDir: dir, permissionMode: 'ask',
    createOpts: { agentKind: 'codex', workingDir: dir, model: 'test' }, persistedContent: clientId,
    chatMessage: { clientId, role: 'user', content: clientId },
    ...extra,
  } as AgentInputQueuedMessage);
  const rowOf = (id: string) =>
    db.prepare('SELECT payload, updated_at AS updatedAt FROM agent_input_queue_snapshots WHERE session_id = ?').get(id);
  const gate = () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = true;
    return {
      entered: entered.promise,
      release: () => release.resolve(),
      async wait() {
        if (!armed) return;
        armed = false;
        entered.resolve();
        await release.promise;
      },
    };
  };

  let moveSeq = 0;
  const writeMove = async (sessionId: string, stage: 'complete' | 'transferring') => {
    const records = path.join(ownerScopedPath('task-copies'), 'records');
    await fs.mkdir(records, { recursive: true });
    await fs.writeFile(path.join(records, `move-${sessionId}-${++moveSeq}.json`), JSON.stringify({
      kind: 'outgoing', move: true, stage, sessionId,
      targetDeviceId: 'dev-target', targetDeviceName: 'Target', targetSessionId: `remote-${sessionId}`,
    }));
    const bumped = new Date(Date.now() + moveSeq * 2_000);
    await fs.utimes(records, bumped, bumped);
  };

  const loads: Array<[string, boolean | 'default']> = [];
  const broadcasts: string[] = [];
  const clearBoundaries = new Map<string, string | null>();
  const hooks = {
    load: async (_id: string) => {},
    readSession: async (_id: string) => {},
  };
  queue = createInputQueue({
    hub: { publish: (event: { type?: string; sessionId?: string }) => {
      if (event.type === 'input_projection' && event.sessionId) broadcasts.push(event.sessionId);
    } },
    readSession: async (id: string) => {
      await hooks.readSession(id);
      return { source: 'desktop', companionEligible: true };
    },
    loadQueueSnapshot: async (id: string, options?: { repair?: boolean }) => {
      loads.push([id, options?.repair ?? 'default']);
      await hooks.load(id);
      return loadAgentInputQueueSnapshotState(id, options);
    },
    loadClearBoundary: async (id: string) => clearBoundaries.get(id) ?? null,
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    getMaker: () => null,
  });

  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  const ctx = testAssemblyContext({
    moveQueuedInput: queue.moveLocal,
    mergeQueuedInputs: queue.mergeLocal,
    localDbAdmission: { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 0, assertWritable() {} },
  });
  const bindings = makerInputEditAssembly.bind(ctx);
  let authorized = true;
  const request = {
    caller: 'local' as const, owner, signal: new AbortController().signal,
    assertCallerAuthorized() { if (!authorized) throw new Error('authorization changed'); },
  };
  const loadsFor = (id: string) => loads.filter(([sid]) => sid === id).map(([, repair]) => repair);
  const broadcastsFor = (id: string) => broadcasts.filter(sid => sid === id);

  for (const stage of ['complete', 'transferring'] as const) {
    const moveId = `moved-move-${stage}`;
    const mergeId = `moved-merge-${stage}`;
    db.prepare('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,?)').run(moveId, '{corrupt', 7);
    db.prepare('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,?)').run(mergeId, '{corrupt', 7);
    await writeMove(moveId, stage);
    await writeMove(mergeId, stage);
    await assert.rejects(() => Promise.resolve(bindings['maker:input:move']([moveId, 'a', 0], request)), { code: 'PRECONDITION_FAILED' });
    await assert.rejects(() => Promise.resolve(bindings['maker:input:merge']([mergeId, ['a', 'b']], request)), { code: 'PRECONDITION_FAILED' });
    await awaitAgentInputQueueSnapshotPersistence(moveId);
    await awaitAgentInputQueueSnapshotPersistence(mergeId);
    assert.deepEqual(loadsFor(moveId), [], moveId);
    assert.deepEqual(loadsFor(mergeId), [], mergeId);
    assert.deepEqual(rowOf(moveId), { payload: '{corrupt', updatedAt: 7 }, moveId);
    assert.deepEqual(rowOf(mergeId), { payload: '{corrupt', updatedAt: 7 }, mergeId);
    assert.deepEqual(broadcastsFor(moveId), [], moveId);
    assert.deepEqual(broadcastsFor(mergeId), [], mergeId);
    assert.equal(queue.orcaCoordinator().isQueueRestored(moveId), false, moveId);
    assert.equal(queue.orcaCoordinator().isQueueRestored(mergeId), false, mergeId);
  }

  const movedValid = 'moved-valid';
  db.prepare('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,?)')
    .run(movedValid, JSON.stringify([item('a'), item('b')]), 7);
  await writeMove(movedValid, 'complete');
  await assert.rejects(() => Promise.resolve(bindings['maker:input:move']([movedValid, 'b', 0], request)), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(loadsFor(movedValid), []);
  assert.deepEqual(broadcastsFor(movedValid), []);
  assert.equal(queue.orcaCoordinator().isQueueRestored(movedValid), false);

  const queuedId = 'queued-revoked-move';
  db.prepare('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,?)').run(queuedId, '{corrupt', 7);
  const blockGate = gate();
  hooks.readSession = async sid => { if (sid === queuedId) await blockGate.wait(); };
  const blocker = queue.remove(queuedId, 'absent', { durableDelivery: true }).catch(() => {});
  await blockGate.entered;
  const pendingMove = Promise.resolve(bindings['maker:input:move']([queuedId, 'a', 0], request));
  const pendingMerge = Promise.resolve(bindings['maker:input:merge']([queuedId, ['a', 'b']], request));
  authorized = false;
  blockGate.release();
  await blocker;
  await assert.rejects(pendingMove, /authorization changed/);
  await assert.rejects(pendingMerge, /authorization changed/);
  hooks.readSession = async () => {};
  authorized = true;
  await awaitAgentInputQueueSnapshotPersistence(queuedId);
  assert.deepEqual(loadsFor(queuedId), []);
  assert.deepEqual(rowOf(queuedId), { payload: '{corrupt', updatedAt: 7 });
  assert.deepEqual(broadcastsFor(queuedId), []);
  assert.equal(queue.orcaCoordinator().isQueueRestored(queuedId), false);

  const legacyId = 'legacy-lost-during-read';
  const legacyRefs = [{ kind: 'message', id: 'm1', text: 'LEGACY_SECRET_BODY', truncated: false }];
  const legacyPayload = JSON.stringify([item('a', {
    fromDeviceLinkClient: true,
    agentReferences: legacyRefs,
    chatMessage: { clientId: 'a', role: 'user', content: 'a', agentReferences: legacyRefs },
  })]);
  db.prepare('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,?)').run(legacyId, legacyPayload, 7);
  const readGate = gate();
  hooks.readSession = async sid => { if (sid === legacyId) await readGate.wait(); };
  const pendingLegacy = Promise.resolve(bindings['maker:input:move']([legacyId, 'a', 0], request));
  await readGate.entered;
  authorized = false;
  readGate.release();
  await assert.rejects(pendingLegacy, /authorization changed/);
  hooks.readSession = async () => {};
  authorized = true;
  await awaitAgentInputQueueSnapshotPersistence(legacyId);
  assert.deepEqual(loadsFor(legacyId), [false]);
  assert.deepEqual(rowOf(legacyId), { payload: legacyPayload, updatedAt: 7 });
  assert.deepEqual(broadcastsFor(legacyId), []);
  assert.equal(queue.orcaCoordinator().isQueueRestored(legacyId), false);

  const clearedId = 'cold-cleared-move';
  const clearedIso = '2026-01-01T00:00:00.000Z';
  const clearedMs = Date.parse(clearedIso);
  clearBoundaries.set(clearedId, clearedIso);
  db.prepare('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,?)').run(
    clearedId,
    JSON.stringify([item('a', { hostAcceptedAtMs: clearedMs + 10 }), item('b', { hostAcceptedAtMs: clearedMs + 20 })]),
    7,
  );
  const moved = await bindings['maker:input:move']([clearedId, 'b', 0, { expectedClearBoundaryMs: clearedMs }], request) as {
    pendingQueue: AgentInputQueuedMessage[];
  };
  assert.deepEqual(loadsFor(clearedId), [false]);
  assert.deepEqual(moved.pendingQueue.map(entry => entry.clientId), ['b', 'a']);
  await assert.rejects(
    () => Promise.resolve(bindings['maker:input:move']([clearedId, 'a', 0, { expectedClearBoundaryMs: clearedMs - 1 }], request)),
    { code: 'PRECONDITION_FAILED' },
  );
});
