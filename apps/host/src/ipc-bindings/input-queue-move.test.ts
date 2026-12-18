import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { checkHostIpcArgs, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { HOST_CONTRACT_CHANNELS } from '@cindy/maker-shared/host-channel-contract';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { makerInputEditAssembly } from '../assembly/maker-input-edit.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

test('local move persists the order, checks authorization at mutation, and keeps both editor keys native-only', async t => {
  const profile = mkdtempSync(join(tmpdir(), 'cindy-queue-move-'));
  configureUserDataDir(profile);
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const entry = findHostIpcEntry('maker:input:move')!;
  assert.deepEqual(entry.audience, ['local']);
  assert.equal(checkHostIpcArgs(entry, ['task', 'b', 0, { expectedClearBoundaryMs: null }]), null);
  assert.ok(checkHostIpcArgs(entry, ['task', 'b', Infinity]));
  for (const channel of ['maker:input:update-content', 'maker:input:set-edit-lock']) {
    const editor = findHostIpcEntry(channel);
    assert.deepEqual([editor?.audience, editor?.nativeOnly, editor?.documentScope], [['local'], true, 'connection']);
  }
  assert.equal(findHostIpcEntry('maker:input:update-text'), undefined);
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
